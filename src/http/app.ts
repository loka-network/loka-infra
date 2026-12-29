import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { sign, verify } from 'hono/jwt';
import { z } from 'zod';
import { AppError } from '../core/errors.ts';
import { ENTITY_TYPES, RELATION_TYPES } from '../core/ontology.ts';
import { ACTIONS, APPS, LEVELS, PURPOSES, type Actor, type App } from '../core/types.ts';
import type { PatchResult } from '../modules/entities.ts';
import type { Services } from '../services.ts';

const Claims = z.object({ sub: z.string().min(1).max(200), app: z.enum(APPS), exp: z.number() });

/** 正式环境由你们的账号服务签发；这里供本地开发和测试使用。 */
export const issueToken = (secret: string, userId: string, app: App, ttlSeconds = 3600) =>
  sign({ sub: userId, app, exp: Math.floor(Date.now() / 1000) + ttlSeconds }, secret, 'HS256');

const id = z.uuid();
const ids = z.array(id).max(100).default([]);
const future = z.iso.datetime({ offset: true }).transform((s) => new Date(s)).refine((d) => d > new Date(), '必须是将来的时间').optional();
const Body = {
  workspace: z.strictObject({ name: z.string().trim().min(1).max(200) }),
  member: z.strictObject({ userId: z.string().min(1).max(200) }),
  entity: z.strictObject({
    type: z.enum(ENTITY_TYPES),
    projectId: id.optional(),
    level: z.enum(LEVELS).default('L1'),
    data: z.record(z.string(), z.unknown()),
    sourceIds: ids,
  }),
  patch: z.strictObject({
    baseVersion: z.number().int().positive(),
    patch: z.record(z.string(), z.unknown()).refine((p) => Object.keys(p).length > 0, '至少修改一个字段'),
  }),
  relation: z.strictObject({ fromId: id, type: z.enum(RELATION_TYPES), toId: id }),
  resolve: z.strictObject({ choice: z.enum(['apply', 'discard']) }),
  source: z.strictObject({
    projectId: id,
    externalId: z.string().min(1).max(500),
    content: z.string().trim().min(1).max(100_000),
    level: z.enum(LEVELS).default('L2'),
    expiresAt: future,
  }),
  grant: z.strictObject({
    projectId: id,
    toApp: z.enum(APPS),
    purposes: z.array(z.enum(PURPOSES)).min(1),
    actions: z.array(z.enum(ACTIONS)).min(1).default(['read']),
    maxLevel: z.enum(LEVELS),
    expiresAt: future,
  }),
  memory: z.strictObject({
    projectId: id,
    content: z.string().trim().min(1).max(5000),
    level: z.enum(LEVELS).default('L2'),
    sourceIds: ids,
    supersedes: id.optional(),
    expiresAt: future,
  }),
  search: z.strictObject({ projectId: id, query: z.string().trim().min(1).max(1000), limit: z.number().int().min(1).max(50).default(10) }),
  run: z.strictObject({
    documentId: id,
    sourceIds: z.array(id).min(1).max(100),
    instruction: z.string().trim().min(1).max(5000),
    idempotencyKey: z.string().min(1).max(200),
  }),
  decide: z.strictObject({ choice: z.enum(['accept', 'reject']) }),
};

