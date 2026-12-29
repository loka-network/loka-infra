import { levelAtMost, type Action, type Actor, type Grant, type Protected, type Purpose } from './types.ts';

export type Decision = { allowed: boolean; reason: string; grantId?: string };

const deny = (reason: string): Decision => ({ allowed: false, reason });

/**
 * 全系统唯一的授权规则，默认拒绝。纯函数，不访问数据库，方便穷举测试。
 * 调用方已确认该用户是工作区成员，并只传入该用户自己开出的授权。
 */
export function decide(
  actor: Actor,
  action: Action,
  purpose: Purpose,
  resource: Protected,
  grants: Grant[],
  now = new Date(),
): Decision {
  if (resource.expiresAt && resource.expiresAt <= now) return deny('expired');

  // 交易所与其他应用双向隔离，任何授权都不能绕过
  if ((actor.app === 'exchange') !== (resource.originApp === 'exchange')) return deny('exchange_isolated');

  // 私密数据只属于本人；同工作区的其他成员也看不到
  if (resource.level === 'L2' && resource.ownerId !== actor.userId) return deny('private_to_owner');

  // 本人在数据所属的应用里直接操作，不需要授权
  if (actor.kind === 'human' && actor.app === resource.originApp) return { allowed: true, reason: 'same_app' };

  // 其余情况（跨应用，或由 AI 处理）都必须有一条完全覆盖的授权
  const grant = grants.find(
    (g) =>
      g.userId === actor.userId &&
      g.workspaceId === resource.workspaceId &&
      g.projectId === resource.projectId &&
      g.toApp === actor.app &&
      g.fromApp === resource.originApp &&
      g.purposes.includes(purpose) &&
      g.actions.includes(action) &&
      levelAtMost(resource.level, g.maxLevel) &&
      !g.revokedAt &&
      (!g.expiresAt || g.expiresAt > now),
  );
  return grant ? { allowed: true, reason: 'grant', grantId: grant.id } : deny('no_grant');
}
