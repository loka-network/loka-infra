import { ConcurrencyLimitStrategy, HatchetClient, NonRetryableError } from '@hatchet-dev/typescript-sdk/v1';
import { AppError } from '../core/errors.ts';
import { PARALLEL_STEPS, type Runs, type Step } from '../modules/runs.ts';
import type { TaskRunner } from './runner.ts';

type Input = { runId: string; userId: string };

/**
 * 把同一套步骤注册成 Hatchet DAG。只传 id，不传正文，
 * 所以 Hatchet 的数据库和控制台里看不到用户内容。
 */
export async function createHatchetRunner(runs: Runs, hatchet = HatchetClient.init()): Promise<TaskRunner> {
  const wf = hatchet.workflow<Input>({
    name: 'loka-draft-document',
    // 每个用户最多同时跑 2 个，避免一人占满资源
    concurrency: { expression: 'input.userId', maxRuns: 2, limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN },
  });
  const step = async (runId: string, s: Step) => {
    try {
      await runs.executeStep(runId, s);
      return { step: s };
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await runs.fail(runId, e.code);
      throw new NonRetryableError(e.code);
    }
  };
  const options = { retries: 4, backoff: { factor: 2, maxSeconds: 60 }, executionTimeout: '3m' } as const;
  const parents = PARALLEL_STEPS.map((s) => wf.task({ name: s, ...options, fn: (i) => step(i.runId, s) }));
  wf.task({ name: 'merge', ...options, parents, fn: (i) => step(i.runId, 'merge') });
  wf.onFailure({
    name: 'mark-failed',
    fn: async (i) => {
      await runs.fail(i.runId, 'retries_exhausted');
      return {};
    },
  });

  const worker = await hatchet.worker('loka-worker', { workflows: [wf], slots: 20 });
  worker.start().catch((e) => {
    console.error('Hatchet worker 已停止', (e as Error).message);
    process.exitCode = 1;
    process.kill(process.pid, 'SIGTERM');
  });
  await worker.waitUntilReady();
  return {
    async launch(runId) {
      const run = await runs.load(runId);
      await wf.runNoWait({ runId, userId: run.userId });
    },
    stop: () => worker.stop(),
  };
}
