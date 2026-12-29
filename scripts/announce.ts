import { loadConfig } from '../src/core/config.ts';
import { agentListing } from '../src/nostr/protocol.ts';
import { Relays } from '../src/nostr/relays.ts';
import { nostrFromConfig } from '../src/services.ts';

// Publishes a PUBLIC listing of our agent to the configured relays. Relays may keep it forever.
const [name, about] = process.argv.slice(2);
const nostr = nostrFromConfig(loadConfig());
if (!name || !about || !nostr) {
  console.error('Usage: npm run announce -- "<name>" "<what the agent does>"   (requires NOSTR_RELAYS and NOSTR_SECRET_KEY)');
  process.exit(1);
}
const relays = new Relays(nostr.relays, nostr.secretKey);
await relays.publish(agentListing(nostr.secretKey, { name, about }));
await relays.close();
console.log(`Listed as ${nostr.pubkey}`);
