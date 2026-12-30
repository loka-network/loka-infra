import type { App } from '../core/types.ts';
import type { MeteredConfig as Config } from '../modules/costs.ts';
import { currentTrace, observed } from './trace.ts';

export function priceMicros(value: string | null) {
  if (!value || !/^(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)(?:e[+-]?[0-9]+)?$/i.test(value)) return null;
  // Shift decimal digits exactly before rounding up to a whole microdollar.
  const [mantissa, exponent] = value.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa!.split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return 0;
  const point = digits.length + 6 + Number(exponent ?? 0) - fraction.length;
  if (point > 16) return null;
  if (point <= 0) return 1;
  const price = Number(digits.padEnd(point, '0').slice(0, point)) + Number(/[1-9]/.test(digits.slice(point)));
  return Number.isSafeInteger(price) ? price : null;
}

/** Shared transport for LiteLLM and OpenAI-compatible endpoints. Never log prompts or raw errors. */
export async function gateway(c: Config, path: 'chat/completions' | 'embeddings', body: Record<string, unknown>, app?: App | 'partner') {
  if (c.MODEL_DAILY_BUDGET_MICROS !== undefined && !c.costs) throw new Error('Missing model budget ledger');
  const model = path === 'embeddings' ? c.EMBEDDING_MODEL!
    : c.costs && c.CONTROL_CHAT_MODELS.length ? await c.costs.route(c.MODEL_NAME!, c.CONTROL_CHAT_MODELS) : c.MODEL_NAME!;
  const source = app ?? 'system';
  const correlation = currentTrace();
  return observed('model.request', { 'loka.trace_id': correlation.traceId, app: source, operation: path, model }, async span => {
    const settle = await c.costs?.reserve(source, path, model);
    const start = performance.now();
    const bill = { failed: true, tokens: null as number | null, micros: null as number | null, latency: 0 };
    try {
      const res = await fetch(`${c.MODEL_BASE_URL!.replace(/\/$/, '')}/${path}`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c.MODEL_API_KEY}` },
        body: JSON.stringify({ ...body, model }),
        signal: AbortSignal.timeout(path === 'embeddings' ? 15000 : 120000),
      });
      if (c.MODEL_PROVIDER === 'litellm') bill.micros = priceMicros(res.headers.get('x-litellm-response-cost'));
      if (!res.ok) throw new Error(`Model service returned ${res.status}`);
      const result = await res.json().catch(() => { throw new Error('Invalid model response'); }) as any;
      const tokens = result?.usage?.total_tokens;
      if (Number.isSafeInteger(tokens) && tokens >= 0) bill.tokens = tokens;
      bill.failed = false;
      return result;
    } finally {
      bill.latency = Math.round(performance.now() - start);
      span.setAttributes({ 'loka.tokens': bill.tokens ?? undefined, 'loka.cost_micros': bill.micros ?? undefined });
      console.info(JSON.stringify({ event: 'model.usage', ...correlation, app: source, path, model,
        latencyMs: bill.latency, tokens: bill.tokens, costUsd: bill.micros === null ? null : bill.micros / 1e6,
        failed: bill.failed }));
      // A lost receipt leaves the reservation held. Do not replay a paid completion.
      if (settle) await settle(bill).catch(() => console.error('Model receipt unavailable'));
    }
  });
}

export async function embed(c: Config, input: string, app?: App) {
  const result = await gateway(c, 'embeddings', { model: c.EMBEDDING_MODEL, input }, app);
  const vector = result?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== c.EMBEDDING_DIMS ||
      !vector.every(Number.isFinite) || !vector.some((n) => n !== 0)) throw new Error('Invalid embedding vector');
  return JSON.stringify(vector);
}
