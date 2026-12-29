import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Model } from '../src/runtime/model.ts';
import { stubModel } from '../src/runtime/model.ts';
import { errorOf, setup, until } from './helpers.ts';

let hook: (role: string) => Promise<void> = async () => {};
const model: Model = { generate: async (p) => { await hook(p.role); return stubModel.generate(p); } };
let t: Awaited<ReturnType<typeof setup>>;
let ds: { stop(): Promise<void> }[] = [];
beforeAll(async () => {
  t = await setup({ model });
  ds = [t.dispatcher(), t.dispatcher()].map((d) => (d.start(), d));
});
afterAll(async () => { await Promise.all(ds.map((d) => d.stop())); await t.db.end(); });

const begin = async (key = 'k') => {
  hook = async () => {};
  const s = await t.scene();
  const g = await s.grant();
  const doc = await s.document();
  const req = { documentId: doc.id, sourceIds: [s.source.id], instruction: '写方案', idempotencyKey: key };
  return { ...s, g, doc, req };
};
const finish = (word: any, id: string) => until(async () => { const r = await word.getRun(id); return ['succeeded', 'failed'].includes(r.status) && r; });

it('三个步骤确实并行，合并在最后', async () => {
  const s = await begin();
  let active = 0, peak = 0, mergeSawActive = -1;
  hook = async (role) => {
    if (role === '合并成完整文档') return void (mergeSawActive = active);
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 150));
    active--;
  };
  const r = await finish(s.word, (await s.word.startRun(s.req)).id);
  expect(r.status).toBe('succeeded');
  expect([peak, mergeSawActive]).toEqual([3, 0]);
  expect(r.suggestion.content).toContain('机密预算五十万');
});

it('失败的步骤重试，已完成的不重跑，结果只有一份', async () => {
  const s = await begin();
  const calls: Record<string, number> = {};
  hook = async (role) => {
    calls[role] = (calls[role] ?? 0) + 1;
    if (role === '撰写初稿' && calls[role] < 3) throw new Error('临时故障');
  };
  const r = await finish(s.word, (await s.word.startRun(s.req)).id);
  expect(r.status).toBe('succeeded');
  expect(calls).toEqual({ 整理需求: 1, 梳理背景: 1, 撰写初稿: 3, 合并成完整文档: 1 });
});

it('一直失败：标记为失败，不会无限重试', async () => {
  const s = await begin();
  hook = async () => { throw new Error('坏了'); };
  expect(await finish(s.word, (await s.word.startRun(s.req)).id)).toMatchObject({ status: 'failed', errorCode: 'retries_exhausted', suggestion: null });
});

it('中途撤销授权：后续步骤停下，不产生建议', async () => {
  const s = await begin();
  let revoked = false;
  hook = async () => { if (!revoked) { revoked = true; await s.chat.revokeGrant(s.g.id); } };
  // 撤销后 LokaWord 仍能看到自己的任务和文档
  expect(await finish(s.word, (await s.word.startRun(s.req)).id)).toMatchObject({ status: 'failed', errorCode: 'forbidden', suggestion: null });
});

it('重复提交 10 次只产生一个任务；同一个键换内容会被拒绝', async () => {
  const s = await begin();
  const rs = await Promise.all(Array.from({ length: 10 }, () => s.word.startRun(s.req)));
  expect(new Set(rs.map((r) => r.id)).size).toBe(1);
  expect((await errorOf(s.word.startRun({ ...s.req, instruction: '别的' }))).code).toBe('idempotency_key_reused');
  await finish(s.word, rs[0]!.id);
});

it('没有授权不能启动；私密片段不能写进共享级别的文档', async () => {
  const s = await begin();
  const shared = await s.word.createEntity({ type: 'document', projectId: s.project.id, level: 'L1', data: { title: 'x' } });
  expect((await errorOf(s.word.startRun({ ...s.req, documentId: shared.id }))).code).toBe('level_too_low');
  await s.chat.revokeGrant(s.g.id);
  expect((await errorOf(s.word.startRun(s.req))).status).toBe(403);
});

it('生成期间用户改了正文：接受建议时存为冲突，不覆盖用户的内容', async () => {
  const s = await begin();
  const r = await finish(s.word, (await s.word.startRun(s.req)).id);
  await s.word.patchEntity(s.doc.id, 1, { content: '用户亲手写的' });
  expect((await errorOf(s.word.decide(r.suggestion.id, 'accept'))).code).toBe('conflict');
  expect((await s.word.getEntity(s.doc.id)).data.content).toBe('用户亲手写的');
  expect((await s.word.listConflicts(s.doc.id)).items).toHaveLength(1);
  expect((await errorOf(s.word.decide(r.suggestion.id, 'accept'))).code).toBe('already_decided');
});
