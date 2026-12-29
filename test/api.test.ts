import { afterAll, beforeAll, expect, it } from 'vitest';
import { issueToken } from '../src/http/app.ts';
import { errorOf, SECRET, setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => void (t = await setup()));
afterAll(() => t.db.end());

it('rejects missing, forged and expired tokens', async () => {
  const call = (auth?: string) => t.app.request('/v1/workspaces', { method: 'POST', headers: auth ? { authorization: auth } : {}, body: '{"name":"x"}' });
  expect((await call()).status).toBe(401);
  expect((await call(`Bearer ${await issueToken('y'.repeat(32), 'ming', 'lokachat')}`)).status).toBe(401);
  expect((await call(`Bearer ${await issueToken(SECRET, 'ming', 'lokachat', -10)}`)).status).toBe(401);
  expect((await call(`Bearer ${await issueToken(SECRET, 'ming', 'lokachat')}`)).status).toBe(201);
});

it('outsiders cannot tell a workspace exists; colleagues see the project but not private items', async () => {
  const s = await t.scene();
  expect((await errorOf(t.client('stranger', 'lokachat').workspace(s.ws).listEntities())).status).toBe(404);
  await s.chat.addMember('hong');
  const hong = t.client('hong', 'lokachat').workspace(s.ws);
  expect((await hong.getEntity(s.project.id)).data.name).toBe('A');
  const secret = await s.chat.createEntity({ type: 'task', projectId: s.project.id, level: 'L2', data: { title: 'Private task' } });
  await s.chat.relate(s.project.id, 'mentions', secret.id);
  expect((await errorOf(hong.getEntity(secret.id))).details.reason).toBe('private_to_owner');
  expect((await hong.listEntities()).items.map((e) => e.id)).toEqual([s.project.id]);
  expect((await hong.relations(s.project.id)).items).toEqual([]);
  expect((await s.chat.relations(s.project.id)).items).toHaveLength(1);
  expect((await errorOf(hong.addMember('x'))).status).toBe(403);
});

it('access to one workspace gives no access to another', async () => {
  const [a, b] = [await t.scene(), await t.scene()];
  expect((await errorOf(a.chat.getEntity(b.project.id))).status).toBe(404);
  expect((await errorOf(a.chat.relate(a.project.id, 'mentions', b.project.id))).status).toBe(404);
});

it('LokaWord cannot grant itself access to LokaChat', async () => {
  const s = await t.scene();
  expect((await errorOf(s.word.grant({ projectId: s.project.id, toApp: 'lokaword', purposes: ['view'], maxLevel: 'L2' }))).status).toBe(403);
});

it('a grant allows reading and revoking it takes effect at once', async () => {
  const s = await t.scene();
  expect((await errorOf(s.word.getEntity(s.project.id))).details.reason).toBe('no_grant');
  const g = await s.grant();
  expect((await s.word.getEntity(s.project.id)).id).toBe(s.project.id);
  await s.word.revokeGrant(g.id);
  expect((await errorOf(s.word.getEntity(s.project.id))).status).toBe(403);
});

it('the exchange cannot reach chat data or be granted access', async () => {
  const s = await t.scene();
  expect((await errorOf(s.chat.grant({ projectId: s.project.id, toApp: 'exchange', purposes: ['view'], maxLevel: 'L0' }))).code).toBe('exchange_isolated');
  const ex = t.client('ming', 'exchange').workspace(s.ws);
  expect((await errorOf(ex.getEntity(s.project.id))).details.reason).toBe('exchange_isolated');
  expect((await ex.listEntities()).items).toEqual([]);
  expect((await ex.listMemories(s.project.id)).items).toEqual([]);
});

it('derived data inherits the highest source level', async () => {
  const s = await t.scene();
  const e = await s.chat.createEntity({ type: 'task', projectId: s.project.id, level: 'L0', data: { title: 'x' }, sourceIds: [s.source.id] });
  const m = await s.chat.remember({ projectId: s.project.id, content: 'x', level: 'L0', sourceIds: [s.source.id] });
  expect([e.level, m.level]).toEqual(['L2', 'L2']);
});

it('rejects L3 and unknown fields without echoing the content', async () => {
  const s = await t.scene();
  const e = await errorOf(s.chat.addSource({ projectId: s.project.id, externalId: 'x', content: 'passport number', level: 'L3' as any }));
  expect(e.status).toBe(400);
  expect((await errorOf(s.chat.createEntity({ type: 'project', data: { name: 'A', secret: 'zzz' } }))).status).toBe(400);
  expect(JSON.stringify(e.details)).not.toContain('passport number');
});

it('memory: a correction hides the old version, and deleting removes both', async () => {
  const s = await t.scene();
  const old = await s.chat.remember({ projectId: s.project.id, content: 'The budget is 30,000' });
  const now = await s.chat.remember({ projectId: s.project.id, content: 'The budget is 50,000', supersedes: old.id });
  expect((await s.chat.searchMemories(s.project.id, 'budget')).items.map((m) => m.id)).toEqual([now.id]);
  expect((await errorOf(s.chat.remember({ projectId: s.project.id, content: 'x', supersedes: old.id }))).code).toBe('already_superseded');
  await s.chat.forget(now.id);
  expect((await s.chat.listMemories(s.project.id)).items).toEqual([]);
  expect((await t.db.query('select 1 from memories where project_id = $1', [s.project.id])).rowCount).toBe(0);
});

it('the audit log records denials and never contains content', async () => {
  const s = await t.scene();
  await errorOf(s.word.getEntity(s.project.id));
  const { rows } = await t.db.query('select * from access_log where workspace_id = $1', [s.ws]);
  expect(rows.some((r) => !r.allowed && r.reason === 'no_grant')).toBe(true);
  expect(JSON.stringify(rows)).not.toContain('Secret');
});
