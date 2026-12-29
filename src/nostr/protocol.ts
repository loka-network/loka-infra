import { createRumor, createSeal } from 'nostr-tools/nip59';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, type Event, type VerifiedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { z } from 'zod';

/** Postgres cannot store NUL, and a request that can never be saved would be delivered forever. */
const text = (max: number) => z.string().trim().min(1).max(max).refine((s) => !s.includes('\0'), 'Must not contain NUL');

/**
 * Message formats, documented in docs/nostr.md. This file also runs in browsers and mobile apps.
 * Every message is a NIP-59 gift wrap: relays see only the recipient's key, a size and a blurred time.
 */
const Payloads = {
  /** Carries no content, title or level. The device fetches the item through the API. */
  'loka/change/1': z.object({
    resource: z.enum(['entity', 'memory']),
    workspaceId: z.uuid(),
    id: z.uuid(),
    version: z.number().int().positive().optional(),
    deleted: z.boolean().optional(),
  }),
  'loka/task-request/1': z.object({
    /** Chosen by the requester. Sending the same id again does not start a second task. */
    taskId: z.uuid(),
    instruction: text(2000),
    input: text(20_000),
  }),
  'loka/task-result/1': z.discriminatedUnion('status', [
    z.object({ taskId: z.uuid(), status: z.literal('succeeded'), output: z.string() }),
    z.object({ taskId: z.uuid(), status: z.literal('failed'), code: z.string() }),
  ]),
};
export type MessageType = keyof typeof Payloads;
export type Payload<T extends MessageType> = z.infer<(typeof Payloads)[T]>;
export type Change = Payload<'loka/change/1'>;
export type TaskResult = Payload<'loka/task-result/1'>;
export type Message = {
  [T in MessageType]: { type: T; from: string; sentAt: Date; payload: Payload<T> };
}[MessageType];

export const WRAP_KIND = 1059;
const APP_DATA_KIND = 78; // NIP-78 application data; only the recipient can see it
const DAY = 86_400;
/** NIP-59 sets timestamps up to two days back, so readers must look at least this far. */
export const LOOKBACK_SECONDS = 3 * DAY;
/** NIP-44 allows 65,535 bytes per layer, and the inner layer grows by about a third. */
const MAX_BYTES = 40_000;

export class MessageTooLarge extends Error {}

export function wrap<T extends MessageType>(secretKey: Uint8Array, to: string, type: T, payload: Payload<T>, ttlDays = 7): VerifiedEvent {
  // Parsing drops unknown fields, so extra content cannot leak through
  const content = JSON.stringify(Payloads[type].parse(payload));
  const rumor = createRumor({ kind: APP_DATA_KIND, content, tags: [['d', type]] }, secretKey);
  if (new TextEncoder().encode(JSON.stringify(rumor)).length > MAX_BYTES) throw new MessageTooLarge('Message is too large for Nostr');
  const oneTimeKey = generateSecretKey();
  const createdAt = Math.floor(Date.now() / 1000 - Math.random() * 2 * DAY);
  return finalizeEvent(
    {
      kind: WRAP_KIND,
      created_at: createdAt,
      // Counted from the blurred time, so that expiry does not reveal when the message was sent
      tags: [['p', to], ['expiration', String(createdAt + (ttlDays + 2) * DAY)]],
      content: nip44.encrypt(JSON.stringify(createSeal(rumor, secretKey, to)), nip44.getConversationKey(oneTimeKey, to)),
    },
    oneTimeKey,
  );
}

/** Returns null for anything that is not a valid message for this key. Anyone can send garbage. */
export function unwrap(secretKey: Uint8Array, event: Event): Message | null {
  try {
    const rumor = nip59.unwrapEvent(event, secretKey); // checks the sender's signature
    const type = rumor.tags.find((t) => t[0] === 'd')?.[1] as MessageType;
    if (rumor.kind !== APP_DATA_KIND || !Object.hasOwn(Payloads, type)) return null;
    const payload = Payloads[type].parse(JSON.parse(rumor.content));
    return { type, from: rumor.pubkey, sentAt: new Date(rumor.created_at * 1000), payload } as Message;
  } catch {
    return null;
  }
}

/** Throws if the key is not a usable public key. A 64-character hex string is not always one. */
export const assertPubkey = (pubkey: string) => void nip44.getConversationKey(generateSecretKey(), pubkey);

/** Public NIP-89 listing that tells others which requests this agent accepts. */
export const agentListing = (secretKey: Uint8Array, a: { name: string; about: string }): VerifiedEvent =>
  finalizeEvent(
    {
      kind: 31990,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', 'loka-agent'], ['k', String(APP_DATA_KIND)], ['t', 'loka/task-request/1']],
      content: JSON.stringify({ name: a.name, about: a.about }),
    },
    secretKey,
  );
