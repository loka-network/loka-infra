import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freePort } from '../scripts/local-pg.ts';
import { loadConfig, type Config } from '../src/core/config.ts';
import { createDb, migrate, type Db } from '../src/db/db.ts';
import { setupVectors } from '../src/db/vector.ts';
import { servicesFromConfig } from '../src/services.ts';
import { createModel } from '../src/runtime/model.ts';
import { embed } from '../src/runtime/gateway.ts';
import { SECRET } from './helpers.ts';

let pg: PGlite, socket: PGLiteSocketServer, db: Db, config: Config;
const fake = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { model, input } = JSON.parse(body);
  if (req.headers.authorization !== 'Bearer local-test') return res.writeHead(401).end();
  if (input === 'offline') return res.writeHead(503).end('private error');
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/chat/completions' && model === 'chat') {
    return res.end(JSON.stringify({ choices: [{ message: { content: '["verified"]' } }] }));
  }
  if (req.url !== '/v1/embeddings' || model !== 'vectors') return res.writeHead(400).end();
  const embedding = input === 'invalid' ? [0] : /car|vehicle/.test(input) ? [1, 0] : [0, 1];
  res.end(JSON.stringify({ data: [{ embedding }] }));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  pg = await PGlite.create({ extensions: { vector } });
  const port = await freePort();
  socket = new PGLiteSocketServer({ db: pg, port, host: '127.0.0.1' });
  await socket.start();
  config = loadConfig({
    DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    AUTH_JWT_SECRET: SECRET, MEMORY_INDEX: 'pgvector', MODEL_PROVIDER: 'litellm',
    MODEL_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}/v1`, MODEL_API_KEY: 'local-test',
    MODEL_NAME: 'chat', EMBEDDING_MODEL: 'vectors', EMBEDDING_DIMS: '2',
  });
  db = createDb(config.DATABASE_URL, 1);
  await migrate(db);
});
afterAll(async () => {
  await db?.end(); await socket?.stop(); await pg?.close(); fake.closeAllConnections(); fake.close();
});

it('routes chat and rejects invalid embeddings without exposing the response body', async () => {
  expect(await createModel(config).extractFacts('hello')).toEqual(['verified']);
  await expect(embed(config, 'invalid')).rejects.toThrow('Invalid embedding vector');
  await expect(embed(config, 'offline')).rejects.toThrow(/^Model service returned 503$/);
});

it('backfills, syncs on one connection, ranks semantic matches and cascades deletion', async () => {
  const actor = { kind: 'human', userId: 'owner', app: 'lokachat' } as const;
  const base = await servicesFromConfig({ ...config, MEMORY_INDEX: 'postgres' }, db);
  const { id: ws } = await base.entities.createWorkspace(actor, 'Example');
  const project = await base.entities.create(actor, ws, { type: 'project', data: { name: 'A' }, level: 'L1', sourceIds: [] });
  const ids = [];
  for (const content of ['car', 'offline backup']) {
    const { rows } = await db.query(
      `insert into memories (workspace_id, project_id, owner_id, origin_app, level, content)
       values ($1,$2,'owner','lokachat','L1',$3) returning id`, [ws, project.id, content]);
    ids.push(rows[0].id);
  }
  expect(await setupVectors(db, config)).toBe(2);
  expect(await setupVectors(db, config)).toBe(0);
  const s = await servicesFromConfig(config, db);
  for (const id of ids) await s.memories.sync(id);
  const lookup = async (q: string) => (await s.memories.search(actor, project, q, 1, 'view'))[0]?.content;
  expect(await lookup('vehicle')).toBe('car');
  expect(await lookup('offline')).toBe('offline backup');
  const word = { ...actor, app: 'lokaword' } as const;
  const shared = () => s.memories.search(word, project, 'vehicle', 1, 'view');
  expect(await shared()).toEqual([]);
  const grant = await s.access.createGrant(actor, project, {
    toApp: 'lokaword', purposes: ['view'], maxLevel: 'L1', actions: ['read'],
  });
  expect((await shared())[0]?.content).toBe('car');
  await s.access.revokeGrant(actor, ws, grant.id);
  expect(await shared()).toEqual([]);
  await s.memories.forget(actor, ws, ids[0]);
  expect(await lookup('vehicle')).toBeUndefined();
  expect((await db.query('select * from memory_vectors')).rows).toHaveLength(1);
});
