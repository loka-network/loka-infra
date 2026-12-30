import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../../scripts/evaluate.ts';
import ontology from '../core/ontology.generated.json' with { type: 'json' };
import { APPS } from '../core/types.ts';
import { policy, edit, updatePolicy } from '../modules/control.ts';
import { LIVE_MEMORY } from '../modules/memory-index.ts';
import { Workflows } from '../runtime/workflows.ts';
import { stubModel } from '../runtime/model.ts';
import type { Services } from '../services.ts';
import { twinBridge } from './twin.ts';

const shell = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Loka · Control Plane</title><link rel="stylesheet" href="/control/ui.css">
<script defer src="/control/ui.js"></script></head><body><div id="root"></div></body></html>`;

async function bundle() {
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../control/ui.tsx', import.meta.url))],
    jsx: 'automatic',
    jsxImportSource: 'preact',
    bundle: true,
    write: false,
    minify: true,
    target: 'es2022',
  });
  return result.outputFiles[0]!.text;
}

export async function snapshot(s: Services, admin: boolean) {
  const db = s.db;
  const workflows = s.runs.workflows;
  const [settings, stats, costs, runs, counts, access, history, volume, evaluation] = await Promise.all([
    policy(db),
    s.maintenance.stats(),
    s.costs.report(30),
    db.query(`select id, workflow_id, workflow_version, app, status, created_at, finished_at,
      (select coalesce(json_agg(json_build_object('step',step,'finished',finished_at) order by finished_at),'[]')
       from run_steps where run_id=r.id) steps from runs r order by created_at desc limit 50`),
    db.query(`select
      (select count(*)::int from workspaces) workspaces,
      (select count(*)::int from relations) relations,
      (select count(*)::int from memory_candidates where status='pending') candidates,
      (select count(*)::int from memories m where ${LIVE_MEMORY}) memories,
      (select count(*)::int from grants where revoked_at is null and (expires_at is null or expires_at>now())) grants,
      (select json_object_agg(type,n) from (select type,count(*) n from entities group by type) t) entities`),
    db.query(`select app, count(*)::int checks, count(*) filter (where not allowed)::int denied
      from access_log where created_at > now()-interval '24 hours' group by app`),
    db.query('select id,created_at,action,detail from control_history order by id desc limit 50'),
    db.query(`select (created_at at time zone 'utc')::date::text as day, count(*)::int started,
      count(*) filter (where status='failed')::int failed from runs
      where created_at >= ((now() at time zone 'utc')::date-29) at time zone 'utc' group by 1 order by 1`),
    db.query("select created_at,detail from control_history where action='evaluation' order by id desc limit 1"),
  ]);
  return {
    admin,
    settings,
    deployment: s.control!.deployment,
    apps: APPS,
    stats,
    costs,
    ontology,
    workflows: workflows.list(),
    agents: workflows.runtime.list(),
    tools: workflows.runtime.toolNames(),
    runs: runs.rows,
    counts: counts.rows[0],
    access: access.rows,
    history: history.rows,
    volume: volume.rows,
    evaluation: evaluation.rows[0] ?? null,
    now: new Date().toISOString(),
  };
}

export function controlPlane(s: Services, ops: string | undefined, matches: (a: string, b: string) => boolean) {
  const api = new Hono<{ Variables: { admin: boolean } }>();
  const control = s.control!;
  const bridge = s.twin?.TWIN_GATEWAY_URL ? twinBridge(s.twin, matches) : undefined;
  let js: Promise<string> | undefined;
  api.use('*', async (c, next) => {
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    await next();
  });
  api.get('/', (c) => c.html(shell));
  api.get('/ui.js', async (c) => c.body(await (js ??= bundle()), 200, { 'Content-Type': 'text/javascript' }));
  api.get('/ui.css', async (c) =>
    c.body(await readFile(new URL('../control/ui.css', import.meta.url), 'utf8'), 200, {
      'Content-Type': 'text/css',
    }),
  );
  api.use('/api/*', bodyLimit({ maxSize: 65536 }), async (c, next) => {
    const value = c.req.header('authorization') ?? '';
    const admin = !!control.admin && matches(value, 'Bearer ' + control.admin);
    if (!admin && (!ops || !matches(value, 'Bearer ' + ops))) return c.notFound();
    if (!admin && c.req.method !== 'GET') return c.json({ error: 'Administrator access required' }, 403);
    c.set('admin', admin);
    await next();
  });
  api.get('/api/state', async (c) =>
    c.json({ ...(await snapshot(s, c.var.admin)), twinTools: bridge?.toolNames ?? [] }),
  );
  api.post('/api/policy', async (c) =>
    c.json(
      await updatePolicy(
        s.db,
        control.deployment,
        s.runs.workflows,
        edit.parse(await c.req.json().catch(() => null)),
      ),
    ),
  );
  api.post('/api/evaluate', async (c) => {
    const report = await evaluate();
    await s.db.query("insert into control_history(action,detail) values ('evaluation',$1)", [report]);
    return c.json(report);
  });
  api.post('/api/validate', async (c) => {
    try {
      const plans = new Workflows(stubModel, await c.req.json());
      return c.json({ plans: plans.list() });
    } catch (e) {
      return c.json({ error: e instanceof z.ZodError ? 'Invalid workflow schema' : (e as Error).message }, 400);
    }
  });
  if (bridge && s.twin?.TWIN_CHAT_KEY) {
    const key = s.twin.TWIN_CHAT_KEY;
    const forward = (owner: string, suffix: string, method: string) =>
      bridge.request('/v1/scout/oauth-apps/' + suffix, {
        method,
        headers: {
          authorization: owner,
          'x-loka-bridge-key': key,
        },
      });
    api.get('/api/twin/grants', (c) => forward(c.req.header('x-twin-owner') ?? '', 'grants', 'GET'));
    api.get('/api/twin/reports', (c) => forward(c.req.header('x-twin-owner') ?? '', 'reports', 'GET'));
    api.delete('/api/twin/grants/:id', (c) =>
      forward(
        c.req.header('x-twin-owner') ?? '',
        'grants/' +
          z
            .string()
            .regex(/^[a-zA-Z0-9_-]{1,160}$/)
            .parse(c.req.param('id')),
        'DELETE',
      ),
    );
  }
  return api;
}
