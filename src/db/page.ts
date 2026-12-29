import { AppError } from '../core/errors.ts';

export interface PageRequest {
  limit: number;
  cursor?: string;
}
export interface Page<T> {
  items: T[];
  /** Pages can hold fewer items than requested because hidden items are removed. Stop only when this is null. */
  nextCursor: string | null;
}

/** Postgres timestamps have microseconds and JS dates do not, so the cursor carries the timestamp as text. */
export const encodeCursor = (createdAt: string, id: string) => Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');

export function decodeCursor(cursor?: string): [string | null, string | null] {
  if (!cursor) return [null, null];
  try {
    const [t, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (/^[\d\-: .+]{10,40}$/.test(t) && !Number.isNaN(Date.parse(t)) && /^[0-9a-f-]{36}$/.test(id)) return [t, id];
  } catch {}
  throw new AppError(400, 'invalid_cursor', 'Invalid cursor');
}

/** Rows must select `created_at::text as cursor_at` and be fetched with limit + 1. */
export function slicePage<R extends { id: string; cursor_at: string }>(rows: R[], limit: number) {
  const kept = rows.slice(0, limit);
  const last = kept.at(-1);
  return { rows: kept, nextCursor: rows.length > limit && last ? encodeCursor(last.cursor_at, last.id) : null };
}
