import { createHash } from 'node:crypto';
import { AppError, notFound } from '../core/errors.ts';
import { levelAtMost, type Actor, type App, type Level } from '../core/types.ts';
import { tx, type Db } from '../db/db.ts';
import { enqueue } from '../db/outbox.ts';
import type { Model } from '../runtime/model.ts';
import type { Access } from './access.ts';
import type { Entities, PatchResult } from './entities.ts';
import type { Memories } from './memories.ts';
import type { Sources } from './sources.ts';
import { consume, type Limits } from './usage.ts';

/** These steps are independent and run in parallel. Merge starts when all of them are done. */
export const PARALLEL_STEPS = ['requirements', 'research', 'draft'] as const;
export type Step = (typeof PARALLEL_STEPS)[number] | 'merge';

const ROLES: Record<Step, string> = {
  requirements: 'collect the requirements',
  research: 'summarize the background',
  draft: 'write a first draft',
  merge: 'merge everything into one complete document',
};

export interface Run {
  id: string;
  workspaceId: string;
  projectId: string;
  documentId: string;
  userId: string;
  app: App;
  instruction: string;
  sourceIds: string[];
  baseVersion: number;
  level: Level;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  errorCode: string | null;
}
const map = (r: any): Run => ({
  id: r.id,
  workspaceId: r.workspace_id,
  projectId: r.project_id,
  documentId: r.document_id,
  userId: r.user_id,
  app: r.app,
  instruction: r.instruction,
  sourceIds: r.source_ids,
  baseVersion: r.base_version,
  level: r.level,
  status: r.status,
  errorCode: r.error_code,
});

/** Retrying cannot fix permission or data errors, so they fail the run at once. */
export const isPermanent = (e: unknown) => e instanceof AppError;

export class Runs {
  constructor(
    private db: Db,
    private access: Access,
    private entities: Entities,
    private sources: Sources,
    private memories: Memories,
    private model: Model,
    private limits: Limits,
  ) {}

