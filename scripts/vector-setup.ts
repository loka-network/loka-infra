import { setupVectors } from '../src/db/vector.ts';
import { createDb } from '../src/db/db.ts';
import { loadConfig } from '../src/core/config.ts';
const config = loadConfig();
if (config.MEMORY_INDEX !== 'pgvector') throw new Error('Set MEMORY_INDEX=pgvector first');
const db = createDb(config.DATABASE_URL);
try {
  console.log('Queued memory embeddings:', await setupVectors(db, config));
} finally {
  await db.end();
}
