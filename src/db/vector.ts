import { readFile } from 'node:fs/promises';
import type { Config } from '../core/config.ts';
import { tx, type Db } from './db.ts';
import { LIVE_MEMORY } from '../modules/memory-index.ts';

export function setupVectors(db: Db, config: Config) {
  return tx(db, async (c) => {
    await c.query(await readFile(new URL('../../integrations/pgvector/schema.sql', import.meta.url), 'utf8'));
    const { rowCount } = await c.query(
      `insert into outbox (topic, payload, max_attempts)
       select 'memory.sync', jsonb_build_object('memoryId', m.id), 5
       from memories m left join memory_vectors v on m.id = v.memory_id
       where ${LIVE_MEMORY} and (v.model is distinct from $1 or vector_dims(v.embedding) <> $2)
         and not exists (select 1 from outbox o where o.topic = 'memory.sync'
           and o.status in ('pending','leased') and o.payload->>'memoryId' = m.id::text)`,
      [config.EMBEDDING_MODEL, config.EMBEDDING_DIMS],
    );
    return rowCount;
  });
}
