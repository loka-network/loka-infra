import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/core/config.ts';
import { decide } from '../src/core/policy.ts';
import { APPS, LEVELS, type Actor, type Grant, type Protected } from '../src/core/types.ts';

const res: Protected = { id: 'r', workspaceId: 'w', projectId: 'p', ownerId: 'u', originApp: 'lokachat', level: 'L2', expiresAt: null };
const agent: Actor = { userId: 'u', app: 'lokaword', kind: 'agent' };
const full: Grant = {
  id: 'g', workspaceId: 'w', projectId: 'p', userId: 'u', fromApp: 'lokachat', toApp: 'lokaword',
  purposes: ['ai.draft'], actions: ['read'], maxLevel: 'L2', expiresAt: null, revokedAt: null,
};

describe('access policy', () => {
  it('allows access when a grant covers everything', () => {
    expect(decide(agent, 'read', 'ai.draft', res, [full])).toMatchObject({ allowed: true, grantId: 'g' });
  });

  it.each<[string, Partial<Grant>]>([
    ["another user's grant", { userId: 'x' }],
    ['another workspace', { workspaceId: 'x' }],
    ['another project', { projectId: 'x' }],
    ['another source app', { fromApp: 'lokaword' }],
    ['another target app', { toApp: 'lokachat' }],
    ['another purpose', { purposes: ['view'] }],
    ['another action', { actions: ['write'] }],
    ['level too low', { maxLevel: 'L1' }],
    ['expired', { expiresAt: new Date(0) }],
    ['revoked', { revokedAt: new Date(0) }],
  ])('denies access if any part of the grant does not match: %s', (_, change) => {
    expect(decide(agent, 'read', 'ai.draft', res, [{ ...full, ...change }]).allowed).toBe(false);
  });

  it('AI needs a grant even inside the same app', () => {
    expect(decide({ ...agent, app: 'lokachat' }, 'read', 'ai.draft', res, []).reason).toBe('no_grant');
  });
  it('private data is hidden from colleagues', () => {
    expect(decide({ userId: 'x', app: 'lokachat', kind: 'human' }, 'read', 'view', res, []).reason).toBe('private_to_owner');
  });
  it('not even the owner can read expired data', () => {
    expect(decide({ userId: 'u', app: 'lokachat', kind: 'human' }, 'read', 'view', { ...res, expiresAt: new Date(0) }, []).reason).toBe('expired');
  });

  it('the exchange is isolated both ways for every combination, whatever the grant says', () => {
    for (const from of APPS) for (const to of APPS) for (const level of LEVELS) for (const kind of ['human', 'agent'] as const) {
      if ((from === 'exchange') === (to === 'exchange')) continue;
      const g: Grant = { ...full, fromApp: from, toApp: to, purposes: ['view', 'ai.draft'], actions: ['read', 'write'] };
      for (const action of ['read', 'write'] as const)
        expect(decide({ userId: 'u', app: to, kind }, action, 'view', { ...res, originApp: from, level }, [g]).reason).toBe('exchange_isolated');
    }
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgres://x', AUTH_JWT_SECRET: 'x'.repeat(32) };
  it('production refuses the stub model', () => expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow('stub'));
  it('refuses Mem0 without model settings', () => expect(() => loadConfig({ ...base, MEMORY_INDEX: 'mem0' })).toThrow('EMBEDDING_MODEL'));
  it('refuses a short secret', () => expect(() => loadConfig({ ...base, AUTH_JWT_SECRET: 'short' })).toThrow('32'));
});
