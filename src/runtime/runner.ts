import { AppError } from '../core/errors.ts';
import { isPermanent, type Runs } from '../modules/runs.ts';

export interface TaskRunner {
  /** Called at least once per run, so repeating it must be safe. */
  launch(runId: string): Promise<void>;
  stop(): Promise<void>;
}

/** Runs steps in parallel inside the worker. The outbox retries failures; finished steps are not repeated. */
export class InlineRunner implements TaskRunner {
  constructor(private runs: Runs) {}

  async launch(runId: string) {
    try {
      const run = await this.runs.load(runId);
      if (run.status === 'succeeded' || run.status === 'failed') return;
      const plan = this.runs.workflows.get(run.workflowId, run.workflowDigest);
      for (const layer of plan.layers) {
        // Settle siblings before retrying to avoid overlapping attempts.
        const results = await Promise.allSettled(layer.map((s) => this.runs.executeStep(runId, s.id, plan.digest)));
        const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
        if (failed.length) throw failed.find(isPermanent) ?? failed[0];
      }
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await this.runs.fail(runId, e.code);
    }
  }

  async stop() {}
}
