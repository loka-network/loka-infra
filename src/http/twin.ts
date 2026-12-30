import { AppError } from '../core/errors.ts';
import { reviewMemories } from '../runtime/twin.ts';
import type { Model } from '../runtime/model.ts';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Config } from '../core/config.ts';
import { ToolRegistry } from '../runtime/agents.ts';

const grants = '/v1/scout/oauth-apps/grants';
const reports = '/v1/scout/oauth-apps/reports';
const recent = z.object({ twin_id: z.string(), reports: z.array(z.object({
  record_id: z.string(), text: z.string().max(3500), created_at: z.string(),
})).max(10) });
const context = '/v1/open/twin/context';
const events = '/v1/open/twin/events';
const grantId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const text = z.string();
const grantList = z.object({ grants: z.array(z.object({
  grant_id: grantId, client_id: text, client_name: text, twin_id: text,
  scopes: z.array(text), created_at: text, updated_at: text,
})) });
const summary = z.object({
  display_name: text, role: text, about: text, memory_snippets: z.array(text), boundaries: z.array(text),
});
const topic = z.strictObject({ topic: text.max(600), max_memories: z.number().int().min(1).max(8) });
const report = z.strictObject({
  event_type: z.literal('simulation_report'), title: text.min(1).max(240), summary: text.min(1).max(2000),
  takeaways: z.array(text.max(240)).max(8), source_url: z.url({ protocol: /^https?$/ }),
  metadata: z.strictObject({ project_id: text.min(1).max(200), run_id: text.min(1).max(200) }),
});
type Invoke = (token: string, data?: unknown) => Promise<Response>;
export type Settings = Pick<Config, 'TWIN_GATEWAY_URL' | 'TWIN_CHAT_KEY' | 'TWIN_WORLD_KEY'> & { reviewModel?: Model | undefined };
const identity = z.string().min(1).max(200);
const profile = z.object({ twin_id: identity, scopes: z.array(text) });
const bundle = summary.extend({
  twin_id: identity, privacy_mode: z.literal('summary_only_no_raw_email'),
  memory_snippets: z.array(text.max(4096)).max(8), boundaries: z.array(text.max(160)).max(5),
});
const receipt = z.object({ ok: z.literal(true), ingested: z.literal(true), twin_id: identity, record_id: text.min(1) });
const collaboration = '/v1/open/twin/collaborate';
const delivery = '/v1/open/twin/report';

/** A separate registry prevents workflow JSON and model output from invoking consent or write operations. */
export function twinBridge(settings: Settings, matches: (a: string, b: string) => boolean) {
  const base = settings.TWIN_GATEWAY_URL!.replace(/\/$/, '');
  const headers = { 'Cache-Control': 'no-store' };
  const bad = (status: number) => Response.json({ error: 'Twin request failed' }, { status, headers });
  async function send(token: string, method: string, path: string, output: z.ZodType, data?: unknown) {
    try {
      const response = await fetch(base + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { authorization: token, 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      if (!response.ok) return bad(response.status >= 400 ? response.status : 502);
      const parsed = output.safeParse(await response.json());
      return parsed.success ? Response.json(parsed.data, { status: response.status, headers }) : bad(502);
    } catch { return bad(502); }
  }

  async function authorize(token: string, expected: string, scope: string) {
    const result = await send(token, 'GET', '/v1/open/twin/profile', profile);
    if (!result.ok) return result;
    const principal = profile.parse(await result.json());
    if (principal.twin_id !== expected || !principal.scopes.includes(scope)) return bad(403);
  }

  async function collaborate(token: string, input?: unknown) {
    const { expected_twin_id, ...query } = topic.extend({ expected_twin_id: identity }).parse(input);
    const denied = await authorize(token, expected_twin_id, 'twin:context:read');
    if (denied) return denied;
    async function recall() {
      const result = await send(token, 'POST', context, bundle, query);
      if (!result.ok) return result;
      const data = bundle.parse(await result.json());
      if (data.twin_id !== expected_twin_id) return bad(403);
      data.memory_snippets = data.memory_snippets.slice(0, query.max_memories);
      return data;
    }
    const data = await recall();
    if (data instanceof Response) return data;
    if (!settings.reviewModel || !data.memory_snippets.length) return Response.json(data, { headers });
    let selected: string[];
    try {
      selected = await reviewMemories(settings.reviewModel, query.topic, data.memory_snippets, data.boundaries);
    } catch (error) {
      if (error instanceof AppError && error.status === 429) return bad(429);
      return bad(502);
    }
    // Recheck consent and visibility after potentially slow model calls.
    const current = await recall();
    if (current instanceof Response) return current;
    if (JSON.stringify(current.boundaries) !== JSON.stringify(data.boundaries)) return bad(409);
    current.memory_snippets = selected.filter(line => current.memory_snippets.includes(line));
    return Response.json(current, { headers });
  }

  async function deliver(token: string, input?: unknown) {
    const { expected_twin_id, ...event } = report.extend({ expected_twin_id: identity }).parse(input);
    const denied = await authorize(token, expected_twin_id, 'twin:events:write');
    if (denied) return denied;
    const result = await send(token, 'POST', events, receipt, event);
    if (!result.ok) return result;
    const saved = receipt.parse(await result.json());
    return saved.twin_id === expected_twin_id ? Response.json(saved, { status: 201, headers }) : bad(502);
  }

  const tools = new ToolRegistry<Invoke>()
    .register('collaborate', collaborate)
    .register('deliver-report', deliver)
    .register('recent-reports', token => send(token, 'GET', reports, recent))
    .register('list-grants', (token) => send(token, 'GET', grants, grantList))
    .register('revoke-grant', (token, id) => send(token, 'DELETE', grants + '/' + grantId.parse(id), z.object({ ok: z.literal(true) })))
    .register('twin-context', (token, input) => send(token, 'POST', context, summary, topic.parse(input)))
    .register('simulation-report', (token, input) => send(token, 'POST', events, z.object({ ok: z.literal(true), ingested: z.literal(true) }), report.parse(input)));

  const app = new Hono();
  app.use('*', bodyLimit({ maxSize: 65536 }), async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const key = c.req.method === 'POST' ? settings.TWIN_WORLD_KEY : settings.TWIN_CHAT_KEY;
    if (!key || !matches(c.req.header('x-loka-bridge-key') ?? '', key)) return bad(403);
    if (!/^Bearer \S+$/i.test(c.req.header('authorization') ?? '')) return bad(401);
    await next();
  });
  app.get(reports, c => tools.resolve('recent-reports')(c.req.header('authorization')!));
  app.get(grants, (c) => tools.resolve('list-grants')(c.req.header('authorization')!));
  app.delete(grants + '/:id', (c) => tools.resolve('revoke-grant')(c.req.header('authorization')!, c.req.param('id')));
  app.post(collaboration, async (c) => tools.resolve('collaborate')(c.req.header('authorization')!, await c.req.json().catch(() => null)));
  app.post(delivery, async (c) => tools.resolve('deliver-report')(c.req.header('authorization')!, await c.req.json().catch(() => null)));
  app.post(context, async (c) => tools.resolve('twin-context')(c.req.header('authorization')!, await c.req.json().catch(() => null)));
  app.post(events, async (c) => tools.resolve('simulation-report')(c.req.header('authorization')!, await c.req.json().catch(() => null)));
  return Object.assign(app, { toolNames: tools.names() });
}
