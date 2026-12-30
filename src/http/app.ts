import { controlPlane } from './control.ts';
import { SpanStatusCode } from '@opentelemetry/api';
import { routePath } from 'hono/route';
import { observed, trace } from '../runtime/trace.ts';
import { metrics } from './metrics.ts';
import { twinBridge } from './twin.ts';
import { identifier } from '../runtime/agents.ts';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { sign, verify } from 'hono/jwt';
import { z } from 'zod';
import { AppError } from '../core/errors.ts';
import { ENTITY_TYPES, ONTOLOGY_VERSION, RELATION_TYPES } from '../core/ontology.ts';
import { ACTIONS, APPS, LEVELS, PURPOSES, type Actor, type App } from '../core/types.ts';
import type { PatchResult } from '../modules/entities.ts';
import type { Services } from '../services.ts';

const Claims = z.object({ sub: z.string().min(1).max(200), app: z.enum(APPS), exp: z.number() });

/** In production your account service issues tokens. This is for development and tests. */
export const issueToken = (secret: string, userId: string, app: App, ttlSeconds = 3600) =>
  sign({ sub: userId, app, exp: Math.floor(Date.now() / 1000) + ttlSeconds }, secret, 'HS256');

const id = z.uuid();
const ids = z.array(id).max(100).default([]);
const future = z.iso.datetime({ offset: true }).transform((s) => new Date(s)).refine((d) => d > new Date(), 'Must be in the future').optional();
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
    patch: z.record(z.string(), z.unknown()).refine((p) => Object.keys(p).length > 0, 'Change at least one field'),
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
  candidate: z.strictObject({ choice: z.enum(['accept', 'reject']), content: z.string().trim().min(1).max(5000).optional() }),
  device: z.strictObject({ pubkey: z.string().regex(/^[0-9a-f]{64}$/, 'Must be 64 lowercase hex characters'), label: z.string().trim().min(1).max(100) }),
  erase: z.strictObject({ confirm: z.literal('ERASE') }),
  run: z.strictObject({
    workflowId: identifier.optional(),
    documentId: id,
    sourceIds: z.array(id).min(1).max(100),
    instruction: z.string().trim().min(1).max(5000),
    idempotencyKey: z.string().min(1).max(200),
  }),
  decide: z.strictObject({ choice: z.enum(['accept', 'reject']) }),
};

