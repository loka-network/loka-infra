import { wrap, type Change, type TaskResult } from '../nostr/protocol.ts';
import { Relays } from '../nostr/relays.ts';

/**
 * For the user's devices. Register the device first with LokaClient.registerDevice, which returns
 * the relays and the service key. A notice only says that something changed: fetch the item through
 * the API, and drop the local copy if the API answers 404 or 403. Notices can repeat or arrive late.
 */
export function watchChanges(o: { relays: string[]; servicePubkey: string; secretKey: Uint8Array; onChange: (c: Change) => Promise<void> | void }) {
  const relays = new Relays(o.relays, o.secretKey);
  const { ready } = relays.listen((m) => (m.type === 'loka/change/1' && m.from === o.servicePubkey ? o.onChange(m.payload) : undefined));
  return { ready, stop: () => relays.close() };
}

/** For partner organizations: sends one task to a Loka agent and waits for the answer. */
export async function requestTask(o: {
  relays: string[];
  agentPubkey: string;
  secretKey: Uint8Array;
  instruction: string;
  input: string;
  /** Pass the same id when retrying, so the work is not done twice. */
  taskId?: string;
  timeoutMs?: number;
}): Promise<TaskResult> {
  const taskId = o.taskId ?? crypto.randomUUID();
  const relays = new Relays(o.relays, o.secretKey);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = new Promise<TaskResult>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('No answer from the agent in time')), o.timeoutMs ?? 120_000);
      relays.listen((m) => {
        if (m.type === 'loka/task-result/1' && m.from === o.agentPubkey && m.payload.taskId === taskId) resolve(m.payload);
      });
    });
    const sent = relays.publish(wrap(o.secretKey, o.agentPubkey, 'loka/task-request/1', { taskId, instruction: o.instruction, input: o.input }));
    return await Promise.race([answer, sent.then(() => answer)]);
  } finally {
    clearTimeout(timer);
    await relays.close();
  }
}
