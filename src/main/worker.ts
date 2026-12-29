import { loadConfig } from '../core/config.ts';
import { createDb } from '../db/db.ts';
import { createDispatcher, runnerFromConfig, servicesFromConfig } from '../services.ts';
import { onShutdown } from './shutdown.ts';

const config = loadConfig();
const db = createDb(config.DATABASE_URL, 20);
const services = await servicesFromConfig(config, db);
const runner = await runnerFromConfig(config, services);
const dispatcher = createDispatcher(services, runner, { leaseMs: config.WORKER_LEASE_MS });
dispatcher.start();
console.log(`Worker 已启动（任务：${config.TASK_RUNNER}，记忆索引：${config.MEMORY_INDEX}，模型：${config.MODEL_PROVIDER}）`);
onShutdown(async () => {
  await dispatcher.stop();
  await runner.stop();
  await services.closeIndex();
  await db.end();
});
