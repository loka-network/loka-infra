import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Model } from '../src/runtime/model.ts';
import { stubModel } from '../src/runtime/model.ts';
import { errorOf, setup, until } from './helpers.ts';

let hook: (role: string) => Promise<void> = async () => {};
const model: Model = { ...stubModel, generate: async (p) => { await hook(p.role); return stubModel.generate(p); } };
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
  const req = { documentId: doc.id, sourceIds: [s.source.id], instruction: 'Write the proposal', idempotencyKey: key };
  return { ...s, g, doc, req };
};
const finish = (word: any, id: string) => until(async () => { const r = await word.getRun(id); return ['succeeded', 'failed'].includes(r.status) && r; });

it('the three steps run in parallel and merge comes last', async () => {
  const s = await begin();
  let active = 0, peak = 0, mergeSawActive = -1;
  hook = async (role) => {
    if (role === 'merge everything into one complete document') return void (mergeSawActive = active);
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 150));
    active--;
  };
  const r = await finish(s.word, (await s.word.startRun(s.req)).id);
  expect(r.status).toBe('succeeded');
  expect([peak, mergeSawActive]).toEqual([3, 0]);
  expect(r.suggestion.content).toContain('Secret budget of 50,000');
});

it('retries the failed step only and keeps a single result', async () => {
  const s = await begin();
  const calls: Record<string, number> = {};
  hook = async (role) => {
    calls[role] = (calls[role] ?? 0) + 1;
    if (role === 'write a first draft' && calls[role] < 3) throw new Error('temporary failure');
  };
  const r = await finish(s.word, (await s.word.startRun(s.req)).id);
  expect(r.status).toBe('succeeded');
  expect(calls).toEqual({ 'collect the requirements': 1, 'summarize the background': 1, 'write a first draft': 3, 'merge everything into one complete document': 1 });
});

it('a step that keeps failing fails the run instead of retrying forever', async () => {
  const s = await begin();
  hook = async () => { throw new Error('broken'); };
  expect(await finish(s.word, (await s.word.startRun(s.req)).id)).toMatchObject({ status: 'failed', errorCode: 'retries_exhausted', suggestion: null });
});

it('revoking a grant mid-run stops the remaining steps and yields no suggestion', async () => {
  const s = await begin();
  let revoked = false;
  hook = async () => { if (!revoked) { revoked = true; await s.chat.revokeGrant(s.g.id); } };
  // LokaWord can still see its own run and document afterwards
  expect(await finish(s.word, (await s.word.startRun(s.req)).id)).toMatchObject({ status: 'failed', errorCode: 'forbidden', suggestion: null });
});

it('10 identical requests create one run; reusing the key for other content is rejected', async () => {
  const s = await begin();
  const rs = await Promise.all(Array.from({ length: 10 }, () => s.word.startRun(s.req)));
  expect(new Set(rs.map((r) => r.id)).size).toBe(1);
  expect((await errorOf(s.word.startRun({ ...s.req, instruction: 'Something else' }))).code).toBe('idempotency_key_reused');
  await finish(s.word, rs[0]!.id);
});

it('needs a grant to start, and private sources cannot go into a shared document', async () => {
  const s = await begin();
  const shared = await s.word.createEntity({ type: 'document', projectId: s.project.id, level: 'L1', data: { title: 'x' } });
  expect((await errorOf(s.word.startRun({ ...s.req, documentId: shared.id }))).code).toBe('level_too_low');
  await s.chat.revokeGrant(s.g.id);
  expect((await errorOf(s.word.startRun(s.req))).status).toBe(403);
});

it('a suggestion never overwrites text the user edited in the meantime', async () => {
  const s = await begin();
  const r = await finish(s.word, (await s.word.startRun(s.req)).id);
  await s.word.patchEntity(s.doc.id, 1, { content: 'Written by the user' });
  expect((await errorOf(s.word.decide(r.suggestion.id, 'accept'))).code).toBe('conflict');
  expect((await s.word.getEntity(s.doc.id)).data.content).toBe('Written by the user');
  expect((await s.word.listConflicts(s.doc.id)).items).toHaveLength(1);
  expect((await errorOf(s.word.decide(r.suggestion.id, 'accept'))).code).toBe('already_decided');
});
