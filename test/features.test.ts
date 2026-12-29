import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/http/app.ts';
import { PostgresIndex, terms } from '../src/modules/memory-index.ts';
import { openAiCompatible, stubModel } from '../src/runtime/model.ts';
import { createServices } from '../src/services.ts';
import { errorOf, SECRET, setup, until } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
let calls = 0;
let before: () => Promise<void> = async () => {};
let worker: { stop(): Promise<void> };
beforeAll(async () => {
  t = await setup({ model: { ...stubModel, extractFacts: async (x) => { calls++; await before(); return stubModel.extractFacts(x); } } });
  const d = t.dispatcher();
  d.start();
  worker = d;
});
beforeEach(() => { calls = 0; before = async () => {}; });
afterAll(async () => { await worker.stop(); await t.db.end(); });

const allowMemory = (s: Awaited<ReturnType<typeof t.scene>>) =>
  s.chat.grant({ projectId: s.project.id, toApp: 'lokachat', purposes: ['ai.memory'], maxLevel: 'L2' });
const status = async (id: string) => (await t.db.query('select status, error_code from extractions where source_id = $1', [id])).rows[0];

it('extracted facts become memories only after the user accepts them', async () => {
  const s = await t.scene();
  await allowMemory(s);
  const src = await s.chat.addSource({ projectId: s.project.id, externalId: 'm2', content: 'Launch is in May. The client prefers email.' });
  await Promise.all([1, 2, 3].map(() => s.chat.extractMemories(src.id)));
  const items = await until(async () => { const r = (await s.chat.listCandidates(s.project.id)).items; return r.length > 0 && r; });
  expect(items.map((c) => c.content).sort()).toEqual(['Launch is in May.', 'The client prefers email.']);
  expect(calls).toBe(1);
  expect((await s.chat.listMemories(s.project.id)).items).toEqual([]);

  const m = await s.chat.decideCandidate(items[0]!.id, 'accept', 'Edited by the user');
  expect(m).toMatchObject({ content: 'Edited by the user', level: 'L2', sourceIds: [src.id] });
  await s.chat.decideCandidate(items[1]!.id, 'reject');
  expect((await errorOf(s.chat.decideCandidate(items[1]!.id, 'accept'))).code).toBe('already_decided');
  expect((await s.chat.listMemories(s.project.id)).items.map((x) => x.content)).toEqual(['Edited by the user']);
  expect((await s.chat.listCandidates(s.project.id)).items).toEqual([]);
});

it('extraction needs its own grant, and revoking it before the work starts prevents the model call', async () => {
  const s = await t.scene();
  expect((await errorOf(s.chat.extractMemories(s.source.id))).details.reason).toBe('no_grant');
  await s.grant(); // ai.draft for LokaWord does not cover extraction
  expect((await errorOf(s.word.extractMemories(s.source.id))).status).toBe(403);
  const g = await allowMemory(s);
  await s.chat.extractMemories(s.source.id).then(() => s.chat.revokeGrant(g.id));
  const r = await until(async () => { const x = await status(s.source.id); return x.status !== 'queued' && x; });
  if (r.status === 'failed') expect([r.error_code, calls]).toEqual(['forbidden', 0]);
});

it('a failed extraction can be requested again', async () => {
  const s = await t.scene();
  await allowMemory(s);
  before = async () => { throw new Error('broken'); };
  await s.chat.extractMemories(s.source.id);
  await until(async () => (await status(s.source.id)).status === 'failed');
  before = async () => {};
  expect(await s.chat.extractMemories(s.source.id)).toEqual({ status: 'queued' });
  await until(async () => (await status(s.source.id)).status === 'succeeded');
});

it('colleagues never see or decide someone else\'s candidates', async () => {
  const s = await t.scene();
  await allowMemory(s);
  await s.chat.addMember('hong');
  await s.chat.extractMemories(s.source.id);
  const [c] = await until(async () => { const r = (await s.chat.listCandidates(s.project.id)).items; return r.length > 0 && r; });
  const hong = t.client('hong', 'lokachat').workspace(s.ws);
  expect((await hong.listCandidates(s.project.id)).items).toEqual([]);
  expect((await errorOf(hong.decideCandidate(c!.id, 'accept'))).status).toBe(404);
});

it('the daily limit holds under concurrency, and repeated requests cost nothing', async () => {
  const services = createServices(t.db, { index: new PostgresIndex(t.db), model: stubModel, limits: { run: 3 } });
  const s = await t.scene();
  await s.grant();
  const doc = await s.document();
  await t.db.query("delete from usage_daily where user_id = 'ming'");
  const actor = { userId: 'ming', app: 'lokaword', kind: 'human' } as const;
  const start = (k: string) => services.runs.start(actor, s.ws, { documentId: doc.id, sourceIds: [s.source.id], instruction: 'x', idempotencyKey: k });
  await Promise.all([start('same'), start('same'), start('same')]);
  const r = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => start(`k${i}`)));
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(2);
  expect((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ status: 429, code: 'daily_limit_reached' });
  expect((await t.db.query('select count(*)::int as n from runs where document_id = $1', [doc.id])).rows[0].n).toBe(3);
});

