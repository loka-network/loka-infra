import { tx, type Db } from '../db/db.ts';
import type { Memories } from './memories.ts';

export class Maintenance {
  constructor(private db: Db, private memories: Memories) {}

  /** Removes expired user data and finished jobs. Several workers may call it; only one does the work. */
  async cleanup(keepDays = 7) {
    return tx(this.db, async (c) => {
      const { rows } = await c.query("select pg_try_advisory_xact_lock(hashtext('loka-cleanup')) as ok");
      if (!rows[0].ok) return null;
      await c.query("delete from model_usage_daily where day < (now() at time zone 'utc')::date - 90");
      const expired = await c.query('select id from memories where expires_at <= now() limit 1000');
      const memories = await this.memories.deleteChains(c, expired.rows.map((r) => r.id));
      const n = async (sql: string, p: unknown[] = []) => (await c.query(sql, p)).rowCount ?? 0;
      return {
        memories,
        sources: await n('delete from sources where expires_at <= now()'),
        jobs: await n("delete from outbox where (status = 'done' or (status = 'dead' and topic = 'nostr.publish')) and created_at < now() - $1 * interval '1 day'", [keepDays]),
        // Must outlive the 24 hours in which a request is accepted, or it could run twice
        partnerTasks: await n("delete from partner_tasks where status <> 'queued' and created_at < now() - interval '30 days'"),
        usage: await n("delete from usage_daily where day < current_date - 90"),
      };
    });
  }

  /** Numbers only: safe to send to any monitoring system. */
  async stats() {
    const { rows } = await this.db.query(`
      select (select count(*) from outbox where status = 'pending')::int as "jobsPending",
             (select count(*) from outbox where status = 'leased')::int as "jobsRunning",
             (select count(*) from outbox where status = 'dead')::int as "jobsDead",
             (select coalesce(extract(epoch from now() - min(available_at)), 0) from outbox
               where status = 'pending' and available_at <= now())::int as "oldestJobWaitSeconds",
             (select count(*) from runs where status in ('queued', 'running'))::int as "runsActive",
             (select count(*) from runs where status = 'succeeded' and finished_at > now() - interval '1 day')::int as "runsSucceeded24h",
             (select count(*) from runs where status = 'failed' and finished_at > now() - interval '1 day')::int as "runsFailed24h"`);
    return rows[0] as Record<string, number>;
  }
}
