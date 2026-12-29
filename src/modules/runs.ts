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

/** 前三步互不依赖、并行执行；全部完成后才合并。 */
export const PARALLEL_STEPS = ['requirements', 'research', 'draft'] as const;
export type Step = (typeof PARALLEL_STEPS)[number] | 'merge';

const ROLES: Record<Step, string> = {
  requirements: '整理需求',
  research: '梳理背景',
  draft: '撰写初稿',
  merge: '合并成完整文档',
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

/** 权限和数据类错误重试也没用，直接让任务失败。 */
export const isPermanent = (e: unknown) => e instanceof AppError;

export class Runs {
  constructor(
    private db: Db,
    private access: Access,
    private entities: Entities,
    private sources: Sources,
    private memories: Memories,
    private model: Model,
  ) {}

  async start(
    actor: Actor,
    workspaceId: string,
    r: { documentId: string; sourceIds: string[]; instruction: string; idempotencyKey: string },
  ): Promise<Run> {
    await this.access.requireMember(actor, workspaceId);
    const doc = await this.entities.load(workspaceId, r.documentId);
    if (doc.type !== 'document' || !doc.projectId) throw new AppError(400, 'invalid_document', '目标必须是某个项目里的文档');
    await this.access.authorize(actor, 'write', 'view', [doc]);

    const sourceIds = [...new Set(r.sourceIds)].sort();
    const sources = await this.sources.load(workspaceId, sourceIds);
    if (sources.some((s) => s.projectId !== doc.projectId)) throw new AppError(400, 'wrong_project', '片段和文档必须属于同一项目');
    await this.access.authorize({ ...actor, kind: 'agent' }, 'read', 'ai.draft', sources);
    if (sources.some((s) => !levelAtMost(s.level, doc.level)))
      throw new AppError(409, 'level_too_low', '文档级别低于所用片段，写入会泄露私密内容。请使用更高级别的文档');

    const hash = createHash('sha256').update(JSON.stringify([actor.app, r.documentId, sourceIds, r.instruction])).digest('hex');
    return tx(this.db, async (c) => {
      const { rows } = await c.query(
        `insert into runs (workspace_id, project_id, document_id, user_id, app, instruction, source_ids, base_version, level, idempotency_key, request_hash)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (workspace_id, user_id, idempotency_key) do nothing returning *`,
        [workspaceId, doc.projectId, doc.id, actor.userId, actor.app, r.instruction, sourceIds, doc.version, doc.level, r.idempotencyKey, hash],
      );
      if (rows[0]) {
        await enqueue(c, 'run.requested', { runId: rows[0].id });
        return map(rows[0]);
      }
      const { rows: old } = await c.query('select * from runs where workspace_id = $1 and user_id = $2 and idempotency_key = $3', [workspaceId, actor.userId, r.idempotencyKey]);
      if (old[0].request_hash !== hash) throw new AppError(409, 'idempotency_key_reused', '同一个幂等键不能用于不同的请求');
      return map(old[0]);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    await this.access.requireMember(actor, workspaceId);
    const run = await this.load(id);
    if (run.workspaceId !== workspaceId || run.userId !== actor.userId) throw notFound('任务');
    await this.entities.get(actor, workspaceId, run.documentId);
    const steps = await this.db.query('select step from run_steps where run_id = $1 order by finished_at', [id]);
    const sug = await this.db.query('select id, content, status, base_version as "baseVersion" from suggestions where run_id = $1', [id]);
    return { ...run, finishedSteps: steps.rows.map((s) => s.step as Step), suggestion: (sug.rows[0] ?? null) as Suggestion | null };
  }

  /** 执行一步。可安全重复调用：已完成就直接返回，每步只会保留一份结果。 */
  async executeStep(runId: string, step: Step): Promise<void> {
    const run = await this.load(runId);
    if (run.status === 'succeeded') return;
    if (run.status === 'failed') throw new AppError(409, 'run_failed', '任务已失败');
    const done = await this.outputs(runId);
    if (done.has(step)) return;
    await this.db.query("update runs set status = 'running' where id = $1 and status = 'queued'", [runId]);

    // 每一步都重新检查授权，所以用户中途撤销后，后续步骤会停下
    const agent: Actor = { userId: run.userId, app: run.app, kind: 'agent', runId };
    const sources = await this.sources.load(run.workspaceId, run.sourceIds);
    await this.access.authorize(agent, 'read', 'ai.draft', sources);

    let material: { label: string; text: string }[];
    if (step === 'merge') {
      material = PARALLEL_STEPS.map((s) => {
        const text = done.get(s);
        if (text === undefined) throw new Error(`前置步骤 ${s} 尚未完成`);
        return { label: ROLES[s], text };
      });
    } else if (step === 'research') {
      const project = await this.entities.loadProject(run.workspaceId, run.projectId);
      const found = await this.memories.search(agent, project, run.instruction, 10, 'ai.draft');
      material = found.filter((m) => levelAtMost(m.level, run.level)).map((m) => ({ label: '项目记忆', text: m.content }));
    } else {
      material = sources.map((s) => ({ label: '用户选中的片段', text: s.content }));
    }
    const output = await this.model.generate({ role: ROLES[step], instruction: run.instruction, material });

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

  /** Agent 不直接改文档：用户接受后，才按字段合并规则写入。 */
  async decideSuggestion(actor: Actor, workspaceId: string, id: string, choice: 'accept' | 'reject'): Promise<PatchResult | null> {
    await this.access.requireMember(actor, workspaceId);
    const { rows } = await this.db.query(
      'select s.*, r.user_id from suggestions s join runs r on r.id = s.run_id where s.id = $1 and s.workspace_id = $2 and r.user_id = $3',
      [id, workspaceId, actor.userId],
    );
    if (!rows[0]) throw notFound('修改建议');
    const doc = await this.entities.load(workspaceId, rows[0].document_id);
    await this.access.authorize(actor, 'write', 'view', [doc]);
    return tx(this.db, async (c) => {
      const { rowCount } = await c.query("update suggestions set status = $2 where id = $1 and status = 'pending'", [id, choice === 'accept' ? 'accepted' : 'rejected']);
      if (!rowCount) throw new AppError(409, 'already_decided', '该建议已处理');
      return choice === 'accept' ? this.entities.applyPatch(c, actor, doc, rows[0].base_version, { content: rows[0].content }) : null;
    });
  }

  async load(id: string): Promise<Run> {
    const { rows } = await this.db.query('select * from runs where id = $1', [id]);
    if (!rows[0]) throw notFound('任务');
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
