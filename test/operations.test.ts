import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/core/config.ts';
import { createApp } from '../src/http/app.ts';
import { Costs } from '../src/modules/costs.ts';
import { gateway, priceMicros } from '../src/runtime/gateway.ts';
import { trace } from '../src/runtime/trace.ts';
import { setup, SECRET } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.db.end(); });
const token = 'test-operations-token-long-enough';
const env = { DATABASE_URL: 'local', AUTH_JWT_SECRET: SECRET, MODEL_PROVIDER: 'litellm',
  MODEL_NAME: 'demo', MODEL_API_KEY: 'private-key', MODEL_BASE_URL: 'https://invalid.test',
  MODEL_DAILY_BUDGET_MICROS: '100', MODEL_CALL_RESERVE_MICROS: '50' };

it('reserves across replicas, charges actual usage and holds uncertain deliveries', async () => {
  const ledgers = [new Costs(t.db, 100, 50), new Costs(t.db, 100, 50)];
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
    ledgers[i % 2]!.reserve('lokachat', 'embeddings', 'vector')));
  const ok = attempts.filter(r => r.status === 'fulfilled');
  expect(ok).toHaveLength(2);
  const bill = { failed: false, tokens: 10, latency: 30, micros: 0 };
  await ok[0]!.value(bill);
  await ok[1]!.value({ ...bill, failed: true, micros: null, tokens: null });
  const receipt = await ledgers[1]!.reserve('partner', 'chat/completions', 'chat');
  await receipt({ ...bill, micros: 51 });
  await expect(ledgers[0]!.reserve('partner', 'chat/completions', 'chat')).rejects.toMatchObject({ status: 429 });
  expect((await ledgers[0]!.report()).rows).toMatchObject([
    { blocked: '6', held_micros: '50', missing_tokens: '1', unpriced: '1', failed: '1' },
    { blocked: '1', spent_micros: '51', held_micros: '0' },
  ]);
});

it('meters LiteLLM at the transport and blocks before sending a second paid request', async () => {
  await t.db.query('truncate model_usage_daily');
  const costs = new Costs(t.db, 100, 50);
  const config = { ...loadConfig(env), costs };
  const response = { usage: { total_tokens: 42 }, secret: 'private-output' };
  const fetch = vi.fn(async () => Response.json(response, { headers: { 'x-litellm-response-cost': '0.000075' } }));
  vi.stubGlobal('fetch', fetch);
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const send = () => gateway(config, 'chat/completions', { model: 'demo', input: 'private-input' }, 'lokachat');
    await trace('test-trace', send);
    await expect(send()).rejects.toMatchObject({ code: 'model_budget_exhausted' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('test-trace');
    expect(log.mock.calls[0]![0]).not.toContain('private');
    expect((await costs.report()).rows[0]).toMatchObject({ tokens: '42', spent_micros: '75', blocked: '1' });
  } finally { vi.unstubAllGlobals(); log.mockRestore(); }
});

it('protects operations endpoints, limits history and excludes request paths from labels', async () => {
  const app = createApp(t.services, SECRET, token);
  const headers = { authorization: 'Bearer ' + token };
  for (const path of ['/internal/metrics', '/internal/costs']) {
    expect((await t.app.request(path, { headers })).status).toBe(404);
    expect((await app.request(path)).status).toBe(404);
  }
  expect((await app.request('/internal/costs?days=91', { headers })).status).toBe(400);
  const result = await app.request('/internal/costs?days=7', { headers });
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(result.status).toBe(200);
  const missing = await app.request('/private-customer?prompt=secret');
  expect(missing.headers.get('x-trace-id')).toBeTruthy();
  const metrics = await app.request('/internal/metrics', { headers });
  const body = await metrics.text();
  expect(body).toContain('loka_http_duration_seconds_bucket');
  expect(body).toContain('loka_model_spent_micros');
  expect(body).not.toMatch(/private-customer|secret|test-operations/);
});

it('requires enforceable budget settings and recognizes unknown prices', () => {
  expect(() => loadConfig({ ...env, MODEL_CALL_RESERVE_MICROS: '0' })).toThrow();
  expect(() => loadConfig({ ...env, MODEL_PROVIDER: 'openai-compatible' })).toThrow();
  expect([null, '', 'NaN', '-1', '0xFF', 'Infinity', '1e100'].map(priceMicros)).toEqual(Array(7).fill(null));
  expect(priceMicros('1e-7')).toBe(1);
  expect(priceMicros('0')).toBe(0);
  expect(priceMicros('0.000123')).toBe(123);
  expect(priceMicros('1.001001001')).toBe(1001002);
});
