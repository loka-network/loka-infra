import { startTelemetry } from '../src/main/telemetry.ts';
import { serve } from '@hono/node-server';
import { resolve } from 'node:path';
import { loadConfig } from '../src/core/config.ts';
import { createDb, migrate } from '../src/db/db.ts';
import { createApp } from '../src/http/app.ts';
import { onShutdown } from '../src/main/shutdown.ts';
import { createDispatcher, runnerFromConfig, servicesFromConfig } from '../src/services.ts';
import { startLocalPg } from './local-pg.ts';

// Starts database, API and worker with one command. Listens on this machine only.
export const DEV_SECRET = 'loka-dev-only-secret-do-not-use-in-production';
const pg = process.env.DATABASE_URL ? null : await startLocalPg(resolve('.data/pg'), true);
const config = loadConfig({ AUTH_JWT_SECRET: DEV_SECRET, ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? pg!.url });
const db = createDb(config.DATABASE_URL, 20);
await migrate(db);
const telemetry = startTelemetry();
const services = await servicesFromConfig(config, db);
const runner = await runnerFromConfig(config, services);
const dispatcher = createDispatcher(services, runner);
dispatcher.start();
const server = serve({ fetch: createApp(services, config.AUTH_JWT_SECRET, config.OPS_TOKEN).fetch, port: config.PORT, hostname: '127.0.0.1' }, () =>
  console.log(`Loka infrastructure is running: http://localhost:${config.PORT}\nDatabase: ${pg ? 'embedded Postgres (.data/pg)' : 'external DATABASE_URL'} | Model: ${config.MODEL_PROVIDER}`));
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await dispatcher.stop();
  await runner.stop();
  await services.closeIndex();
  await db.end();
  await telemetry?.shutdown();
  await pg?.stop();
});
