import { Gauge, Histogram, Registry } from '@prometheus-io/client';
import type { Services } from '../services.ts';

export function metrics(services: Services) {
  const http = new Registry();
  const duration = new Histogram({
    name: 'loka_http_duration_seconds', help: 'API latency by route template and status class.',
    labelNames: ['route', 'status'], registers: [http],
    buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 120, 300],
  });

  async function scrape() {
    // A fresh snapshot avoids stale series at midnight and races between scrapes.
    const snapshot = new Registry();
    const [stats, report] = await Promise.all([services.maintenance.stats(), services.costs.report()]);
    const gauge = (name: string, help: string, labelNames: string[] = []) =>
      new Gauge({ name: 'loka_' + name, help, labelNames, registers: [snapshot] });
    for (const [name, value] of Object.entries(stats)) {
      gauge(name.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), name).set(value);
    }
    for (const field of ['started', 'completed', 'failed', 'blocked', 'tokens', 'missing_tokens',
      'unpriced', 'latency_ms', 'spent_micros', 'held_micros']) {
      const metric = gauge('model_' + field, 'UTC day model usage: ' + field, ['app', 'operation', 'model']);
      for (const row of report.rows) {
        const { app, operation, model } = row;
        metric.set({ app, operation, model }, Number(row[field]));
      }
    }
    if (report.dailyLimitMicros !== null)
      gauge('budget_micros', 'Configured UTC day budget in microdollars.').set(report.dailyLimitMicros);
    return new Response(await Registry.merge([http, snapshot]).metrics(), {
      headers: { 'content-type': http.contentType, 'cache-control': 'no-store' },
    });
  }
  return { duration, scrape };
}
