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

describe('授权规则', () => {
  it('授权完全覆盖时放行', () => {
    expect(decide(agent, 'read', 'ai.draft', res, [full])).toMatchObject({ allowed: true, grantId: 'g' });
  });

  it.each<[string, Partial<Grant>]>([
    ['别人的授权', { userId: 'x' }],
    ['别的工作区', { workspaceId: 'x' }],
    ['别的项目', { projectId: 'x' }],
    ['别的来源应用', { fromApp: 'lokaword' }],
    ['别的目标应用', { toApp: 'lokachat' }],
    ['别的用途', { purposes: ['view'] }],
    ['别的操作', { actions: ['write'] }],
    ['级别不够', { maxLevel: 'L1' }],
    ['已过期', { expiresAt: new Date(0) }],
    ['已撤销', { revokedAt: new Date(0) }],
  ])('授权有一项不符就拒绝：%s', (_, change) => {
    expect(decide(agent, 'read', 'ai.draft', res, [{ ...full, ...change }]).allowed).toBe(false);
  });

  it('AI 即使在同一应用内也需要授权', () => {
    expect(decide({ ...agent, app: 'lokachat' }, 'read', 'ai.draft', res, []).reason).toBe('no_grant');
  });
  it('私密数据对同事不可见', () => {
    expect(decide({ userId: 'x', app: 'lokachat', kind: 'human' }, 'read', 'view', res, []).reason).toBe('private_to_owner');
  });
  it('数据过期后本人也不能读', () => {
    expect(decide({ userId: 'u', app: 'lokachat', kind: 'human' }, 'read', 'view', { ...res, expiresAt: new Date(0) }, []).reason).toBe('expired');
  });

  it('交易所双向隔离，穷举所有组合，授权也不能绕过', () => {
    for (const from of APPS) for (const to of APPS) for (const level of LEVELS) for (const kind of ['human', 'agent'] as const) {
      if ((from === 'exchange') === (to === 'exchange')) continue;
      const g: Grant = { ...full, fromApp: from, toApp: to, purposes: ['view', 'ai.draft'], actions: ['read', 'write'] };
      for (const action of ['read', 'write'] as const)
        expect(decide({ userId: 'u', app: to, kind }, action, 'view', { ...res, originApp: from, level }, [g]).reason).toBe('exchange_isolated');
    }
  });
});

describe('配置', () => {
  const base = { DATABASE_URL: 'postgres://x', AUTH_JWT_SECRET: 'x'.repeat(32) };
  it('生产环境拒绝 stub 模型', () => expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow('stub'));
  it('Mem0 缺少模型配置时拒绝启动', () => expect(() => loadConfig({ ...base, MEMORY_INDEX: 'mem0' })).toThrow('EMBEDDING_MODEL'));
  it('密钥过短时拒绝启动', () => expect(() => loadConfig({ ...base, AUTH_JWT_SECRET: 'short' })).toThrow('32'));
});
