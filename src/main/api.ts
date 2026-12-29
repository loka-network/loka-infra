import { serve } from '@hono/node-server';
import { loadConfig } from '../core/config.ts';
import { createDb } from '../db/db.ts';
import { createApp } from '../http/app.ts';
import { servicesFromConfig } from '../services.ts';
import { onShutdown } from './shutdown.ts';

const config = loadConfig();
const db = createDb(config.DATABASE_URL);
const services = await servicesFromConfig(config, db);
const app = createApp(services, config.AUTH_JWT_SECRET);
const server = serve({ fetch: app.fetch, port: config.PORT }, (i) => console.log(`API 已启动：http://localhost:${i.port}`));
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await services.closeIndex();
  await db.end();
});
