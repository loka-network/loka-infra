import { z } from 'zod';
import type { Config } from '../core/config.ts';
import { APPS } from '../core/types.ts';
import { AppError } from '../core/errors.ts';
import { tx, type Db, type Queryable } from '../db/db.ts';
import type { Workflows } from '../runtime/workflows.ts';

export type Deployment = ReturnType<typeof deployment>;
export function deployment(c: Config) {
  const models = c.MODEL_PROVIDER === 'stub' ? [] : [...new Set([c.MODEL_NAME!, ...c.CONTROL_CHAT_MODELS])];
  return {
    models,
    provider: c.MODEL_PROVIDER,
    index: c.MEMORY_INDEX,
    runner: c.TASK_RUNNER,
    embedding: c.EMBEDDING_MODEL ?? null,
    budget: c.MODEL_DAILY_BUDGET_MICROS ?? null,
    reserve: c.MODEL_CALL_RESERVE_MICROS ?? null,
    twin: !!c.TWIN_GATEWAY_URL,
    review: c.TWIN_MEMORY_REVIEW === '1',
    traces: !!process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  };
}

export async function policy(c: Queryable, lock = false) {
  const { rows } = await c.query<{
    revision: number;
    paused: string[];
    chat_model: string | null;
    budget: string | null;
  }>(
    'select revision, paused, chat_model, budget from control_policy where singleton' +
      (lock ? ' for update' : ''),
  );
  const row = rows[0];
  if (!row) throw new Error('Missing control policy');
  return {
    revision: row.revision,
    paused: row.paused,
    model: row.chat_model,
    budget: row.budget === null ? null : Number(row.budget),
  };
}

export function effectiveLimit(limit: number | undefined, override: number | null) {
  return limit === undefined ? undefined : Math.min(limit, override ?? limit);
}

const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('admission'), key: z.string().max(100), paused: z.boolean() }),
  z.strictObject({ action: z.literal('route'), model: z.string().min(1).nullable() }),
  z.strictObject({ action: z.literal('budget'), micros: z.number().int().nonnegative().nullable() }),
]);
export const edit = z.strictObject({ revision: z.number().int().nonnegative(), change });

export async function updatePolicy(
  db: Db,
  deployment: Deployment,
  workflows: Workflows,
  input: z.infer<typeof edit>,
) {
  return tx(db, async (c) => {
    const current = await policy(c, true);
    if (current.revision !== input.revision)
      throw new AppError(409, 'stale_policy', 'Policy changed. Refresh and try again.');
    const command = input.change;
    const invalid = () => new AppError(400, 'invalid_policy', 'Outside the deployment policy');
    if (command.action === 'admission') {
      const allowed = [
        ...workflows.list().map((p) => 'workflow:' + p.id),
        ...workflows.runtime.list().map((a) => 'agent:' + a.id),
        ...workflows.runtime.toolNames().map((t) => 'tool:' + t),
        ...APPS.map((a) => 'app:' + a),
      ];
      if (!allowed.includes(command.key) && !current.paused.includes(command.key)) throw invalid();
      current.paused = current.paused.filter((v) => v !== command.key);
      if (command.paused) current.paused.push(command.key);
    } else if (command.action === 'route') {
      if (command.model !== null && !deployment.models.includes(command.model)) throw invalid();
      current.model = command.model;
    } else {
      if (command.micros !== null && (deployment.budget === null || command.micros > deployment.budget))
        throw invalid();
      current.budget = command.micros;
    }
    await c.query(
      'update control_policy set revision=revision+1, paused=$1, chat_model=$2, budget=$3 where singleton',
      [current.paused, current.model, current.budget],
    );
    await c.query('insert into control_history(action,detail) values ($1,$2)', [
      command.action,
      { ...command, revision: current.revision + 1 },
    ]);
    return policy(c);
  });
}