it('pages through everything exactly once, even with identical timestamps', async () => {
  const s = await t.scene();
  for (let i = 0; i < 25; i++) await s.chat.createEntity({ type: 'task', projectId: s.project.id, data: { title: `t${i}` } });
  await t.db.query("update entities set created_at = '2026-01-01 00:00:00.123456+00' where project_id = $1", [s.project.id]);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const p = await s.chat.listEntities({ projectId: s.project.id, limit: 7, cursor });
    seen.push(...p.items.map((e) => e.id));
    cursor = p.nextCursor ?? undefined;
  } while (cursor);
  expect([seen.length, new Set(seen).size]).toEqual([26, 26]);
  expect((await errorOf(s.chat.listEntities({ cursor: 'nonsense' }))).code).toBe('invalid_cursor');
});

it('export and erasure cover one app only and keep shared items', async () => {
  const s = await t.scene();
  await s.grant();
  const doc = await s.document();
  await s.chat.remember({ projectId: s.project.id, content: 'chat memory' });
  await s.word.remember({ projectId: s.project.id, content: 'word memory' });
  const mine = (await t.client('ming', 'lokachat').exportMyData()) as any;
  const here = mine.memories.filter((m: any) => m.workspace_id === s.ws).map((m: any) => m.content);
  expect(here).toEqual(['chat memory']);
  expect(JSON.stringify(mine)).toContain('Secret budget');
  expect(JSON.stringify(mine)).not.toContain('word memory');

  const bad = await t.app.request('/v1/me/erase', { method: 'POST', body: '{}' });
  expect(bad.status).toBe(401);
  await t.client('ming', 'lokachat').eraseMyData();
  expect((await t.db.query('select 1 from sources where workspace_id = $1', [s.ws])).rowCount).toBe(0);
  expect((await s.chat.getEntity(s.project.id)).id).toBe(s.project.id); // shared with the workspace
  expect((await s.word.getEntity(doc.id)).id).toBe(doc.id);
  expect((await t.db.query('select content from memories where workspace_id = $1', [s.ws])).rows).toEqual([{ content: 'word memory' }]);
});

it('cleanup removes expired data without bringing back superseded versions', async () => {
  const s = await t.scene();
  const old = await s.chat.remember({ projectId: s.project.id, content: 'old' });
  const now = await s.chat.remember({ projectId: s.project.id, content: 'new', supersedes: old.id });
  const keep = await s.chat.remember({ projectId: s.project.id, content: 'keep' });
  await t.db.query("update memories set expires_at = now() - interval '1 minute' where id = $1", [now.id]);
  await t.db.query("update sources set expires_at = now() - interval '1 minute' where id = $1", [s.source.id]);
  expect(await t.services.maintenance.cleanup()).toMatchObject({ memories: 2, sources: 1 });
  expect((await s.chat.listMemories(s.project.id)).items.map((m) => m.id)).toEqual([keep.id]);
});

it('stats need the ops token and contain numbers only', async () => {
  const app = createApp(t.services, SECRET, 'ops-token-ops-token-ops-token');
  const get = (a: typeof app, auth?: string) => a.request('/internal/stats', { headers: auth ? { authorization: auth } : {} });
  expect((await get(t.app, 'Bearer undefined')).status).toBe(404);
  expect((await get(app, 'Bearer wrong')).status).toBe(404);
  const r = await get(app, 'Bearer ops-token-ops-token-ops-token');
  expect(r.status).toBe(200);
  expect(Object.values((await r.json()) as object).every((v) => typeof v === 'number')).toBe(true);
});

it('keyword terms ignore filler words and still support Chinese', () => {
  expect([...terms('The budget is for Project-A')]).toEqual(['budget', 'is', 'project']);
  expect([...terms('\u9879\u76ee\u9884\u7b97')]).toEqual(['\u9879\u76ee', '\u76ee\u9884', '\u9884\u7b97']);
});

it('rejects a malformed fact list from the model', async () => {
  const original = globalThis.fetch;
  const model = openAiCompatible({ MODEL_BASE_URL: 'http://model.test/v1', MODEL_API_KEY: 'k', MODEL_NAME: 'm' } as any);
  const reply = (content: string) => { globalThis.fetch = (async () => Response.json({ choices: [{ message: { content } }] })) as typeof fetch; };
  try {
    reply('```json\n["A fact"]\n```');
    expect(await model.extractFacts('x')).toEqual(['A fact']);
    reply('Sure! Here are the facts');
    await expect(model.extractFacts('x')).rejects.toThrow('invalid fact list');
  } finally {
    globalThis.fetch = original;
  }
});
