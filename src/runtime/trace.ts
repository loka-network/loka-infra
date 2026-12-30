import { trace as telemetry, SpanStatusCode, type Attributes, type Span } from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const context = new AsyncLocalStorage<{ traceId: string; agent?: string }>();

export function trace<T>(id: string, fn: () => T) {
  return context.run({ traceId: id }, fn);
}

export function agentTrace<T>(agent: string, fn: () => Promise<T>) {
  const traceId = context.getStore()?.traceId ?? randomUUID();
  return context.run({ traceId, agent }, () => observed('agent.execute', { agent, 'loka.trace_id': traceId }, fn));
}

export function currentTrace() {
  return context.getStore() ?? { traceId: randomUUID() };
}

/** Explicit attributes only. Never attach raw exceptions, prompts, URLs or headers. */
export function observed<T>(name: string, attributes: Attributes, execute: (span: Span) => Promise<T>) {
  return telemetry.getTracer('loka-infra').startActiveSpan(name, { attributes }, async span => {
    try { return await execute(span); }
    catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally { span.end(); }
  });
}
