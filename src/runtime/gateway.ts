import type { App } from '../core/types.ts';
import type { Config } from '../core/config.ts';

/** Shared transport for LiteLLM and OpenAI-compatible endpoints. Never log prompts or raw errors. */
export async function gateway(c: Config, path: 'chat/completions' | 'embeddings', body: Record<string, unknown>, app?: App | 'partner') {
  const start = Date.now();
  const res = await fetch(`${c.MODEL_BASE_URL!.replace(/\/$/, '')}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.MODEL_API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(path === 'embeddings' ? 15000 : 120000),
  });
  if (!res.ok) throw new Error(`Model service returned ${res.status}`);
  const result = await res.json().catch(() => { throw new Error('Invalid model response'); }) as any;
  if (c.MODEL_PROVIDER === 'litellm') {
    const cost = res.headers.get('x-litellm-response-cost');
    console.info(JSON.stringify({ event: 'model.usage', app: app ?? 'system', path, model: body.model, latencyMs: Date.now() - start,
      tokens: Number.isInteger(result?.usage?.total_tokens) ? result.usage.total_tokens : null,
      costUsd: cost && Number.isFinite(Number(cost)) ? Number(cost) : null }));
  }
  return result;
}

export async function embed(c: Config, input: string, app?: App) {
  const result = await gateway(c, 'embeddings', { model: c.EMBEDDING_MODEL, input }, app);
  const vector = result?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== c.EMBEDDING_DIMS ||
      !vector.every(Number.isFinite) || !vector.some((n) => n !== 0)) throw new Error('Invalid embedding vector');
  return JSON.stringify(vector);
}
