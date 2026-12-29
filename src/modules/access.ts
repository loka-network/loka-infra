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

/** 数据库行里与权限有关的公共字段。 */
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
 * 所有读写的唯一入口。审计用独立连接写入，业务事务回滚时拒绝记录仍会保留，
 * 因此这里的方法都要在开启事务之前调用。
 */
export class Access {
  constructor(private db: Db) {}

  /** 非成员一律得到"不存在"，不泄露工作区是否存在。 */
  async requireMember(actor: Actor, workspaceId: string): Promise<'owner' | 'member'> {
    const { rows } = await this.db.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [workspaceId, actor.userId]);
    if (!rows[0]) throw notFound('工作区');
    return rows[0].role;
  }

  /** 全部通过才返回；有一项被拒绝就抛错。 */
  async authorize(actor: Actor, action: Action, purpose: Purpose, items: Guarded[]) {
    const decisions = await this.evaluate(actor, action, purpose, items);
    const bad = decisions.find((d) => !d.allowed);
    if (bad) throw new AppError(403, 'forbidden', '没有权限访问该数据', { reason: bad.reason });
  }

  /** 列表和搜索用：静默去掉无权查看的内容。 */
  async filter<T>(actor: Actor, purpose: Purpose, items: T[], toGuard: (t: T) => Guarded): Promise<T[]> {
    const decisions = await this.evaluate(actor, 'read', purpose, items.map(toGuard), true);
    return items.filter((_, i) => decisions[i]!.allowed);
  }

  private async evaluate(actor: Actor, action: Action, purpose: Purpose, items: Guarded[], onlyLogAllowed = false): Promise<Decision[]> {
    const workspaceId = items[0]?.workspaceId;
    if (!workspaceId) return [];
    if (items.some((i) => i.workspaceId !== workspaceId)) throw new Error('一次只能检查同一工作区的数据');
    await this.requireMember(actor, workspaceId);
    const { rows } = await this.db.query('select * from grants where workspace_id = $1 and user_id = $2 and revoked_at is null', [workspaceId, actor.userId]);
    const grants = rows.map(toGrant);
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
   * 授权必须由数据所在的应用发起：LokaWord 不能拿着用户的登录状态，
   * 自己给自己开通读取 LokaChat 的权限。
   */
  async createGrant(
    actor: Actor,
    project: Guarded,
    g: { toApp: App; purposes: Purpose[]; actions: Action[]; maxLevel: Level; expiresAt?: Date },
  ): Promise<Grant> {
    await this.authorize(actor, 'read', 'view', [project]);
    if ((g.toApp === 'exchange') !== (actor.app === 'exchange'))
      throw new AppError(403, 'exchange_isolated', '交易所与其他应用之间不能互相授权');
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

  /** 用户可以在任何应用里撤销自己的授权，下一次读取立即生效。 */
  async revokeGrant(actor: Actor, workspaceId: string, grantId: string) {
    const { rowCount } = await this.db.query(
      'update grants set revoked_at = coalesce(revoked_at, now()) where id = $1 and workspace_id = $2 and user_id = $3',
      [grantId, workspaceId, actor.userId],
    );
    if (!rowCount) throw notFound('授权');
  }
}
