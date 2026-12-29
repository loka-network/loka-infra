import { AppError } from '../core/errors.ts';
import { isPermanent, PARALLEL_STEPS, type Runs } from '../modules/runs.ts';

export interface TaskRunner {
  /** 会被至少调用一次；重复调用必须安全。 */
  launch(runId: string): Promise<void>;
  stop(): Promise<void>;
}

/** 在 worker 进程内并行执行。失败由 outbox 重试，已完成的步骤不会重跑。 */
export class InlineRunner implements TaskRunner {
  constructor(private runs: Runs) {}

  async launch(runId: string) {
    try {
      // allSettled：等所有步骤停下来再决定是否重试，避免两轮同时执行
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
