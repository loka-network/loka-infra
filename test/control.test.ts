import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.ts';
import { loadConfig } from '../src/core/config.ts';
import { servicesFromConfig } from '../src/services.ts';
import { createModel } from '../src/runtime/model.ts';
import { errorOf, setup, SECRET } from './helpers.ts';

const admin = 'admin-'.repeat(7),
  ops = 'ops-'.repeat(8);
const env = {
  DATABASE_URL: 'local',
  AUTH_JWT_SECRET: SECRET,
  OPS_TOKEN: ops,
  CONTROL_PLANE: '1',
  CONTROL_ADMIN_TOKEN: admin,
  MODEL_PROVIDER: 'litellm',
  MODEL_NAME: 'original',
  MODEL_API_KEY: 'secret-model-key',
  MODEL_BASE_URL: 'https://model.invalid',
  CONTROL_CHAT_MODELS: 'small,large',
  MODEL_DAILY_BUDGET_MICROS: '500',
  MODEL_CALL_RESERVE_MICROS: '50',
};
const config = loadConfig(env);
let t: Awaited<ReturnType<typeof setup>>, app: ReturnType<typeof createApp>;
beforeAll(async () => {
  t = await setup();
  app = createApp(await servicesFromConfig(config, t.db), SECRET, ops);
});
afterAll(async () => {
  await t.db.end();
});

const request = (path: string, token = admin, payload?: object) =>
  app.request('/control/api/' + path, {
    method: payload ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: payload && JSON.stringify(payload),
  });
const state = async () => (await request('state')).json() as Promise<any>;
const change = async (value: object) =>
  request('policy', admin, { revision: (await state()).settings.revision, change: value });

it('is disabled by default and keeps administrator secrets separate', async () => {
  expect((await t.app.request('/control')).status).toBe(404);
  expect(() => loadConfig({ ...env, CONTROL_ADMIN_TOKEN: ops })).toThrow();
  expect(() => loadConfig({ ...env, CONTROL_ADMIN_TOKEN: undefined, OPS_TOKEN: undefined })).toThrow();
  const shell = await app.request('/control');
  expect(shell.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(await shell.text()).not.toContain(admin);
  const script = await app.request('/control/ui.js');
  expect(script.status).toBe(200);
  expect(await script.text()).not.toContain('secret-model-key');
  expect((await request('state', 'invalid')).status).toBe(404);
  expect((await request('evaluate', ops, {})).status).toBe(403);
  expect((await request('policy', ops, {})).status).toBe(403);
  const response = await request('state', ops);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.text();
  expect(JSON.parse(body).admin).toBe(false);
  for (const value of [admin, ops, SECRET, env.MODEL_API_KEY, env.MODEL_BASE_URL])
    expect(body).not.toContain(value);
});

it('enforces document admission while preserving retries and hiding private content', async () => {
  const scene = await t.scene();
  await scene.grant();
  const doc = await scene.document();
  const req = {
    documentId: doc.id,
    sourceIds: [scene.source.id],
    instruction: 'private instruction',
    idempotencyKey: 'start',
  };
  const run = await scene.word.startRun(req);
  for (const key of ['app:lokaword', 'agent:writer', 'tool:selected-sources', 'workflow:draft-document']) {
    expect((await change({ action: 'admission', key, paused: true })).status).toBe(200);
    expect((await scene.word.startRun(req)).id).toBe(run.id);
    expect((await errorOf(scene.word.startRun({ ...req, idempotencyKey: key }))).code).toBe('admission_paused');
    await change({ action: 'admission', key, paused: false });
  }
  expect((await scene.word.startRun({ ...req, idempotencyKey: 'resume' })).status).toBe('queued');
  const result = await state();
  expect(result.runs).toHaveLength(2);
  expect(JSON.stringify(result)).not.toMatch(/private instruction|Secret budget|ming/);
  expect(result.counts.grants).toBe(1);
});

it('prevents stale writes and applies the model allowlist and budget across service instances', async () => {
  expect((await change({ action: 'route', model: 'unknown' })).status).toBe(400);
  expect((await change({ action: 'budget', micros: 501 })).status).toBe(400);
  const revision = (await state()).settings.revision;
  const edits = await Promise.all(
    ['small', 'large'].map((model) => request('policy', admin, { revision, change: { action: 'route', model } })),
  );
  expect(edits.map((e) => e.status).sort()).toEqual([200, 409]);
  const expected = (await state()).settings.model;
  const worker = await servicesFromConfig(config, t.db);
  const model = createModel({ ...config, costs: worker.costs });
  const send = () => model.generate({ role: 'Test', instruction: 'Test', material: [] });
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    expect(JSON.parse(String(init.body)).model).toBe(expected);
    return Response.json(
      { choices: [{ message: { content: 'ok' } }] },
      { headers: { 'x-litellm-response-cost': '0.00001' } },
    );
  });
  vi.stubGlobal('fetch', fetch);
  try {
    expect(await send()).toBe('ok');
    expect((await change({ action: 'budget', micros: 0 })).status).toBe(200);
    await expect(send()).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
    await change({ action: 'budget', micros: null });
    expect((await worker.costs.report()).dailyLimitMicros).toBe(500);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('previews without publishing and records offline evaluation results', async () => {
  expect((await request('validate', admin, { workflows: [{}] })).status).toBe(400);
  expect(
    (
      await request('validate', admin, {
        workflows: [{ id: 'preview', version: 1, output: 'end', steps: [{ id: 'end', agent: 'writer' }] }],
      })
    ).status,
  ).toBe(200);
  expect((await request('evaluate', admin, {})).status).toBe(200);
  const data = await state();
  expect(data.evaluation.detail.retrievalCases).toBe(9);
  expect(data.workflows).toHaveLength(2);
});

it('keeps Twin owner authorization separate and never forwards the operator credential', async () => {
  const bridgeConfig = loadConfig({
    ...env,
    TWIN_GATEWAY_URL: 'https://twin.invalid',
    TWIN_CHAT_KEY: 'a'.repeat(32),
    TWIN_WORLD_KEY: 'b'.repeat(32),
  });
  const service = await servicesFromConfig(bridgeConfig, t.db);
  const control = createApp(service, SECRET, ops);
  const call = (operator: string, method: string, owner = '') =>
    control.request('/control/api/twin/grants' + (method === 'GET' ? '' : '/grant_1'), {
      method,
      headers: { authorization: 'Bearer ' + operator, 'x-twin-owner': owner },
    });
  const transport = vi.fn(async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer personal');
    expect(headers.has('x-loka-bridge-key')).toBe(false);
    return Response.json(init.method === 'GET' ? { grants: [] } : { ok: true });
  });
  vi.stubGlobal('fetch', transport);
  try {
    expect((await call(admin, 'GET')).status).toBe(401);
    expect((await call(ops, 'DELETE', 'Bearer personal')).status).toBe(403);
    expect(transport).not.toHaveBeenCalled();
    expect((await call(ops, 'GET', 'Bearer personal')).status).toBe(200);
    expect((await call(admin, 'DELETE', 'Bearer personal')).status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
