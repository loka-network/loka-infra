import { createDb } from '../src/db/db.ts';
import { Costs } from '../src/modules/costs.ts';
import { loadConfig } from '../src/core/config.ts';
import { embed } from '../src/runtime/gateway.ts';
import { createModel } from '../src/runtime/model.ts';

const config = loadConfig();
if (config.MODEL_PROVIDER !== 'litellm' || config.MEMORY_INDEX !== 'pgvector') {
  throw new Error('Set MODEL_PROVIDER=litellm and MEMORY_INDEX=pgvector');
}
const db = createDb(config.DATABASE_URL);
try {
  const costs = new Costs(db, config.MODEL_DAILY_BUDGET_MICROS, config.MODEL_CALL_RESERVE_MICROS);
  const metered = { ...config, costs };
  const facts = await createModel(metered).extractFacts('The demo project uses a blue cover.');
  await embed(metered, 'A blue document cover');
  console.log('Chat and embedding routes verified. Extracted facts:', facts.length);
} finally { await db.end(); }
