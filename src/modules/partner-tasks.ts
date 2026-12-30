import { AppError } from '../core/errors.ts';
import { tx, type Db } from '../db/db.ts';
import { enqueue } from '../db/outbox.ts';
import { MessageTooLarge, wrap, type Message, type TaskResult } from '../nostr/protocol.ts';
import type { Model } from '../runtime/model.ts';
import type { NostrIdentity } from './devices.ts';
import { consume, type Limits } from './usage.ts';

const MAX_AGE_MS = 24 * 3_600_000;

/**
 * Work for partner organizations. The model sees only the text the partner sent:
 * nothing here can reach a workspace, a document or a memory.
 */
export class PartnerTasks {
  constructor(private db: Db, private model: Model, private limits: Limits, private nostr?: NostrIdentity) {}

  /** Throws only when the message should be delivered again. */
  async receive(m: Message) {
    // Strangers get no answer, so they cannot tell whether anyone is listening
    if (m.type !== 'loka/task-request/1' || !this.nostr?.partners.includes(m.from)) return;
    if (Math.abs(Date.now() - m.sentAt.getTime()) > MAX_AGE_MS) return;
    const { taskId, instruction, input } = m.payload;
    try {
      await tx(this.db, async (c) => {
        const { rowCount } = await c.query('insert into partner_tasks (partner, task_id, instruction, input) values ($1,$2,$3,$4) on conflict do nothing', [m.from, taskId, instruction, input]);
        if (!rowCount) return; // several workers and relays deliver the same request
        await consume(c, this.limits, `nostr:${m.from}`, 'partner_task');
        await enqueue(c, 'partner.task', { partner: m.from, taskId });
      });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await this.db.query('insert into partner_tasks (partner, task_id) values ($1,$2) on conflict do nothing', [m.from, taskId]);
      await this.fail(m.from, taskId, e.code);
    }
  }

  /** Called by the worker. Safe to repeat. */
  async run(partner: string, taskId: string) {
    const { rows } = await this.db.query("select instruction, input from partner_tasks where partner = $1 and task_id = $2 and status = 'queued'", [partner, taskId]);
    if (!rows[0]) return;
    // The partner may have been removed since the request arrived
    if (!this.nostr?.partners.includes(partner)) return this.fail(partner, taskId, 'not_allowed');
    const output = await this.model.generate({ app: 'partner', role: 'Assistant for a partner organization', instruction: rows[0].instruction, material: [{ label: 'Input', text: rows[0].input }] });
    try {
      await this.finish(partner, { taskId, status: 'succeeded', output });
    } catch (e) {
      if (!(e instanceof MessageTooLarge)) throw e;
      await this.fail(partner, taskId, 'result_too_large');
    }
  }

  fail = (partner: string, taskId: string, code: string) => this.finish(partner, { taskId, status: 'failed', code });

  private async finish(partner: string, r: TaskResult) {
    const event = this.nostr && wrap(this.nostr.secretKey, partner, 'loka/task-result/1', r);
    await tx(this.db, async (c) => {
      const { rowCount } = await c.query(
        `update partner_tasks set status = $3, error_code = $4, finished_at = now(), instruction = null, input = null
          where partner = $1 and task_id = $2 and status = 'queued'`,
        [partner, r.taskId, r.status, r.status === 'failed' ? r.code : null],
      );
      if (rowCount && event) await enqueue(c, 'nostr.publish', { event }, 10);
    });
  }
}
