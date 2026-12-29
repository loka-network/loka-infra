import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { expect, it } from 'vitest';
import { buildSyncEvent, readSyncEvent } from '../src/runtime/nostr.ts';

it('同步事件：签名有效，只有接收方能解开，多余字段不会带出去', () => {
  const [a, b, eve] = [generateSecretKey(), generateSecretKey(), generateSecretKey()];
  const p = { resource: 'entity' as const, id: 'ent-123', version: 7, content: '机密正文' };
  const e = buildSyncEvent(a, getPublicKey(b), 'random-tag', p);
  expect(verifyEvent(e)).toBe(true);
  expect(JSON.stringify(e)).not.toMatch(/ent-123|机密/);
  expect(readSyncEvent(b, e.pubkey, e.content)).toEqual({ resource: 'entity', id: 'ent-123', version: 7 });
  expect(() => readSyncEvent(eve, e.pubkey, e.content)).toThrow();
});
