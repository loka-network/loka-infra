import { ConcurrencyLimitStrategy, HatchetClient, NonRetryableError } from '@hatchet-dev/typescript-sdk/v1';
import { AppError } from '../core/errors.ts';
import type { Runs } from '../modules/runs.ts';
import type { TaskRunner } from './runner.ts';
import { DEFAULT_WORKFLOW, type Plan } from './workflows.ts';

type Input = { runId: string; userId: string };

/** Only identifiers cross the Hatchet boundary. Content stays in the Loka worker and database. */
export function declareWorkflow(runs: Runs, hatchet: HatchetClient, plan: Plan) {
  const wf = hatchet.workflow<Input>({
    name: plan.id === DEFAULT_WORKFLOW ? 'loka-draft-document' : `loka-${plan.id}-v${plan.version}-${plan.digest.slice(0, 12)}`,
    concurrency: { expression: 'input.userId', maxRuns: 2, limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN },
  });
  const tasks = new Map<string, ReturnType<typeof wf.task>>();
  for (const node of plan.layers.flat()) {
    const task = wf.task({
      name: node.id, parents: node.dependsOn.map((id) => tasks.get(id)!),
      retries: 4, backoff: { factor: 2, maxSeconds: 60 }, executionTimeout: '3m',
      fn: async ({ runId }) => {
        try {
          await runs.executeStep(runId, node.id, plan.digest);
          return { step: node.id };
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          await runs.fail(runId, e.code);
          throw new NonRetryableError(e.code);
        }
      },
    });
    tasks.set(node.id, task);
  }
  wf.onFailure({
    name: 'mark-failed',
    fn: async (i) => {
      await runs.fail(i.runId, 'retries_exhausted');
      return {};
    },
  });
  return wf;
}

export async function createHatchetRunner(runs: Runs, hatchet = HatchetClient.init()): Promise<TaskRunner> {
  const registered = new Map(runs.workflows.list().map((plan) => [plan.id, declareWorkflow(runs, hatchet, plan)]));
  const worker = await hatchet.worker('loka-worker', { workflows: [...registered.values()], slots: 20 });
  worker.start().catch((e) => {
    console.error('Hatchet worker stopped', (e as Error).message);
    process.exitCode = 1;
    process.kill(process.pid, 'SIGTERM');
  });
  await worker.waitUntilReady();
  return {
    async launch(runId) {
      const run = await runs.load(runId);
      if (run.status === 'succeeded' || run.status === 'failed') return;
      try {
        const plan = runs.workflows.get(run.workflowId, run.workflowDigest);
        await registered.get(plan.id)!.runNoWait({ runId, userId: run.userId });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        await runs.fail(runId, e.code);
      }
    },
    stop: () => worker.stop(),
  };
}
