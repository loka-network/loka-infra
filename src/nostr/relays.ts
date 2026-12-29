import { Relay } from 'nostr-tools/relay';
import { finalizeEvent, getPublicKey, type Event } from 'nostr-tools/pure';
import { LOOKBACK_SECONDS, unwrap, WRAP_KIND, type Message } from './protocol.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Connection = { relay: Relay; login: () => Promise<unknown> };

/** Sends to and listens on several relays, including relays that require a login (NIP-42). */
export class Relays {
  readonly pubkey: string;
  private open = new Map<string, Promise<Connection>>();
  private listeners = new Set<() => void>();

  constructor(private urls: string[], private secretKey: Uint8Array) {
    this.pubkey = getPublicKey(secretKey);
  }

  /** Succeeds once one relay has stored the event. The event keeps its id, so repeating is harmless. */
  async publish(event: Event): Promise<void> {
    const send = async (url: string) => {
      const { relay, login } = await this.connection(url);
      try {
        await relay.publish(event);
      } catch (e) {
        if (!reason(e).startsWith('auth-required')) throw e;
        await login();
        await relay.publish(event);
      }
    };
    await Promise.any(this.urls.map(send)).catch((e: AggregateError) => {
      throw new Error(`No relay accepted the event: ${[...new Set(e.errors.map(reason))].join('; ').slice(0, 300)}`);
    });
  }

  /**
   * Calls onMessage once per message, one at a time. If onMessage throws, the message is delivered again.
   * Does not use the library's own reconnect: it resumes from the last timestamp, and gift wraps
   * have random timestamps, so messages would be lost.
   */
  listen(onMessage: (m: Message) => Promise<void> | void): { ready: Promise<void>; stop: () => void } {
    const seen = new Set<string>();
    const stops = new Set<() => void>();
    let stopped = false;
    let queue = Promise.resolve();
    let ready!: () => void;
    const isReady = new Promise<void>((r) => (ready = r));

    const once = async (url: string) => {
      const { relay, login } = await this.connect(url);
      const close = () => relay.close();
      stops.add(close);
      if (stopped) close();
      try {
        const subscribe = () =>
          new Promise<string>((ended) => {
            const filter = { kinds: [WRAP_KIND], '#p': [this.pubkey], since: Math.floor(Date.now() / 1000) - LOOKBACK_SECONDS };
            relay.subscribe([filter], {
              onevent: (event) => {
                if (seen.has(event.id)) return;
                seen.add(event.id);
                if (seen.size > 10_000) seen.delete(seen.values().next().value!);
                const message = unwrap(this.secretKey, event);
                if (!message) return;
                queue = queue.then(() => (stopped ? undefined : onMessage(message))).catch(() => {
                  seen.delete(event.id);
                  close(); // reconnecting fetches the message again
                });
              },
              oneose: ready,
              onclose: ended,
            });
          });
        if ((await subscribe()).startsWith('auth-required')) {
          await login();
          await subscribe();
        }
      } finally {
        stops.delete(close);
        close();
      }
    };
    const loop = async (url: string) => {
      for (let wait = 500; !stopped; wait = Math.min(wait * 2, 30_000)) {
        const started = Date.now();
        await once(url).catch(() => {});
        if (Date.now() - started > 60_000) wait = 500;
        if (!stopped) await sleep(wait * (0.5 + Math.random() / 2));
      }
    };
    const stop = () => {
      stopped = true;
      for (const s of [...stops]) s();
      this.listeners.delete(stop);
    };
    this.listeners.add(stop);
    for (const url of this.urls) void loop(url);
    return { ready: isReady, stop };
  }

  async close() {
    for (const stop of [...this.listeners]) stop();
    const open = await Promise.allSettled(this.open.values());
    for (const c of open) if (c.status === 'fulfilled') c.value.relay.close();
  }

  /** Shared connection for sending. */
  private connection(url: string): Promise<Connection> {
    let c = this.open.get(url);
    if (!c) {
      const forget = () => this.open.get(url) === c && this.open.delete(url);
      c = this.connect(url, forget);
      c.catch(forget);
      this.open.set(url, c);
    }
    return c;
  }

  private async connect(url: string, onclose?: () => void): Promise<Connection> {
    const relay = new Relay(url, { enablePing: true });
    relay.onclose = onclose ?? null;
    relay.onnotice = () => {};
    let challenged = false;
    const sign = async (t: Parameters<typeof finalizeEvent>[0]) => {
      challenged = true;
      return finalizeEvent(t, this.secretKey);
    };
    relay.onauth = sign;
    await relay.connect({ timeout: 5000 });
    // Some relays send the login challenge right away and silently hide messages until it is answered
    for (let i = 0; i < 10 && !challenged; i++) await sleep(20);
    const login = async () => {
      for (let i = 0; i < 50 && !challenged; i++) await sleep(20);
      await relay.auth(sign);
    };
    if (challenged) await login();
    return { relay, login };
  }
}
