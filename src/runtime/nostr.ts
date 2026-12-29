import { finalizeEvent, getPublicKey, type VerifiedEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';

/** 指针里只允许出现这些字段：没有正文、标题、摘要，也没有级别。 */
export interface SyncPointer {
  resource: 'entity' | 'memory';
  id: string;
  version: number;
}

/**
 * 生成"某条数据有更新"的加密通知，用于用户自己的多台设备之间。
 * 使用 NIP-78 的通用应用数据 kind，不占用新的 kind 编号。
 * dTag 必须是随机值，不能用实体 id 或名称，因为 Relay 能看到它。
 * 目前未接入发布流程，见 docs/nostr.md。
 */
export function buildSyncEvent(secretKey: Uint8Array, recipientPubkey: string, dTag: string, p: SyncPointer, now = Date.now()): VerifiedEvent {
  const { resource, id, version } = p; // 显式挑字段，防止调用方多传内容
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
