import { finalizeEvent, getPublicKey, type VerifiedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';

/** The only fields a pointer may carry: no content, title, summary or level. */
export interface SyncPointer {
  resource: 'entity' | 'memory';
  id: string;
  version: number;
}

/**
 * Builds an encrypted "something changed" notice between a user's own devices.
 * Uses the generic NIP-78 application data kind, so no new kind number is needed.
 * dTag must be random, never an entity id or name, because relays can read it.
 * Not connected to any publishing flow yet; see docs/nostr.md.
 */
export function buildSyncEvent(secretKey: Uint8Array, recipientPubkey: string, dTag: string, p: SyncPointer, now = Date.now()): VerifiedEvent {
  const { resource, id, version } = p; // pick fields explicitly so extra content cannot leak through
  const key = nip44.getConversationKey(secretKey, recipientPubkey);
  return finalizeEvent(
    { kind: 30078, created_at: Math.floor(now / 1000), tags: [['d', dTag]], content: nip44.encrypt(JSON.stringify({ v: 1, resource, id, version }), key) },
    secretKey,
  );
}

export function readSyncEvent(secretKey: Uint8Array, senderPubkey: string, content: string): SyncPointer {
  const { resource, id, version } = JSON.parse(nip44.decrypt(content, nip44.getConversationKey(secretKey, senderPubkey)));
  return { resource, id, version };
}
export { getPublicKey };
