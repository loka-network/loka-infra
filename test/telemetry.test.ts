import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { startTelemetry } from '../src/main/telemetry.ts';
import { agentTrace, observed, trace } from '../src/runtime/trace.ts';

it('exports nested spans to a local OTLP receiver without the exception payload', async () => {
  let payload = '';
  const server = createServer(async (req, res) => {
    for await (const part of req) payload += part.toString();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing address');
  const sdk = startTelemetry('http://127.0.0.1:' + address.port + '/v1/traces')!;
  try {
    await expect(trace('run-test', () => agentTrace('writer', () =>
      observed('model.request', {}, async () => { throw new Error('private input'); })))).rejects.toThrow();
    await sdk.forceFlush();
    expect(payload).not.toContain('private input');
    const spans = JSON.parse(payload).resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(2);
    expect(spans[0].parentSpanId).toBe(spans[1].spanId);
    expect(spans[0].status.code).toBe(2);
  } finally {
    await sdk.shutdown();
    server.close();
  }
});
