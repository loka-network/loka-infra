import type { VerifiedEvent } from 'nostr-tools/pure';
import type { ChangedItem } from '../modules/devices.ts';
import type { Db, Queryable } from './db.ts';

export type Topics = {
  'run.requested': { runId: string };
  'memory.sync': { memoryId: string };
  'memory.extract': { sourceId: string };
  'nostr.notify': ChangedItem;
  'nostr.publish': { event: VerifiedEvent };
  'partner.task': { partner: string; taskId: string };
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

/** Pass the connection of the business transaction, so both writes happen or neither does. */
export async function enqueue<T extends Topic>(c: Queryable, topic: T, payload: Topics[T], maxAttempts = 5) {
  await c.query('insert into outbox (topic, payload, max_attempts) values ($1, $2, $3)', [topic, payload, maxAttempts]);
}

/** Sending has its own lane, so a slow or unreachable relay never holds up other work. */
export type Lane = 'main' | 'publish';

/** SKIP LOCKED lets many workers claim without overlap. Jobs with an expired lease are claimed again. */
export async function claim(db: Queryable, limit: number, leaseMs: number, lane: Lane = 'main'): Promise<Job[]> {
  const { rows } = await db.query(
    `update outbox set status = 'leased', attempts = attempts + 1, fence = fence + 1,
            lease_until = now() + $2 * interval '1 millisecond'
      where id in (
        select id from outbox
         where ((status = 'pending' and available_at <= now())
             or (status = 'leased' and lease_until < now()))
           and (topic = 'nostr.publish') = $3
         order by id limit $1 for update skip locked)
      returning id, topic, payload, attempts, max_attempts, fence`,
    [limit, leaseMs, lane === 'publish'],
  );
  return rows;
}

const owned = `where id = $1 and fence = $2 and status = 'leased'`;

/** False means another worker took over the lease and this result is void. */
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
  /** Called when retries run out, to mark the business record as failed. */
  onDead?: (job: Job) => Promise<void>;
  lane?: Lane;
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
        // Claim only what can start now; this is the backpressure
        const jobs = free > 0 ? await claim(this.db, free, leaseMs, this.o.lane) : [];
        got = jobs.length;
        for (const j of jobs) {
          const p = this.process(j, leaseMs)
            .catch((e) => console.error('Could not finish the job; it will be retried after the lease expires', j.topic, j.id, e.message))
            .finally(() => {
              this.running.delete(p);
              this.wake();
            });
          this.running.add(p);
        }
      } catch (e) {
        console.error('Could not claim jobs', (e as Error).message);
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
    if (j.attempts > j.max_attempts) return this.giveUp(j, 'Interrupted too many times');
    const beat = setInterval(() => void renew(this.db, j, leaseMs).catch(() => {}), leaseMs / 3);
    try {
      await this.o.handle(j);
      if (!(await complete(this.db, j))) console.warn('Lease was taken over; ignoring the stale result', j.topic, j.id);
    } catch (e) {
      // Only the message is stored; handlers must never put user content into errors
      const msg = (e as Error).message.slice(0, 500);
      if (j.attempts >= j.max_attempts) await this.giveUp(j, msg);
      else await retryLater(this.db, j, msg, (this.o.backoffMs ?? 1000) * 2 ** (j.attempts - 1));
    } finally {
      clearInterval(beat);
    }
  }

  private async giveUp(j: Job, msg: string) {
    // Update the business record first. After a crash here this runs again, so onDead must be idempotent
    await this.o.onDead?.(j);
    await bury(this.db, j, msg);
  }
}
