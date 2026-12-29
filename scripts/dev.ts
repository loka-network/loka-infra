import { serve } from '@hono/node-server';
import { resolve } from 'node:path';
import { loadConfig } from '../src/core/config.ts';
import { createDb, migrate } from '../src/db/db.ts';
import { createApp } from '../src/http/app.ts';
import { onShutdown } from '../src/main/shutdown.ts';
import { createDispatcher, runnerFromConfig, servicesFromConfig } from '../src/services.ts';
import { startLocalPg } from './local-pg.ts';

// 一条命令启动数据库、API 和 worker。只监听本机。
export const DEV_SECRET = 'loka-dev-only-secret-do-not-use-in-production';
const pg = process.env.DATABASE_URL ? null : await startLocalPg(resolve('.data/pg'), true);
const config = loadConfig({ AUTH_JWT_SECRET: DEV_SECRET, ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? pg!.url });
const db = createDb(config.DATABASE_URL, 20);
await migrate(db);
const services = await servicesFromConfig(config, db);
const runner = await runnerFromConfig(config, services);
const dispatcher = createDispatcher(services, runner);
dispatcher.start();
const server = serve({ fetch: createApp(services, config.AUTH_JWT_SECRET).fetch, port: config.PORT, hostname: '127.0.0.1' }, () =>
  console.log(`Loka 基建已启动：http://localhost:${config.PORT}\n数据库：${pg ? '内嵌 Postgres（.data/pg）' : '外部 DATABASE_URL'}　模型：${config.MODEL_PROVIDER}`));
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await dispatcher.stop();
  await runner.stop();
  await services.closeIndex();
  await db.end();
  await pg?.stop();
});
