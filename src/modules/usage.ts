import { AppError } from '../core/errors.ts';
import type { Queryable } from '../db/db.ts';

export type UsageKind = 'run' | 'extraction' | 'partner_task';
export type Limits = Record<UsageKind, number>;

/**
 * Counts one use and rejects it once the daily limit (UTC day) is reached.
 * Call it inside the business transaction, so a rolled-back request costs nothing.
 */
export async function consume(c: Queryable, limits: Limits, userId: string, kind: UsageKind) {
  const { rowCount } = await c.query(
    `insert into usage_daily (user_id, day, kind, used)
     select $1, (now() at time zone 'utc')::date, $2, 1 where $3::int > 0
     on conflict (user_id, day, kind) do update set used = usage_daily.used + 1 where usage_daily.used < $3`,
    [userId, kind, limits[kind]],
  );
  if (!rowCount) throw new AppError(429, 'daily_limit_reached', 'Daily limit reached. Try again tomorrow.', { kind, limit: limits[kind] });
}
