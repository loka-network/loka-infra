import { effectiveLimit, policy } from './control.ts';
import type { Config } from '../core/config.ts';
import { AppError } from '../core/errors.ts';
import { tx, type Db } from '../db/db.ts';

const today = "(now() at time zone 'utc')::date";
const key = 'day=$1 and app=$2 and operation=$3 and model=$4';
type Bill = { failed: boolean; tokens: number | null; micros: number | null; latency: number };

export class Costs {
  constructor(private db: Db, readonly limit?: number, private hold = 0) {}

  async route(fallback: string, aliases: string[]) {
    const { model } = await policy(this.db);
    return model && aliases.includes(model) ? model : fallback;
  }

  async reserve(app: string, operation: string, model: string) {
    const hold = this.limit === undefined ? 0 : this.hold;
    const { args, allowed } = await tx(this.db, async c => {
      // Serialize admission across API and worker replicas, never across the HTTP call.
      await c.query("select pg_advisory_xact_lock(hashtext('loka-model-budget'))");
      const limit = effectiveLimit(this.limit, (await policy(c)).budget);
      const { rows } = await c.query(`select (${today})::text as day,
        coalesce(sum(spent_micros + held_micros),0) + $1::bigint <= $2::bigint as allowed
        from model_usage_daily where day = ${today}`, [hold, limit ?? null]);
      const allowed = rows[0].allowed !== false;
      const args = [rows[0].day, app, operation, model];
      await c.query(`insert into model_usage_daily(day,app,operation,model,started,blocked,held_micros)
        values ($1,$2,$3,$4,$5,$6,$7) on conflict(day,app,operation,model) do update set
        started=model_usage_daily.started+excluded.started, blocked=model_usage_daily.blocked+excluded.blocked,
        held_micros=model_usage_daily.held_micros+excluded.held_micros`,
        [...args, allowed ? 1 : 0, allowed ? 0 : 1, allowed ? hold : 0]);
      return { args, allowed };
    });
    if (!allowed) throw new AppError(429, 'model_budget_exhausted', 'Daily model budget exhausted');
    return async (bill: Bill) => {
      await this.db.query(`update model_usage_daily set completed=completed+1, failed=failed+$5,
        tokens=tokens+$6, missing_tokens=missing_tokens+$7, unpriced=unpriced+$8,
        latency_ms=latency_ms+$9, spent_micros=spent_micros+$10, held_micros=held_micros-$11 where ${key}`,
        [...args, Number(bill.failed), bill.tokens ?? 0, Number(bill.tokens === null), Number(bill.micros === null),
          bill.latency, bill.micros ?? 0, bill.micros === null ? 0 : hold]);
    };
  }

  async report(days = 1) {
    const { rows } = await this.db.query(`select day::text, app, operation, model,
      started, completed, failed, blocked, tokens, missing_tokens, unpriced, latency_ms,
      spent_micros, held_micros from model_usage_daily
      where day between ${today} - ($1::int - 1) and ${today} order by day desc, app, operation, model`, [days]);
    return { dailyLimitMicros: effectiveLimit(this.limit, (await policy(this.db)).budget) ?? null, rows };
  }
}

export type MeteredConfig = Config & { costs?: Costs };
