import { loadConfig } from '../src/core/config.ts';
import { embed } from '../src/runtime/gateway.ts';
import { createModel } from '../src/runtime/model.ts';

const config = loadConfig();
if (config.MODEL_PROVIDER !== 'litellm' || config.MEMORY_INDEX !== 'pgvector') {
  throw new Error('Set MODEL_PROVIDER=litellm and MEMORY_INDEX=pgvector');
}
const facts = await createModel(config).extractFacts('The demo project uses a blue cover.');
await embed(config, 'A blue document cover');
console.log('Chat and embedding routes verified. Extracted facts:', facts.length);
