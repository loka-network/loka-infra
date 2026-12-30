import { startTelemetry } from './telemetry.ts';
import { loadConfig } from '../core/config.ts';
import { createDb } from '../db/db.ts';
import { createDispatcher, runnerFromConfig, servicesFromConfig } from '../services.ts';
import { onShutdown } from './shutdown.ts';

const config = loadConfig();
const db = createDb(config.DATABASE_URL, 20);
const telemetry = startTelemetry();
const services = await servicesFromConfig(config, db);
const runner = await runnerFromConfig(config, services);
const dispatcher = createDispatcher(services, runner, { leaseMs: config.WORKER_LEASE_MS });
dispatcher.start();
const clean = () => services.maintenance.cleanup().catch((e) => console.error('Cleanup failed', (e as Error).message));
void clean();
const timer = setInterval(clean, 3_600_000);
console.log(`Worker started (runner: ${config.TASK_RUNNER}, memory index: ${config.MEMORY_INDEX}, model: ${config.MODEL_PROVIDER}, Nostr: ${services.nostr ? `${services.nostr.relays.length} relay(s), ${services.nostr.partners.length} partner(s)` : 'off'})`);
onShutdown(async () => {
  clearInterval(timer);
  await dispatcher.stop();
  await runner.stop();
  await services.closeIndex();
  await db.end();
  await telemetry?.shutdown();
});