export function createApp(s: Services, jwtSecret: string) {
  const app = new Hono<{ Variables: { actor: Actor } }>();

  app.onError((e, c) => {
    if (e instanceof AppError) return c.json({ error: { code: e.code, message: e.message, details: e.details } }, e.status);
    if (e instanceof z.ZodError)
      // 只返回字段路径和原因，不回显用户提交的内容
      return c.json({ error: { code: 'invalid_request', message: '请求内容不符合要求', details: e.issues.map((i) => ({ path: i.path, message: i.message })) } }, 400);
    console.error('请求处理失败', c.req.method, c.req.path, (e as { code?: string }).code ?? '', e.name);
    return c.json({ error: { code: 'internal', message: '服务内部错误' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'not_found', message: '接口不存在' } }, 404));

  app.get('/healthz', async (c) => {
    await s.db.query('select 1');
    return c.json({ ok: true });
  });

  app.use('/v1/*', bodyLimit({ maxSize: 2 * 1024 * 1024 }), async (c, next) => {
    const token = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const claims = Claims.safeParse(token && (await verify(token, jwtSecret, 'HS256').catch(() => null)));
    if (!claims.success) throw new AppError(401, 'unauthorized', '登录凭证无效或已过期');
    // 外部凭证只能代表用户本人；agent 身份只在 worker 内部产生
    c.set('actor', { userId: claims.data.sub, app: claims.data.app, kind: 'human' });
    await next();
  });

  const body = async <T extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: T): Promise<z.output<T>> =>
    schema.parse(
      await c.req.json().catch(() => {
        throw new AppError(400, 'invalid_json', '请求体不是有效的 JSON');
      }),
    );
  const param = (v: string | undefined) => id.parse(v);
  const patched = (r: PatchResult) => {
    if (r.ok) return r.entity;
    throw new AppError(409, 'conflict', '同一字段已被修改，内容已保存为待处理冲突', { conflictId: r.conflictId, fields: r.fields, current: r.entity });
  };

  app.post('/v1/workspaces', async (c) => c.json(await s.entities.createWorkspace(c.var.actor, (await body(c, Body.workspace)).name), 201));

  const w = new Hono<{ Variables: { actor: Actor } }>();
  const ws = (c: { req: { param(k: string): string | undefined } }) => param(c.req.param('ws'));
  const project = (a: Actor, workspaceId: string, pid: string) => s.access.requireMember(a, workspaceId).then(() => s.entities.loadProject(workspaceId, pid));

  w.post('/members', async (c) => {
    await s.entities.addMember(c.var.actor, ws(c), (await body(c, Body.member)).userId);
    return c.body(null, 204);
  });

  w.post('/entities', async (c) => c.json(await s.entities.create(c.var.actor, ws(c), await body(c, Body.entity)), 201));
  w.get('/entities', async (c) => {
    const q = z.object({ type: z.enum(ENTITY_TYPES).optional(), projectId: id.optional() }).parse(c.req.query());
    return c.json({ items: await s.entities.list(c.var.actor, ws(c), q) });
  });
  w.get('/entities/:id', async (c) => c.json(await s.entities.get(c.var.actor, ws(c), param(c.req.param('id')))));
  w.patch('/entities/:id', async (c) => {
    const b = await body(c, Body.patch);
    return c.json(patched(await s.entities.patch(c.var.actor, ws(c), param(c.req.param('id')), b.baseVersion, b.patch)));
  });
  w.get('/entities/:id/conflicts', async (c) => c.json({ items: await s.entities.listConflicts(c.var.actor, ws(c), param(c.req.param('id'))) }));
  w.post('/conflicts/:id/resolve', async (c) =>
    c.json(await s.entities.resolveConflict(c.var.actor, ws(c), param(c.req.param('id')), (await body(c, Body.resolve)).choice)));
  w.get('/entities/:id/relations', async (c) => c.json({ items: await s.entities.relationsOf(c.var.actor, ws(c), param(c.req.param('id'))) }));
  w.post('/relations', async (c) => {
    const b = await body(c, Body.relation);
    await s.entities.relate(c.var.actor, ws(c), b.fromId, b.type, b.toId);
    return c.body(null, 204);
  });

  w.post('/sources', async (c) => {
    const b = await body(c, Body.source);
    return c.json(await s.sources.add(c.var.actor, await project(c.var.actor, ws(c), b.projectId), b), 201);
  });
  w.delete('/sources/:id', async (c) => {
    await s.access.requireMember(c.var.actor, ws(c));
    await s.sources.remove(c.var.actor, ws(c), param(c.req.param('id')));
    return c.body(null, 204);
  });

  w.post('/grants', async (c) => {
    const b = await body(c, Body.grant);
    return c.json(await s.access.createGrant(c.var.actor, await project(c.var.actor, ws(c), b.projectId), b), 201);
  });
  w.get('/grants', async (c) => c.json({ items: await s.access.listGrants(c.var.actor, ws(c)) }));
  w.delete('/grants/:id', async (c) => {
    await s.access.revokeGrant(c.var.actor, ws(c), param(c.req.param('id')));
    return c.body(null, 204);
  });

  w.post('/memories', async (c) => {
    const b = await body(c, Body.memory);
    return c.json(await s.memories.remember(c.var.actor, await project(c.var.actor, ws(c), b.projectId), b), 201);
  });
  w.get('/memories', async (c) => c.json({ items: await s.memories.list(c.var.actor, await project(c.var.actor, ws(c), param(c.req.query('projectId')))) }));
  w.post('/memories/search', async (c) => {
    const b = await body(c, Body.search);
    return c.json({ items: await s.memories.search(c.var.actor, await project(c.var.actor, ws(c), b.projectId), b.query, b.limit, 'view') });
  });
  w.delete('/memories/:id', async (c) => {
    await s.memories.forget(c.var.actor, ws(c), param(c.req.param('id')));
    return c.body(null, 204);
  });

  w.post('/runs', async (c) => c.json(await s.runs.start(c.var.actor, ws(c), await body(c, Body.run)), 202));
  w.get('/runs/:id', async (c) => c.json(await s.runs.get(c.var.actor, ws(c), param(c.req.param('id')))));
  w.post('/suggestions/:id/decide', async (c) => {
    const r = await s.runs.decideSuggestion(c.var.actor, ws(c), param(c.req.param('id')), (await body(c, Body.decide)).choice);
    return r ? c.json(patched(r)) : c.body(null, 204);
  });

  app.route('/v1/workspaces/:ws', w); // Hono 在挂载时复制路由，所以必须放在最后
  return app;
}
