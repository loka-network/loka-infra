import { AppError, notFound } from '../core/errors.ts';
import { decide, type Decision } from '../core/policy.ts';
import type { Action, Actor, App, Grant, Level, Protected, Purpose } from '../core/types.ts';
import type { Db } from '../db/db.ts';

type Kind = 'entity' | 'source' | 'memory';
export type Guarded = Protected & { kind: Kind };

const toGrant = (r: any): Grant => ({
  id: r.id,
  workspaceId: r.workspace_id,
  projectId: r.project_id,
  userId: r.user_id,
  toApp: r.to_app,
  fromApp: r.from_app,
  purposes: r.purposes,
  actions: r.actions,
  maxLevel: r.max_level,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
});

/** The access-related columns shared by all protected tables. */
export const guard = (kind: Kind, r: any): Guarded => ({
  kind,
  id: r.id,
  workspaceId: r.workspace_id,
  projectId: r.project_id,
  ownerId: r.owner_id,
  originApp: r.origin_app,
  level: r.level,
  expiresAt: r.expires_at,
});

/**
 * The single entry point for reads and writes. Audit rows use their own connection, so denials
 * survive a rollback. Call these methods before opening a transaction.
 */
export class Access {
  constructor(private db: Db) {}

  /** Non-members always get "not found", which does not reveal whether the workspace exists. */
  async requireMember(actor: Actor, workspaceId: string): Promise<'owner' | 'member'> {
    const { rows } = await this.db.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [workspaceId, actor.userId]);
    if (!rows[0]) throw notFound('Workspace');
    return rows[0].role;
  }

  /** Returns only if every item is allowed; otherwise throws. */
  async authorize(actor: Actor, action: Action, purpose: Purpose, items: Guarded[]) {
    const decisions = await this.evaluate(actor, action, purpose, items);
    const bad = decisions.find((d) => !d.allowed);
    if (bad) throw new AppError(403, 'forbidden', 'You do not have access to this data', { reason: bad.reason });
  }

  /** For lists and search: silently drops items the actor may not see. */
  async filter<T>(actor: Actor, purpose: Purpose, items: T[], toGuard: (t: T) => Guarded): Promise<T[]> {
    const decisions = await this.evaluate(actor, 'read', purpose, items.map(toGuard), true);
    return items.filter((_, i) => decisions[i]!.allowed);
  }

  /** For background notices that carry only an id. Not logged, because nobody reads the item here. */
  async couldRead(actor: Actor, item: Guarded): Promise<boolean> {
    return decide(actor, 'read', 'view', item, await this.activeGrants(actor, item.workspaceId)).allowed;
  }

  private async activeGrants(actor: Actor, workspaceId: string): Promise<Grant[]> {
    const { rows } = await this.db.query('select * from grants where workspace_id = $1 and user_id = $2 and revoked_at is null', [workspaceId, actor.userId]);
    return rows.map(toGrant);
  }

  private async evaluate(actor: Actor, action: Action, purpose: Purpose, items: Guarded[], onlyLogAllowed = false): Promise<Decision[]> {
    const workspaceId = items[0]?.workspaceId;
    if (!workspaceId) return [];
    if (items.some((i) => i.workspaceId !== workspaceId)) throw new Error('All items must belong to the same workspace');
    await this.requireMember(actor, workspaceId);
    const grants = await this.activeGrants(actor, workspaceId);
    const decisions = items.map((i) => decide(actor, action, purpose, i, grants));

    const log = items.flatMap((i, n) => {
      const d = decisions[n]!;
      return onlyLogAllowed && !d.allowed ? [] : [{ kind: i.kind, id: i.id, allowed: d.allowed, reason: d.reason, grant_id: d.grantId ?? null }];
    });
    await this.db.query(
      `insert into access_log (workspace_id, user_id, app, actor_kind, run_id, action, purpose, resource_kind, resource_id, allowed, reason, grant_id)
       select $1, $2, $3, $4, $5, $6, $7, x.kind, x.id, x.allowed, x.reason, x.grant_id
         from jsonb_to_recordset($8::jsonb) as x(kind text, id uuid, allowed boolean, reason text, grant_id uuid)`,
      [workspaceId, actor.userId, actor.app, actor.kind, actor.runId ?? null, action, purpose, JSON.stringify(log)],
    );
    return decisions;
  }

  /**
   * Grants must come from the app that holds the data: LokaWord cannot use the user's session
   * to give itself access to LokaChat.
   */
  async createGrant(
    actor: Actor,
    project: Guarded,
    g: { toApp: App; purposes: Purpose[]; actions: Action[]; maxLevel: Level; expiresAt?: Date },
  ): Promise<Grant> {
    await this.authorize(actor, 'read', 'view', [project]);
    if ((g.toApp === 'exchange') !== (actor.app === 'exchange'))
      throw new AppError(403, 'exchange_isolated', 'Grants between the exchange and other apps are not allowed');
    const { rows } = await this.db.query(
      `insert into grants (workspace_id, project_id, user_id, from_app, to_app, purposes, actions, max_level, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [project.workspaceId, project.id, actor.userId, actor.app, g.toApp, g.purposes, g.actions, g.maxLevel, g.expiresAt ?? null],
    );
    return toGrant(rows[0]);
  }

  async listGrants(actor: Actor, workspaceId: string): Promise<Grant[]> {
    await this.requireMember(actor, workspaceId);
    const { rows } = await this.db.query('select * from grants where workspace_id = $1 and user_id = $2 order by created_at desc', [workspaceId, actor.userId]);
    return rows.map(toGrant);
  }

  /** Users can revoke their grants from any app. It takes effect on the next read. */
  async revokeGrant(actor: Actor, workspaceId: string, grantId: string) {
    const { rowCount } = await this.db.query(
      'update grants set revoked_at = coalesce(revoked_at, now()) where id = $1 and workspace_id = $2 and user_id = $3',
      [grantId, workspaceId, actor.userId],
    );
    if (!rowCount) throw notFound('Grant');
  }
}