  async start(
    actor: Actor,
    workspaceId: string,
    r: { documentId: string; sourceIds: string[]; instruction: string; idempotencyKey: string },
  ): Promise<Run> {
    await this.access.requireMember(actor, workspaceId);
    const doc = await this.entities.load(workspaceId, r.documentId);
    if (doc.type !== 'document' || !doc.projectId) throw new AppError(400, 'invalid_document', 'The target must be a document inside a project');
    await this.access.authorize(actor, 'write', 'view', [doc]);

    const sourceIds = [...new Set(r.sourceIds)].sort();
    const sources = await this.sources.load(workspaceId, sourceIds);
    if (sources.some((s) => s.projectId !== doc.projectId)) throw new AppError(400, 'wrong_project', 'Sources and document must belong to the same project');
    await this.access.authorize({ ...actor, kind: 'agent' }, 'read', 'ai.draft', sources);
    if (sources.some((s) => !levelAtMost(s.level, doc.level)))
      throw new AppError(409, 'level_too_low', 'The document level is lower than its sources, which would expose private content. Use a document with a higher level.');

    const hash = createHash('sha256').update(JSON.stringify([actor.app, r.documentId, sourceIds, r.instruction])).digest('hex');
    return tx(this.db, async (c) => {
      const { rows } = await c.query(
        `insert into runs (workspace_id, project_id, document_id, user_id, app, instruction, source_ids, base_version, level, idempotency_key, request_hash)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (workspace_id, user_id, idempotency_key) do nothing returning *`,
        [workspaceId, doc.projectId, doc.id, actor.userId, actor.app, r.instruction, sourceIds, doc.version, doc.level, r.idempotencyKey, hash],
      );
      if (rows[0]) {
        await consume(c, this.limits, actor.userId, 'run');
        await enqueue(c, 'run.requested', { runId: rows[0].id });
        return map(rows[0]);
      }
      const { rows: old } = await c.query('select * from runs where workspace_id = $1 and user_id = $2 and idempotency_key = $3', [workspaceId, actor.userId, r.idempotencyKey]);
      if (old[0].request_hash !== hash) throw new AppError(409, 'idempotency_key_reused', 'This idempotency key was already used for a different request');
      return map(old[0]);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    await this.access.requireMember(actor, workspaceId);
    const run = await this.load(id);
    if (run.workspaceId !== workspaceId || run.userId !== actor.userId) throw notFound('Run');
    await this.entities.get(actor, workspaceId, run.documentId);
    const steps = await this.db.query('select step from run_steps where run_id = $1 order by finished_at', [id]);
    const sug = await this.db.query('select id, content, status, base_version as "baseVersion" from suggestions where run_id = $1', [id]);
    return { ...run, finishedSteps: steps.rows.map((s) => s.step as Step), suggestion: (sug.rows[0] ?? null) as Suggestion | null };
  }

  /** Runs one step. Safe to repeat: finished steps return at once and only one result is ever kept. */
  async executeStep(runId: string, step: Step): Promise<void> {
    const run = await this.load(runId);
    if (run.status === 'succeeded') return;
    if (run.status === 'failed') throw new AppError(409, 'run_failed', 'The run has failed');
    const done = await this.outputs(runId);
    if (done.has(step)) return;
    await this.db.query("update runs set status = 'running' where id = $1 and status = 'queued'", [runId]);

    // Access is checked again on every step, so revoking a grant stops the remaining steps
    const agent: Actor = { userId: run.userId, app: run.app, kind: 'agent', runId };
    const sources = await this.sources.load(run.workspaceId, run.sourceIds);
    await this.access.authorize(agent, 'read', 'ai.draft', sources);

    let material: { label: string; text: string }[];
    if (step === 'merge') {
      material = PARALLEL_STEPS.map((s) => {
        const text = done.get(s);
        if (text === undefined) throw new Error(`Step ${s} is not finished yet`);
        return { label: ROLES[s], text };
      });
    } else if (step === 'research') {
      const project = await this.entities.loadProject(run.workspaceId, run.projectId);
      const found = await this.memories.search(agent, project, run.instruction, 10, 'ai.draft');
      material = found.filter((m) => levelAtMost(m.level, run.level)).map((m) => ({ label: 'Project memory', text: m.content }));
    } else {
      material = sources.map((s) => ({ label: 'Source selected by the user', text: s.content }));
    }
    const output = await this.model.generate({ app: run.app, role: ROLES[step], instruction: run.instruction, material });

    if (step !== 'merge') {
      await this.db.query('insert into run_steps (run_id, step, output) values ($1,$2,$3) on conflict do nothing', [runId, step, output]);
      return;
    }
    await tx(this.db, async (c) => {
      const { rows } = await c.query('select status from runs where id = $1 for update', [runId]);
      if (rows[0]?.status !== 'running') return;
      await c.query('insert into run_steps (run_id, step, output) values ($1,$2,$3)', [runId, step, output]);
      await c.query('insert into suggestions (run_id, workspace_id, document_id, base_version, content) values ($1,$2,$3,$4,$5)', [
        runId, run.workspaceId, run.documentId, run.baseVersion, output,
      ]);
      await c.query("update runs set status = 'succeeded', finished_at = now() where id = $1", [runId]);
    });
  }

  async fail(runId: string, code: string) {
    await this.db.query("update runs set status = 'failed', error_code = $2, finished_at = now() where id = $1 and status in ('queued', 'running')", [runId, code]);
  }

  /** Agents never edit documents. Content is merged in only after the user accepts it. */
  async decideSuggestion(actor: Actor, workspaceId: string, id: string, choice: 'accept' | 'reject'): Promise<PatchResult | null> {
    await this.access.requireMember(actor, workspaceId);
    const { rows } = await this.db.query(
      'select s.*, r.user_id from suggestions s join runs r on r.id = s.run_id where s.id = $1 and s.workspace_id = $2 and r.user_id = $3',
      [id, workspaceId, actor.userId],
    );
    if (!rows[0]) throw notFound('Suggestion');
    const doc = await this.entities.load(workspaceId, rows[0].document_id);
    await this.access.authorize(actor, 'write', 'view', [doc]);
    return tx(this.db, async (c) => {
      const { rowCount } = await c.query("update suggestions set status = $2 where id = $1 and status = 'pending'", [id, choice === 'accept' ? 'accepted' : 'rejected']);
      if (!rowCount) throw new AppError(409, 'already_decided', 'This suggestion has already been decided');
      return choice === 'accept' ? this.entities.applyPatch(c, actor, doc, rows[0].base_version, { content: rows[0].content }) : null;
    });
  }

  async load(id: string): Promise<Run> {
    const { rows } = await this.db.query('select * from runs where id = $1', [id]);
    if (!rows[0]) throw notFound('Run');
    return map(rows[0]);
  }

  private async outputs(runId: string) {
    const { rows } = await this.db.query('select step, output from run_steps where run_id = $1', [runId]);
    return new Map(rows.map((r) => [r.step as Step, r.output as string]));
  }
}

export interface Suggestion {
  id: string;
  content: string;
  status: 'pending' | 'accepted' | 'rejected';
  baseVersion: number;
}
