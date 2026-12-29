import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SECRET, setup, until } from './helpers.ts';

// Starts a real worker process, blocks it with a fake local model service, then kills it.
let t: Awaited<ReturnType<typeof setup>>;
let hang = true;
const requests: any[] = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  requests.push(JSON.parse(body));
  if (hang) return; // no answer: simulates being stuck halfway
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: `result ${requests.length}` } }] }));
});
const children: ChildProcess[] = [];
let port = 0;
const worker = () => {
  const c = spawn(process.execPath, ['--import', 'tsx', 'src/main/worker.ts'], {
    env: { ...process.env, DATABASE_URL: t.url, AUTH_JWT_SECRET: SECRET, WORKER_LEASE_MS: '1500', TASK_RUNNER: 'inline', MEMORY_INDEX: 'postgres',
      MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`, MODEL_API_KEY: 'k', MODEL_NAME: 'fake' },
    stdio: 'ignore',
  });
  children.push(c);
  return c;
};

beforeAll(async () => {
  t = await setup();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as any).port;
});
afterAll(async () => {
  children.forEach((c) => c.kill('SIGKILL'));
  server.closeAllConnections();
  server.close();
  await t.db.end();
});

it('after kill -9 mid-run another worker takes over and only one result exists', async () => {
  const s = await t.scene();
  await s.grant();
  const doc = await s.document();
  const run = await s.word.startRun({ documentId: doc.id, sourceIds: [s.source.id], instruction: 'Write', idempotencyKey: 'k' });
  const first = worker();
  await until(async () => requests.length >= 3);
  first.kill('SIGKILL');
  hang = false;
  worker();
  const r = await until(async () => { const x = await s.word.getRun(run.id); return x.status === 'succeeded' && x; }, 25_000);
  expect(r.finishedSteps).toHaveLength(4);
  expect((await t.db.query('select 1 from suggestions where run_id = $1', [run.id])).rowCount).toBe(1);
  // material goes into the user message; the system message holds only our own rules
  expect(requests[0].messages[0].content).not.toContain('Secret');
}, 40_000);
