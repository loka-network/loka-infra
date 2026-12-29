import type { Db, Queryable } from './db.ts';

export type Topics = {
  'run.requested': { runId: string };
  'memory.sync': { memoryId: string };
};
export type Topic = keyof Topics;

export interface Job {
  id: string;
  topic: Topic;
  payload: any;
  attempts: number;
  max_attempts: number;
  fence: number;
}

/** 必须传入业务写入所在的事务连接，这样两者要么都成功，要么都不发生。 */
export async function enqueue<T extends Topic>(c: Queryable, topic: T, payload: Topics[T]) {
  await c.query('insert into outbox (topic, payload) values ($1, $2)', [topic, payload]);
}

/** SKIP LOCKED 让多个 worker 同时领取而不重复；租约过期的任务会被重新领取。 */
export async function claim(db: Queryable, limit: number, leaseMs: number): Promise<Job[]> {
  const { rows } = await db.query(
    `update outbox set status = 'leased', attempts = attempts + 1, fence = fence + 1,
            lease_until = now() + $2 * interval '1 millisecond'
      where id in (
        select id from outbox
         where (status = 'pending' and available_at <= now())
            or (status = 'leased' and lease_until < now())
         order by id limit $1 for update skip locked)
      returning id, topic, payload, attempts, max_attempts, fence`,
    [limit, leaseMs],
  );
  return rows;
}

const owned = `where id = $1 and fence = $2 and status = 'leased'`;

/** 返回 false 表示租约已被别人接手，本次结果作废。 */
export const complete = async (db: Queryable, j: Job) =>
  (await db.query(`update outbox set status = 'done', lease_until = null, last_error = null ${owned}`, [j.id, j.fence])).rowCount === 1;

export const renew = async (db: Queryable, j: Job, leaseMs: number) =>
  (await db.query(`update outbox set lease_until = now() + $3 * interval '1 millisecond' ${owned}`, [j.id, j.fence, leaseMs])).rowCount === 1;

export const retryLater = async (db: Queryable, j: Job, error: string, delayMs: number) =>
  (await db.query(
    `update outbox set status = 'pending', lease_until = null, last_error = $3,
            available_at = now() + $4 * interval '1 millisecond' ${owned}`,
    [j.id, j.fence, error, delayMs],
  )).rowCount === 1;

export const bury = async (db: Queryable, j: Job, error: string) =>
  (await db.query(`update outbox set status = 'dead', lease_until = null, last_error = $3 ${owned}`, [j.id, j.fence, error])).rowCount === 1;

export interface DispatcherOptions {
  handle: (job: Job) => Promise<void>;
  /** 重试耗尽后调用，用来把业务状态标记为失败。 */
  onDead?: (job: Job) => Promise<void>;
  concurrency?: number;
  leaseMs?: number;
  pollMs?: number;
  backoffMs?: number;
}

export class Dispatcher {
  private running = new Set<Promise<void>>();
  private stopped = false;
  private loop?: Promise<void>;
  private wake = () => {};

  constructor(private db: Db, private o: DispatcherOptions) {}

  start() {
    this.loop = this.run();
  }

  async stop() {
    this.stopped = true;
    this.wake();
    await this.loop;
    await Promise.all(this.running);
  }

  private async run() {
    const { concurrency = 5, leaseMs = 30_000, pollMs = 500 } = this.o;
    while (!this.stopped) {
      let got = 0;
      const free = concurrency - this.running.size;
      try {
        // 只领取现在就能执行的数量：这就是背压
        const jobs = free > 0 ? await claim(this.db, free, leaseMs) : [];
        got = jobs.length;
        for (const j of jobs) {
          const p = this.process(j, leaseMs)
            .catch((e) => console.error('任务收尾失败，将在租约过期后重试', j.topic, j.id, e.message))
            .finally(() => {
              this.running.delete(p);
              this.wake();
            });
          this.running.add(p);
        }
      } catch (e) {
        console.error('领取任务失败', (e as Error).message);
      }
      if (this.stopped) break;
      if (got === 0 || this.running.size >= concurrency)
        await new Promise<void>((r) => {
          const t = setTimeout(r, pollMs);
          this.wake = () => (clearTimeout(t), r());
        });
    }
  }

  private async process(j: Job, leaseMs: number) {
    if (j.attempts > j.max_attempts) return this.giveUp(j, '多次执行中断');
    const beat = setInterval(() => void renew(this.db, j, leaseMs).catch(() => {}), leaseMs / 3);
    try {
      await this.o.handle(j);
      if (!(await complete(this.db, j))) console.warn('租约已被接手，忽略旧结果', j.topic, j.id);
    } catch (e) {
      // 只记错误类型和消息；处理函数不得把用户正文放进异常
      const msg = (e as Error).message.slice(0, 500);
      if (j.attempts >= j.max_attempts) await this.giveUp(j, msg);
      else await retryLater(this.db, j, msg, (this.o.backoffMs ?? 1000) * 2 ** (j.attempts - 1));
    } finally {
      clearInterval(beat);
    }
  }

  private async giveUp(j: Job, msg: string) {
    // 先更新业务状态；若中途崩溃，租约过期后会再次执行（onDead 必须幂等）
    await this.o.onDead?.(j);
    await bury(this.db, j, msg);
  }
}
