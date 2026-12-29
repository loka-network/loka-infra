import { randomUUID } from 'node:crypto';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { requestTask, watchChanges } from '../src/client/nostr.ts';
import type { Change } from '../src/nostr/protocol.ts';
import { wrap } from '../src/nostr/protocol.ts';
import { Relays } from '../src/nostr/relays.ts';
import { stubModel } from '../src/runtime/model.ts';
import { errorOf, setup, until } from './helpers.ts';
import { startRelay } from './relay.ts';

const key = () => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) }; };
const [service, partner, stranger] = [key(), key(), key()];
let relay: Awaited<ReturnType<typeof startRelay>>;
let t: Awaited<ReturnType<typeof setup>>;
let calls = 0;
let answer: string | undefined;
const workers: { start(): void; stop(): Promise<void> }[] = [];
const watchers: { stop(): Promise<void> }[] = [];

beforeAll(async () => {
  relay = await startRelay({ strict: true });
  t = await setup({
    nostr: { secretKey: service.sk, pubkey: service.pk, relays: [relay.url], partners: [partner.pk] },
    limits: { partner_task: 4 },
    model: { ...stubModel, generate: async (p) => { calls++; return answer ?? stubModel.generate(p); } },
  });
  for (const w of [t.dispatcher(), t.dispatcher()]) { w.start(); workers.push(w); } // two workers receive everything twice
});
afterAll(async () => {
  await Promise.all([...watchers, ...workers].map((w) => w.stop()));
  await relay.stop();
  await t.db.end();
});

const device = async (user: string, app: 'lokachat' | 'lokaword' | 'exchange') => {
  const k = key();
  const { servicePubkey, relays } = await t.client(user, app).registerDevice(k.pk, 'Phone');
  const got: Change[] = [];
  const w = watchChanges({ relays, servicePubkey, secretKey: k.sk, onChange: (c) => void got.push(c) });
  watchers.push(w);
  await w.ready;
  return { ...k, got, about: (id: string) => got.filter((c) => c.id === id) };
};
const idle = () => until(async () => (await t.db.query("select count(*)::int as n from outbox where status in ('pending', 'leased')")).rows[0].n === 0);

it('devices learn only about items their user could open in that app', async () => {
  const s = await t.scene();
  await s.chat.addMember('hong');
  const [mingChat, mingWord, hong, exchange] = await Promise.all([device('ming', 'lokachat'), device('ming', 'lokaword'), device('hong', 'lokachat'), device('ming', 'exchange')]);

  const secret = await s.chat.createEntity({ type: 'task', projectId: s.project.id, level: 'L2', data: { title: 'Private title' } });
  const shared = await s.chat.createEntity({ type: 'task', projectId: s.project.id, level: 'L1', data: { title: 'Shared title' } });
  await until(async () => mingChat.about(secret.id).length && mingChat.about(shared.id).length && hong.about(shared.id).length);
  await idle();
  expect(hong.about(secret.id)).toEqual([]);
  expect(mingWord.got).toEqual([]);

  await s.grant();
  await s.chat.patchEntity(secret.id, 1, { title: 'New title' });
  const [n] = await until(async () => { const r = mingWord.about(secret.id); return r.length > 0 && r; });
  expect(n).toEqual({ resource: 'entity', workspaceId: s.ws, id: secret.id, version: 2 });
  expect((await s.word.getEntity(n!.id)).data).toMatchObject({ title: 'New title' });

  await idle();
  expect(exchange.got).toEqual([]);
  expect(JSON.stringify(relay.events())).not.toMatch(/title|Private|Shared/);
  expect(JSON.stringify(relay.events())).not.toContain(secret.id);
});

it('memories: created, corrected and deleted', async () => {
  const s = await t.scene();
  const d = await device('ming', 'lokachat');
  const old = await s.chat.remember({ projectId: s.project.id, content: 'Launch in May' });
  const fixed = await s.chat.remember({ projectId: s.project.id, content: 'Launch in June', supersedes: old.id });
  await until(async () => d.about(old.id).some((c) => c.deleted) && d.about(fixed.id).length);
  expect((await errorOf(s.chat.getMemory(old.id))).status).toBe(404);
  expect((await s.chat.getMemory(fixed.id)).content).toBe('Launch in June');
  await s.chat.forget(fixed.id);
  await until(async () => d.about(fixed.id).some((c) => c.deleted));
});