const Paging = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100), cursor: z.string().max(300).optional() });
const sameSecret = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export function createApp(s: Services, jwtSecret: string, opsToken?: string) {
  const app = new Hono<{ Variables: { actor: Actor } }>();

  const monitor = metrics(s);
  app.use('*', async (c, next) => {
    const id = randomUUID();
    const start = performance.now();
    await trace(id, () => observed('http.request', { 'loka.trace_id': id }, async span => {
      await next();
      span.setAttributes({ 'http.route': routePath(c, -1), 'http.response.status_code': c.res.status });
      if (c.res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    }));
    c.header('X-Trace-Id', id);
    const route = routePath(c, -1) || 'unmatched';
    monitor.duration.observe({ route, status: Math.floor(c.res.status / 100) + 'xx' }, (performance.now() - start) / 1000);
  });

  app.onError((e, c) => {
    if (e instanceof AppError) return c.json({ error: { code: e.code, message: e.message, details: e.details } }, e.status);
    if (e instanceof z.ZodError)
      // Return only field paths and reasons, never the submitted content
      return c.json({ error: { code: 'invalid_request', message: 'The request is invalid', details: e.issues.map((i) => ({ path: i.path, message: i.message })) } }, 400);
    console.error('Request failed', c.req.method, c.req.path, (e as { code?: string }).code ?? '', e.name);
    return c.json({ error: { code: 'internal', message: 'Internal server error' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such endpoint' } }, 404));

  if (s.control) {
    app.get('/control/', c => c.redirect('/control', 302));
    app.route('/control', controlPlane(s, opsToken, sameSecret));
  }
  if (s.twin?.TWIN_GATEWAY_URL) app.route('/bridge', twinBridge(s.twin, sameSecret));

  app.get('/healthz', async (c) => {
    await s.db.query('select 1');
    return c.json({ ok: true, ontologyVersion: ONTOLOGY_VERSION });
  });

  app.use('/internal/*', async (c, next) => {
    if (!opsToken || !sameSecret(c.req.header('authorization') ?? '', `Bearer ${opsToken}`)) return c.notFound();
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/internal/stats', async c => c.json(await s.maintenance.stats()));
  app.get('/internal/metrics', () => monitor.scrape());
  app.get('/internal/costs', async c => {
    const days = z.coerce.number().int().min(1).max(90).parse(c.req.query('days') ?? '1');
    return c.json(await s.costs.report(days));
  });

  app.use('/v1/*', bodyLimit({ maxSize: 2 * 1024 * 1024 }), async (c, next) => {
    const token = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const claims = Claims.safeParse(token && (await verify(token, jwtSecret, 'HS256').catch(() => null)));
    if (!claims.success) throw new AppError(401, 'unauthorized', 'The access token is invalid or expired');
    // External tokens only ever represent the user; agent identities exist only inside the worker
    c.set('actor', { userId: claims.data.sub, app: claims.data.app, kind: 'human' });
    await next();
  });

  const body = async <T extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: T): Promise<z.output<T>> =>
    schema.parse(
      await c.req.json().catch(() => {
        throw new AppError(400, 'invalid_json', 'The request body is not valid JSON');
      }),
    );
  const param = (v: string | undefined) => id.parse(v);
  const patched = (r: PatchResult) => {
    if (r.ok) return r.entity;
    throw new AppError(409, 'conflict', 'Someone else changed the same field. Your change was saved as a conflict to resolve.', { conflictId: r.conflictId, fields: r.fields, current: r.entity });
  };

  app.post('/v1/workspaces', async (c) => c.json(await s.entities.createWorkspace(c.var.actor, (await body(c, Body.workspace)).name), 201));

  app.get('/v1/me/export', async (c) => c.json(await s.account.export(c.var.actor)));
  app.post('/v1/me/erase', async (c) => {
    await body(c, Body.erase);
    return c.json({ deleted: await s.account.erase(c.var.actor) });
  });

  app.get('/v1/me/devices', async (c) => c.json({ items: await s.devices.list(c.var.actor) }));
  app.post('/v1/me/devices', async (c) => c.json(await s.devices.register(c.var.actor, await body(c, Body.device)), 201));
  app.delete('/v1/me/devices/:pubkey', async (c) => {
    await s.devices.remove(c.var.actor, c.req.param('pubkey'));
    return c.body(null, 204);
  });

  const w = new Hono<{ Variables: { actor: Actor } }>();
  const ws = (c: { req: { param(k: string): string | undefined } }) => param(c.req.param('ws'));
  const project = (a: Actor, workspaceId: string, pid: string) => s.access.requireMember(a, workspaceId).then(() => s.entities.loadProject(workspaceId, pid));

  w.post('/members', async (c) => {
    await s.entities.addMember(c.var.actor, ws(c), (await body(c, Body.member)).userId);
    return c.body(null, 204);
  });

  w.post('/entities', async (c) => c.json(await s.entities.create(c.var.actor, ws(c), await body(c, Body.entity)), 201));
  w.get('/entities', async (c) => {
    const q = Paging.extend({ type: z.enum(ENTITY_TYPES).optional(), projectId: id.optional() }).parse(c.req.query());
    return c.json(await s.entities.list(c.var.actor, ws(c), q));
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
  w.get('/memories', async (c) => c.json(await s.memories.list(c.var.actor, await project(c.var.actor, ws(c), param(c.req.query('projectId'))), Paging.parse(c.req.query()))));
  w.post('/memories/search', async (c) => {
    const b = await body(c, Body.search);
    return c.json({ items: await s.memories.search(c.var.actor, await project(c.var.actor, ws(c), b.projectId), b.query, b.limit, 'view') });
  });
  w.get('/memories/:id', async (c) => c.json(await s.memories.get(c.var.actor, ws(c), param(c.req.param('id')))));
  w.delete('/memories/:id', async (c) => {
    await s.memories.forget(c.var.actor, ws(c), param(c.req.param('id')));
    return c.body(null, 204);
  });

  w.post('/sources/:id/extract-memories', async (c) => c.json(await s.candidates.request(c.var.actor, ws(c), param(c.req.param('id'))), 202));
  w.get('/memory-candidates', async (c) =>
    c.json({ items: await s.candidates.list(c.var.actor, await project(c.var.actor, ws(c), param(c.req.query('projectId')))) }));
  w.post('/memory-candidates/:id/decide', async (c) => {
    const m = await s.candidates.decide(c.var.actor, ws(c), param(c.req.param('id')), await body(c, Body.candidate));
    return m ? c.json(m, 201) : c.body(null, 204);
  });

  w.get('/workflows', async (c) => {
    await s.access.requireMember(c.var.actor, ws(c));
    return c.json({ items: s.runs.workflows.list().map(({ id, version, output, steps }) => ({ id, version, output, steps })) });
  });
  w.post('/runs', async (c) => c.json(await s.runs.start(c.var.actor, ws(c), await body(c, Body.run)), 202));
  w.get('/runs/:id', async (c) => c.json(await s.runs.get(c.var.actor, ws(c), param(c.req.param('id')))));
  w.post('/suggestions/:id/decide', async (c) => {
    const r = await s.runs.decideSuggestion(c.var.actor, ws(c), param(c.req.param('id')), (await body(c, Body.decide)).choice);
    return r ? c.json(patched(r)) : c.body(null, 204);
  });

  app.route('/v1/workspaces/:ws', w); // Hono copies routes when mounting, so this must come last
  return app;
}
