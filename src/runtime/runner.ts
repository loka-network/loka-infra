import { AppError } from '../core/errors.ts';
import { isPermanent, PARALLEL_STEPS, type Runs } from '../modules/runs.ts';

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
      // allSettled: let every step stop before retrying, so two attempts never overlap
      const results = await Promise.allSettled(PARALLEL_STEPS.map((s) => this.runs.executeStep(runId, s)));
      const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (failed.length) throw failed.find(isPermanent) ?? failed[0];
      await this.runs.executeStep(runId, 'merge');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await this.runs.fail(runId, e.code);
    }
  }

  async stop() {}
}
