import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freePort } from '../scripts/local-pg.ts';
import { loadConfig } from '../src/core/config.ts';
import { createMem0Index, type MemoryIndex } from '../src/modules/memory-index.ts';
import { SECRET } from './helpers.ts';

// Real Mem0 with real pgvector (PGlite). Only the embedding model is a local fake.
const DIMS = 64;
const embed = (s: string) => {
  const v = new Array(DIMS).fill(0.001);
  for (const ch of s) v[ch.codePointAt(0)! % DIMS] += 1;
  return v;
};
const paths = new Set<string>();
const fake = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  paths.add(req.url!);
  const input = [JSON.parse(body).input].flat() as string[];
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ object: 'list', model: 'fake', usage: {}, data: input.map((s, index) => ({ object: 'embedding', index, embedding: embed(s) })) }));
});
let pg: PGlite, socket: PGLiteSocketServer, index: MemoryIndex;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  pg = await PGlite.create({ extensions: { vector } });
  const port = await freePort();
  socket = new PGLiteSocketServer({ db: pg, port, host: '127.0.0.1', maxConnections: 10 });
  await socket.start();
  index = await createMem0Index(loadConfig({
    DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`, AUTH_JWT_SECRET: SECRET, MEMORY_INDEX: 'mem0',
    MODEL_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}/v1`, MODEL_API_KEY: 'k', MODEL_NAME: 'fake', EMBEDDING_MODEL: 'fake', EMBEDDING_DIMS: String(DIMS),
  }));
});
afterAll(async () => { await index?.close(); await socket?.stop(); await pg?.close(); fake.closeAllConnections(); fake.close(); });

const mem = (id: string, content: string, o = {}) => ({ id, workspaceId: 'w1', projectId: 'p1', ownerId: 'u', content, ...o });

it('Mem0: indexes as is, isolates workspaces and projects, updates without duplicates, deletes completely', async () => {
  await index.upsert(mem('m1', 'Client budget is 50,000'));
  await index.upsert(mem('m2', 'Prefers a blue cover'));
  await index.upsert(mem('m3', 'Client budget is 50,000', { workspaceId: 'w2' }));
  await index.upsert(mem('m4', 'Client budget is 50,000', { projectId: 'p2' }));
  const q = { workspaceId: 'w1', projectId: 'p1', query: 'client budget', limit: 10 };
  const ids = await index.search(q);
  expect(ids[0]).toBe('m1');
  expect(new Set(ids)).toEqual(new Set(['m1', 'm2']));

  await index.upsert(mem('m1', 'Client budget is 60,000'));
  expect((await index.search(q)).filter((i) => i === 'm1')).toHaveLength(1);

  await index.remove('m1');
  expect(await index.search(q)).toEqual(['m2']);
  const tables = (await pg.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public'")).rows;
  for (const { t } of tables) expect(JSON.stringify((await pg.query(`select * from "${t}"`)).rows)).not.toContain('60,000');
  expect([...paths]).toEqual(['/v1/embeddings']); // with infer:false no content was sent to an LLM
});
