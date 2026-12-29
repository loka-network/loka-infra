import { afterAll, beforeAll, expect, it } from 'vitest';
import { claim, complete, Dispatcher, enqueue, retryLater } from '../src/db/outbox.ts';
import { errorOf, setup, until } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => void (t = await setup()));
afterAll(() => t.db.end());

it('同时改不同字段：全部保留', async () => {
  const s = await t.scene();
  const patches = [{ name: '新名' }, { goal: 'g' }, { budget: '50 万' }, { dueDate: '2027-01-31' }, { status: 'active' }];
  await Promise.all(patches.map((p) => s.chat.patchEntity(s.project.id, 1, p)));
  const e = await s.chat.getEntity(s.project.id);
  expect(e.data).toEqual(Object.assign({}, ...patches));
  expect(e.version).toBe(6);
});

it('20 人同时改同一字段：1 个成功，其余 19 个存为冲突，没有静默丢失', async () => {
  const s = await t.scene();
  const r = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => s.chat.patchEntity(s.project.id, 1, { name: `n${i}` })));
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  const { items } = await s.chat.listConflicts(s.project.id);
  const saved = (await s.chat.getEntity(s.project.id)).data.name;
  expect(new Set([...items.map((c) => c.patch.name), saved]).size).toBe(20);
  expect((await s.chat.resolveConflict(items[0].id, 'apply')).data.name).toBe(items[0].patch.name);
  expect((await errorOf(s.chat.resolveConflict(items[0].id, 'apply'))).code).toBe('already_resolved');
});

it('多个 worker 同时领取，每个任务只被领取一次', async () => {
  await t.db.query("update outbox set status = 'done'");
  for (let i = 0; i < 200; i++) await enqueue(t.db, 'memory.sync', { memoryId: String(i) });
  const got: string[] = [];
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let jobs; (jobs = await claim(t.db, 7, 60_000)).length; ) got.push(...jobs.map((j) => j.id));
  }));
  expect(got).toHaveLength(200);
  expect(new Set(got).size).toBe(200);
});

it('租约过期被接手后，旧 worker 的提交和重试都作废', async () => {
  await t.db.query("update outbox set status = 'done'");
  await enqueue(t.db, 'memory.sync', { memoryId: 'x' });
  const [old] = await claim(t.db, 1, 1);
  await new Promise((r) => setTimeout(r, 20));
  const [now] = await claim(t.db, 1, 60_000);
  expect(now!.id).toBe(old!.id);
  expect(await complete(t.db, old!)).toBe(false);
  expect(await retryLater(t.db, old!, 'x', 0)).toBe(false);
  expect(await complete(t.db, now!)).toBe(true);
});

it('慢任务会续租，不会被重复执行', async () => {
  await t.db.query("update outbox set status = 'done'");
  let n = 0;
  const make = () => new Dispatcher(t.db, { leaseMs: 300, pollMs: 20, handle: async () => { n++; await new Promise((r) => setTimeout(r, 1000)); } });
  const [a, b] = [make(), make()];
  await enqueue(t.db, 'memory.sync', { memoryId: 'slow' });
  a.start(); b.start();
  await until(async () => (await t.db.query("select 1 from outbox where status in ('pending','leased')")).rowCount === 0);
  await Promise.all([a.stop(), b.stop()]);
  expect(n).toBe(1);
});
