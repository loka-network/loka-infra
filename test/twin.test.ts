import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadConfig } from '../src/core/config.ts';
import { createApp } from '../src/http/app.ts';
import { defaultTools } from '../src/runtime/agents.ts';
import { stubModel } from '../src/runtime/model.ts';
import { SECRET, setup } from './helpers.ts';

const chat = 'c'.repeat(32), world = 'w'.repeat(32);
const calls: { path: string; method: string; auth?: string; key?: string; body?: unknown }[] = [];
let revoked = false;
const upstream = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push({ path: req.url!, method: req.method!, auth: req.headers.authorization,
    key: req.headers['x-loka-bridge-key'] as string, body: body ? JSON.parse(body) : undefined });
  if (req.headers.authorization === 'Bearer expired') return res.writeHead(401).end('private');
  if (req.headers.authorization === 'Bearer redirect') return res.writeHead(307, { location: '/other' }).end();
  res.setHeader('content-type', 'application/json');
  if (req.url?.endsWith('/profile')) return res.end(JSON.stringify({
    twin_id: 'alice', scopes: req.headers.authorization === 'Bearer denied' ? [] : ['twin:context:read', 'twin:events:write'],
  }));
  if (req.url?.endsWith('/context') && revoked) return res.writeHead(401).end();
  if (req.url?.endsWith('/context')) return res.end(JSON.stringify({
    display_name: 'A', role: 'Analyst', about: 'Research', memory_snippets: ['rent', 'credit'], boundaries: ['avoid credit'],
    twin_id: 'alice', privacy_mode: 'summary_only_no_raw_email', raw: 'private',
  }));
  if (req.url?.endsWith('/events')) return res.writeHead(201).end('{"ok":true,"ingested":true,"record_id":"r1","twin_id":"alice"}');
  res.end(req.method === 'GET' ? '{"grants":[]}' : '{"ok":true}');
});

let t: Awaited<ReturnType<typeof setup>>, app: ReturnType<typeof createApp>;
beforeAll(async () => {
  t = await setup();
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  app = createApp({ ...t.services, twin: { TWIN_CHAT_KEY: chat, TWIN_WORLD_KEY: world,
    TWIN_GATEWAY_URL: 'http://127.0.0.1:' + address.port + '/api/twin' } }, SECRET);
});
afterAll(async () => { upstream.close(); await t.db.end(); });
const grants = '/bridge/v1/scout/oauth-apps/grants';
const context = '/bridge/v1/open/twin/context';
const events = '/bridge/v1/open/twin/events';
const call = (path: string, key: string, body?: object, auth = 'Bearer personal', method = body ? 'POST' : 'GET') =>
  app.request(path, { method, headers: { authorization: auth, 'x-loka-bridge-key': key, 'content-type': 'application/json' },
    body: body && JSON.stringify(body) });

it('keeps bridge credentials separate and never exposes write tools to document agents', async () => {
  expect((await t.app.request(grants)).status).toBe(404);
  expect((await call(grants, world)).status).toBe(403);
  expect((await call(context, chat, {})).status).toBe(403);
  expect((await call(grants, chat, undefined, '')).status).toBe(401);
  expect(() => defaultTools().resolve('simulation-report')).toThrow();
  expect(() => loadConfig({ DATABASE_URL: 'local', AUTH_JWT_SECRET: SECRET,
    TWIN_GATEWAY_URL: 'https://chat.example', TWIN_CHAT_KEY: chat, TWIN_WORLD_KEY: chat })).toThrow();
});

it('lists and revokes through the owner session only', async () => {
  expect(await (await call(grants, chat)).json()).toEqual({ grants: [] });
  expect((await call(grants + '/gr_42', chat, undefined, 'Bearer owner', 'DELETE')).status).toBe(200);
  expect(calls.at(-1)).toMatchObject({ path: '/api/twin/v1/scout/oauth-apps/grants/gr_42', auth: 'Bearer owner', key: undefined });
});

