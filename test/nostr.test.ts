import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { expect, it } from 'vitest';
import { buildSyncEvent, readSyncEvent } from '../src/runtime/nostr.ts';

it('sync event: valid signature, readable only by the recipient, extra fields never leave', () => {
  const [a, b, eve] = [generateSecretKey(), generateSecretKey(), generateSecretKey()];
  const p = { resource: 'entity' as const, id: 'ent-123', version: 7, content: 'Secret content' };
  const e = buildSyncEvent(a, getPublicKey(b), 'random-tag', p);
  expect(verifyEvent(e)).toBe(true);
  expect(JSON.stringify(e)).not.toMatch(/ent-123|Secret/);
  expect(readSyncEvent(b, e.pubkey, e.content)).toEqual({ resource: 'entity', id: 'ent-123', version: 7 });
  expect(() => readSyncEvent(eve, e.pubkey, e.content)).toThrow();
});
