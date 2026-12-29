import { AppError, notFound } from '../core/errors.ts';
import type { Actor, App } from '../core/types.ts';
import { tx, type Db, type Queryable } from '../db/db.ts';
import { enqueue } from '../db/outbox.ts';
import { assertPubkey, wrap } from '../nostr/protocol.ts';
import type { Access, Guarded } from './access.ts';

export interface NostrIdentity {
  secretKey: Uint8Array;
  pubkey: string;
  relays: string[];
  /** Public keys of organizations that may send tasks. */
  partners: string[];
}
export interface ChangedItem {
  item: Omit<Guarded, 'expiresAt'>;
  version?: number;
  deleted?: boolean;
}
export interface Device {
  pubkey: string;
  label: string;
  createdAt: Date;
}
const MAX_DEVICES = 20;

/** Call inside the business transaction. Costs one lookup when nobody in the workspace has a device. */
export async function noteChange(c: Queryable, { item, version, deleted }: ChangedItem) {
  const { kind, id, workspaceId, projectId, ownerId, originApp, level } = item; // ids only, never content
  const { rowCount } = await c.query('select 1 from devices d join workspace_members m using (user_id) where m.workspace_id = $1 limit 1', [workspaceId]);
  if (rowCount) await enqueue(c, 'nostr.notify', { item: { kind, id, workspaceId, projectId, ownerId, originApp, level }, version, deleted });
}

export class Devices {
  constructor(private db: Db, private access: Access, private nostr?: NostrIdentity) {}

  async register(actor: Actor, d: { pubkey: string; label: string }) {
    if (!this.nostr) throw new AppError(404, 'nostr_disabled', 'Change notices are not enabled on this server');
    try {
      assertPubkey(d.pubkey);
    } catch {
      throw new AppError(400, 'invalid_pubkey', 'This is not a valid public key');
    }
    await tx(this.db, async (c) => {
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 1))', [actor.userId]);
      const { rows } = await c.query('select count(*)::int as n from devices where user_id = $1 and app = $2 and pubkey <> $3', [actor.userId, actor.app, d.pubkey]);
      if (rows[0].n >= MAX_DEVICES) throw new AppError(409, 'too_many_devices', `You can register up to ${MAX_DEVICES} devices per app`);
      await c.query(
        'insert into devices (user_id, app, pubkey, label) values ($1,$2,$3,$4) on conflict (user_id, app, pubkey) do update set label = $4',
        [actor.userId, actor.app, d.pubkey, d.label],
      );
    });
    return { servicePubkey: this.nostr.pubkey, relays: this.nostr.relays };
  }

  async list(actor: Actor): Promise<Device[]> {
    const { rows } = await this.db.query('select pubkey, label, created_at as "createdAt" from devices where user_id = $1 and app = $2 order by created_at', [actor.userId, actor.app]);
    return rows;
  }

  async remove(actor: Actor, pubkey: string) {
    const { rowCount } = await this.db.query('delete from devices where user_id = $1 and app = $2 and pubkey = $3', [actor.userId, actor.app, pubkey]);
    if (!rowCount) throw notFound('Device');
  }

  /** Called by the worker. Notifies only devices whose user could open the item in that app right now. */
  async notify({ item, version, deleted }: ChangedItem) {
    const nostr = this.nostr;
    if (!nostr) return;
    const { rows } = await this.db.query(
      `select d.user_id, d.app, array_agg(d.pubkey) as pubkeys from devices d join workspace_members m using (user_id)
        where m.workspace_id = $1 group by d.user_id, d.app`,
      [item.workspaceId],
    );
    const to: string[] = [];
    for (const r of rows as { user_id: string; app: App; pubkeys: string[] }[])
      if (await this.access.couldRead({ userId: r.user_id, app: r.app, kind: 'human' }, { ...item, expiresAt: null })) to.push(...r.pubkeys);
    if (!to.length) return;
    const change = { resource: item.kind as 'entity' | 'memory', workspaceId: item.workspaceId, id: item.id, version, deleted };
    await tx(this.db, async (c) => {
      // Signed here and sent by a second job, so retries repeat the same event and relays drop duplicates
      for (const pubkey of new Set(to)) await enqueue(c, 'nostr.publish', { event: wrap(nostr.secretKey, pubkey, 'loka/change/1', change) }, 10);
    });
  }
}
