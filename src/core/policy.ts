import { levelAtMost, type Action, type Actor, type Grant, type Protected, type Purpose } from './types.ts';

export type Decision = { allowed: boolean; reason: string; grantId?: string };

const deny = (reason: string): Decision => ({ allowed: false, reason });

/**
 * The only authorization rule in the system. Denies by default. Pure, so it can be tested exhaustively.
 * The caller has checked workspace membership and passes only grants made by this user.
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

  // The exchange is isolated from other apps in both directions; no grant can bypass this
  if ((actor.app === 'exchange') !== (resource.originApp === 'exchange')) return deny('exchange_isolated');

  // Private data belongs to its owner; other workspace members cannot see it
  if (resource.level === 'L2' && resource.ownerId !== actor.userId) return deny('private_to_owner');

  // People working in the app the data came from need no grant
  if (actor.kind === 'human' && actor.app === resource.originApp) return { allowed: true, reason: 'same_app' };

  // Everything else (another app, or any AI processing) needs one grant that covers it completely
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