it('device registration: validated, listed, removable, and erased with the account', async () => {
  const c = t.client('lee', 'lokachat');
  expect((await errorOf(c.registerDevice('f'.repeat(64), 'x'))).code).toBe('invalid_pubkey');
  expect((await errorOf(c.registerDevice('nope', 'x'))).status).toBe(400);
  const [a, b] = [key(), key()];
  await c.registerDevice(a.pk, 'Phone');
  await c.registerDevice(a.pk, 'Renamed');
  await c.registerDevice(b.pk, 'Laptop');
  expect((await c.listDevices()).items.map((d) => d.label)).toEqual(['Renamed', 'Laptop']);
  expect((await t.client('ming', 'lokachat').listDevices()).items.some((d) => d.pubkey === a.pk)).toBe(false);
  expect((await errorOf(t.client('ming', 'lokachat').removeDevice(a.pk))).status).toBe(404);
  await c.removeDevice(a.pk);
  expect((await c.exportMyData()).devices).toHaveLength(1);
  expect((await c.eraseMyData()).deleted.devices).toBe(1);
  await Promise.all(Array.from({ length: 25 }, () => c.registerDevice(key().pk, 'Many').catch(() => {})));
  expect((await c.listDevices()).items).toHaveLength(20);
});

const ask = (k: { sk: Uint8Array }, o: { taskId?: string; timeoutMs?: number } = {}) =>
  requestTask({ relays: [relay.url], agentPubkey: service.pk, secretKey: k.sk, instruction: 'Summarize', input: 'Partner text', ...o });

it('partner tasks: answered once, strangers ignored, input removed, daily limit enforced', async () => {
  calls = 0;
  const taskId = randomUUID();
  const r = await ask(partner, { taskId });
  expect(r).toMatchObject({ taskId, status: 'succeeded' });
  expect(r.status === 'succeeded' && r.output).toContain('Partner text');
  // The same task sent again in a new envelope
  const again = new Relays([relay.url], partner.sk);
  await again.publish(wrap(partner.sk, service.pk, 'loka/task-request/1', { taskId, instruction: 'Summarize', input: 'Partner text' }));
  await again.close();
  await expect(ask(stranger, { timeoutMs: 1000 })).rejects.toThrow(/No answer/);
  await idle();
  expect(calls).toBe(1);
  const { rows } = await t.db.query('select partner, instruction, input, status from partner_tasks');
  expect(rows).toEqual([{ partner: partner.pk, instruction: null, input: null, status: 'succeeded' }]);

  answer = 'x'.repeat(50_000);
  expect(await ask(partner)).toMatchObject({ status: 'failed', code: 'result_too_large' });
  answer = undefined;
  await Promise.all([ask(partner), ask(partner)]);
  expect(await ask(partner)).toMatchObject({ status: 'failed', code: 'daily_limit_reached' });
  expect(calls).toBe(4);
});

it('an unreachable relay does not hold up other work, and the notice arrives later', async () => {
  const s = await t.scene();
  const d = await device('ming', 'lokachat');
  await relay.stop();
  const task = await s.chat.createEntity({ type: 'task', projectId: s.project.id, level: 'L2', data: { title: 'Offline' } });
  await s.grant();
  const doc = await s.document();
  const run = await s.word.startRun({ documentId: doc.id, sourceIds: [s.source.id], instruction: 'Write', idempotencyKey: randomUUID() });
  await until(async () => (await s.word.getRun(run.id)).status === 'succeeded', 5000);
  expect(d.about(task.id)).toEqual([]);
  await relay.start();
  await t.db.query("update outbox set status = 'pending', attempts = 0, available_at = now() where topic = 'nostr.publish' and status in ('pending', 'dead')");
  await until(async () => d.about(task.id).length);
});
