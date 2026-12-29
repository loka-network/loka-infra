import type { AddressInfo } from 'node:net';
import { EventRepository, LogLevel, type ClientContext, type Event, type Filter } from '@nostr-relay/common';
import { NostrRelay } from '@nostr-relay/core';
import { matchFilter } from 'nostr-tools/filter';
import { WebSocketServer } from 'ws';

class Store extends EventRepository {
  events = new Map<string, Event>();
  isSearchSupported = () => false;
  upsert(e: Event) {
    const isDuplicate = this.events.has(e.id);
    this.events.set(e.id, e);
    return { isDuplicate };
  }
  find = (f: Filter) => [...this.events.values()].filter((e) => matchFilter(f as any, e as any)).sort((a, b) => b.created_at - a.created_at);
  async destroy() {}
}

/**
 * A relay built on a separate library, so our code is not tested against itself.
 * strict: login required, and gift wraps are served only to their recipient, as NIP-59 recommends.
 * silent: the same, but a client that has not logged in sees nothing instead of an error.
 */
export async function startRelay(o: { strict?: boolean; silent?: boolean } = {}) {
  const store = new Store();
  let port = 0;
  let server: WebSocketServer | undefined;
  let relay: NostrRelay;
  const start = async () => {
    relay = new NostrRelay(store, { ...(o.strict || o.silent ? { hostname: '127.0.0.1' } : {}), logLevel: LogLevel.ERROR, destroyRepository: false });
    if (o.strict || o.silent)
      relay.register({
        async handleMessage(ctx: ClientContext, m: any, next: () => Promise<any>) {
          if (m[0] !== 'AUTH' && !ctx.pubkey && !o.silent) {
            ctx.sendMessage((m[0] === 'EVENT' ? ['OK', m[1].id, false, 'auth-required: log in first'] : ['CLOSED', m[1], 'auth-required: log in first']) as any);
            return;
          }
          return next();
        },
        canReadEvent: (ctx: ClientContext, e: Event) => e.kind !== 1059 || e.tags.some((t) => t[0] === 'p' && t[1] === ctx.pubkey),
      } as any);
    server = new WebSocketServer({ host: '127.0.0.1', port });
    server.on('connection', (ws) => {
      relay.handleConnection(ws as any);
      ws.on('message', (d) => void relay.handleMessage(ws as any, JSON.parse(d.toString())).catch(() => {}));
      ws.on('close', () => relay.handleDisconnect(ws as any));
    });
    await new Promise((r) => server!.once('listening', r));
    port = (server.address() as AddressInfo).port;
  };
  const stop = async () => {
    if (!server) return;
    for (const c of server.clients) c.terminate();
    await new Promise((r) => server!.close(r));
    server = undefined;
    await relay.destroy();
  };
  await start();
  return { url: `ws://127.0.0.1:${port}`, events: () => [...store.events.values()], start, stop };
}
