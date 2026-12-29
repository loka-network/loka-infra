import { randomUUID } from 'node:crypto';
import { createRumor, createSeal, createWrap } from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '../src/core/config.ts';
import { agentListing, assertPubkey, LOOKBACK_SECONDS, unwrap, wrap, type Message } from '../src/nostr/protocol.ts';
import { Relays } from '../src/nostr/relays.ts';
import { until } from './helpers.ts';
import { startRelay } from './relay.ts';

const key = () => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) }; };
const change = () => ({ resource: 'entity' as const, workspaceId: randomUUID(), id: randomUUID(), version: 7 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
const relay = async (o?: { strict?: boolean; silent?: boolean }) => { const r = await startRelay(o); cleanup.push(r.stop); return r; };
const peer = (urls: string[], k = key()) => { const r = new Relays(urls, k.sk); cleanup.push(() => r.close()); return Object.assign(r, k); };

it('messages reveal nothing but the recipient, and extra fields never leave', () => {
  const [a, b, eve] = [key(), key(), key()];
  const c = change();
  const e = wrap(a.sk, b.pk, 'loka/change/1', { ...c, title: 'Secret title' } as any);
  expect(verifyEvent(e)).toBe(true);
  expect(e.pubkey).not.toBe(a.pk);
  expect(JSON.stringify(e)).not.toContain(a.pk);
  const m = unwrap(b.sk, e)!;
  expect(m).toMatchObject({ type: 'loka/change/1', from: a.pk });
  expect(m.payload).toEqual(c);
  expect(unwrap(eve.sk, e)).toBeNull();
  // The public timestamps must not give away the sending time
  const expiry = Number(e.tags.find((t) => t[0] === 'expiration')![1]);
  expect(expiry - e.created_at).toBe(9 * 86_400);
  expect(e.created_at).toBeGreaterThan(Date.now() / 1000 - LOOKBACK_SECONDS);
});

it('forged senders, unknown types and garbage are ignored', () => {
  const [a, b, eve] = [key(), key(), key()];
  const template = { kind: 78, tags: [['d', 'loka/change/1']], content: JSON.stringify(change()) };
  const forged = { ...createRumor(template, eve.sk), pubkey: a.pk };
  expect(unwrap(b.sk, createWrap(createSeal(forged, eve.sk, b.pk), b.pk))).toBeNull();
  const send = (t: object) => unwrap(b.sk, createWrap(createSeal(createRumor(t, a.sk), a.sk, b.pk), b.pk));
  expect(send(template)).not.toBeNull();
  expect(send({ ...template, tags: [['d', 'toString']] })).toBeNull();
  expect(send({ ...template, content: '{"resource":"entity"}' })).toBeNull();
  expect(send({ kind: 78, tags: [['d', 'loka/task-request/1']], content: JSON.stringify({ taskId: randomUUID(), instruction: 'a\0b', input: 'x' }) })).toBeNull();
});

it('size limit and key checks', () => {
  const [a, b] = [key(), key()];
  const result = (n: number) => wrap(a.sk, b.pk, 'loka/task-result/1', { taskId: randomUUID(), status: 'succeeded', output: 'x'.repeat(n) });
  expect(unwrap(b.sk, result(39_000))).not.toBeNull();
  expect(() => result(41_000)).toThrow(/too large/);
  expect(() => assertPubkey(a.pk)).not.toThrow();
  expect(() => assertPubkey('f'.repeat(64))).toThrow();
  const listing = agentListing(a.sk, { name: 'Loka', about: 'Drafts documents' });
  expect(verifyEvent(listing) && listing.kind).toBe(31990);
});

it('configuration: relays need a key, and bad values are rejected', () => {
  const base = { DATABASE_URL: 'x', AUTH_JWT_SECRET: 'x'.repeat(32) };
  expect(loadConfig(base).NOSTR_RELAYS).toEqual([]);
  expect(() => loadConfig({ ...base, NOSTR_RELAYS: 'wss://a.example' })).toThrow(/NOSTR_SECRET_KEY/);
  expect(() => loadConfig({ ...base, NOSTR_RELAYS: 'https://a.example', NOSTR_SECRET_KEY: '1'.repeat(64) })).toThrow();
  expect(loadConfig({ ...base, NOSTR_RELAYS: 'wss://a.example, ws://b.example', NOSTR_SECRET_KEY: '1'.repeat(64) }).NOSTR_RELAYS).toHaveLength(2);
});

for (const [name, mode] of [['an open relay', {}], ['a relay that requires login', { strict: true }], ['a relay that hides messages until login', { silent: true }]] as const)
  it(`stored and live delivery through ${name}`, async () => {
    const r = await relay(mode);
    const [a, b, eve] = [peer([r.url]), peer([r.url]), peer([r.url])];
    const got: string[] = [];
    const [first, second] = [change(), change()];
    await a.publish(wrap(a.sk, b.pk, 'loka/change/1', first)); // sent before the recipient is online
    await b.listen((m) => void got.push((m.payload as typeof first).id)).ready;
    const spied: Message[] = [];
    await eve.listen((m) => void spied.push(m)).ready;
    await a.publish(wrap(a.sk, b.pk, 'loka/change/1', second));
    await until(async () => got.length === 2);
    expect(got.sort()).toEqual([first.id, second.id].sort());
    expect(spied).toEqual([]);
  });

it('nothing is lost when the relay restarts, whatever the blurred timestamps are', async () => {
  const r = await relay();
  const [a, b] = [peer([r.url]), peer([r.url])];
  const got = new Set<string>();
  let count = 0;
  await b.listen((m) => { count++; got.add((m.payload as any).id); }).ready;
  const ids = Array.from({ length: 12 }, change);
  for (const c of ids.slice(0, 6)) await a.publish(wrap(a.sk, b.pk, 'loka/change/1', c));
  await until(async () => got.size === 6);
  await r.stop();
  await expect(a.publish(wrap(a.sk, b.pk, 'loka/change/1', ids[6]!))).rejects.toThrow(/No relay accepted/);
  await r.start();
  for (const c of ids.slice(6)) await a.publish(wrap(a.sk, b.pk, 'loka/change/1', c));
  await until(async () => got.size === 12);
  expect(count).toBe(12);
});

it('a message whose handler fails is delivered again', async () => {
  const r = await relay();
  const [a, b] = [peer([r.url]), peer([r.url])];
  let tries = 0;
  b.listen(() => { if (++tries < 3) throw new Error('database is down'); });
  await a.publish(wrap(a.sk, b.pk, 'loka/change/1', change()));
  await until(async () => tries === 3);
});

it('one reachable relay is enough', async () => {
  const [up, down] = [await relay(), await relay()];
  await down.stop();
  const [a, b] = [peer([down.url, up.url]), key()];
  await a.publish(wrap(a.sk, b.pk, 'loka/change/1', change()));
  expect(up.events()).toHaveLength(1);
});
