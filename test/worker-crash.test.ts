import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SECRET, setup, until } from './helpers.ts';

// 启动真实的 worker 进程，用本机假模型服务卡住它，再强制杀掉。
let t: Awaited<ReturnType<typeof setup>>;
let hang = true;
const requests: any[] = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  requests.push(JSON.parse(body));
  if (hang) return; // 不回应，模拟执行到一半
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: `结果${requests.length}` } }] }));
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

it('worker 执行到一半被 kill -9，另一个 worker 接手，只产生一份结果', async () => {
  const s = await t.scene();
  await s.grant();
  const doc = await s.document();
  const run = await s.word.startRun({ documentId: doc.id, sourceIds: [s.source.id], instruction: '写', idempotencyKey: 'k' });
  const first = worker();
  await until(async () => requests.length >= 3);
  first.kill('SIGKILL');
  hang = false;
  worker();
  const r = await until(async () => { const x = await s.word.getRun(run.id); return x.status === 'succeeded' && x; }, 25_000);
  expect(r.finishedSteps).toHaveLength(4);
  expect((await t.db.query('select 1 from suggestions where run_id = $1', [run.id])).rowCount).toBe(1);
  // 资料放在 user 消息里，system 消息只有我们自己的规则
  expect(requests[0].messages[0].content).not.toContain('机密');
}, 40_000);