it('limits context, strips extra fields, preserves expiry and refuses redirects', async () => {
  const data = { topic: 'rent', max_memories: 8 };
  const result = await call(context, world, data);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).not.toHaveProperty('raw');
  expect(calls.at(-1)?.body).toEqual(data);
  const expired = await call(context, world, data, 'Bearer expired');
  expect(expired.status).toBe(401);
  expect(await expired.text()).not.toContain('private');
  expect((await call(context, world, data, 'Bearer redirect')).status).toBe(502);
  expect((await call(context, world, { ...data, max_memories: 9 })).status).toBe(400);
});

it('only accepts a bounded simulation report and sends it once', async () => {
  const report = { event_type: 'simulation_report', title: 'Result', summary: 'Stable', takeaways: [],
    source_url: 'https://world.example/#studio?project=p', metadata: { project_id: 'p', run_id: 'r' } };
  const before = calls.length;
  expect((await call(events, world, { ...report, raw: 'private' })).status).toBe(400);
  expect((await call(events, world, report)).status).toBe(201);
  expect(calls.length).toBe(before + 1);
  expect(calls.at(-1)?.body).toEqual(report);
});

const collaborate = '/bridge/v1/open/twin/collaborate';
const delivery = '/bridge/v1/open/twin/report';
const request = { expected_twin_id: 'alice', topic: 'budget', max_memories: 8 };
const event = { expected_twin_id: 'alice', event_type: 'simulation_report', title: 'Decision', summary: 'Wait',
  takeaways: [], source_url: 'https://world.example', metadata: { project_id: 'p', run_id: 'r' } };

it('checks the subject and scopes before forwarding any memory or event', async () => {
  const before = calls.length;
  expect((await call(collaborate, world, { ...request, expected_twin_id: 'bob' })).status).toBe(403);
  expect((await call(delivery, world, event, 'Bearer denied')).status).toBe(403);
  expect((await call(delivery, chat, event)).status).toBe(403);
  expect(calls.slice(before).map(c => c.path)).toEqual(Array(2).fill('/api/twin/v1/open/twin/profile'));
  const saved = await call(delivery, world, event);
  expect(saved.status).toBe(201);
  expect(await saved.json()).toMatchObject({ record_id: 'r1', twin_id: 'alice' });
  expect(calls.at(-1)?.body).not.toHaveProperty('expected_twin_id');
});

function withReview(generate: typeof stubModel.generate) {
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing address');
  app = createApp({ ...t.services, twin: { TWIN_CHAT_KEY: chat, TWIN_WORLD_KEY: world,
    TWIN_GATEWAY_URL: 'http://127.0.0.1:' + address.port + '/api/twin',
    reviewModel: { ...stubModel, generate } } }, SECRET);
}

it('passes only shortlisted evidence to the second agent and returns verbatim summaries', async () => {
  const inputs: string[] = [];
  withReview(async data => { inputs.push(JSON.stringify(data)); return '[0,0]'; });
  const result = await call(collaborate, world, request, 'Bearer secret-token');
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ memory_snippets: ['rent'] });
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toContain('memory-1');
  expect(inputs[1]).not.toContain('memory-1');
  expect(inputs.join('')).not.toMatch(/alice|secret-token|private/);
});

it('refuses invented references and rechecks revocation after model execution', async () => {
  let index = 0;
  withReview(async () => index++ === 0 ? '[0]' : '[1]');
  expect((await call(collaborate, world, request)).status).toBe(502);
  withReview(async () => { revoked = true; return '[0]'; });
  try {
    expect((await call(collaborate, world, request)).status).toBe(401);
  } finally { revoked = false; }
});

it('restricts the report inbox to owner sessions and rejects invalid upstream data', async () => {
  const path = '/bridge/v1/scout/oauth-apps/reports';
  expect((await call(path, world)).status).toBe(403);
  expect((await call(path, chat, undefined, '')).status).toBe(401);
  expect((await call(path, chat)).status).toBe(502);
});
