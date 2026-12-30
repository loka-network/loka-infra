import { AppError, notFound } from '../core/errors.ts';
import type { Actor, App } from '../core/types.ts';
import { tx, type Db } from '../db/db.ts';
import { enqueue } from '../db/outbox.ts';
import type { Model } from '../runtime/model.ts';
import { guard, type Access, type Guarded } from './access.ts';
import type { Memories, Memory } from './memories.ts';
import type { Sources } from './sources.ts';
import { consume, type Limits } from './usage.ts';

export interface Candidate extends Guarded {
  sourceId: string;
  content: string;
  status: 'pending' | 'accepted' | 'rejected';
}
const map = (r: any): Candidate => ({ ...guard('memory', { ...r, expires_at: null }), sourceId: r.source_id, content: r.content, status: r.status });

/** Suggests memories from a source. The user confirms each one before it is stored. */
export class Candidates {
  constructor(
    private db: Db,
    private access: Access,
    private sources: Sources,
    private memories: Memories,
    private model: Model,
    private limits: Limits,
  ) {}

  async request(actor: Actor, workspaceId: string, sourceId: string): Promise<{ status: 'queued' | 'succeeded' }> {
    await this.access.requireMember(actor, workspaceId);
    const [source] = await this.sources.load(workspaceId, [sourceId]);
    await this.access.authorize({ ...actor, kind: 'agent' }, 'read', 'ai.memory', [source!]);
    return tx(this.db, async (c) => {
      const { rowCount } = await c.query(
        `insert into extractions (source_id, user_id, app) values ($1, $2, $3)
         on conflict (source_id) do update set status = 'queued', error_code = null, user_id = $2, app = $3, updated_at = now()
           where extractions.status = 'failed'`,
        [sourceId, actor.userId, actor.app],
      );
      if (rowCount) {
        await consume(c, this.limits, actor.userId, 'extraction');
        await enqueue(c, 'memory.extract', { sourceId });
      }
      const { rows } = await c.query('select status from extractions where source_id = $1', [sourceId]);
      return { status: rows[0].status };
    });
  }

  /** Called by the worker. Safe to repeat. */
  async extract(sourceId: string) {
    const { rows } = await this.db.query(
      `select s.workspace_id, x.user_id, x.app from extractions x join sources s on s.id = x.source_id where x.source_id = $1 and x.status = 'queued'`,
      [sourceId],
    );
    if (!rows[0]) return; // finished already, or the user deleted the source
    const { workspace_id, user_id, app } = rows[0] as { workspace_id: string; user_id: string; app: App };
    try {
      const [source] = await this.sources.load(workspace_id, [sourceId]);
      await this.access.authorize({ userId: user_id, app, kind: 'agent' }, 'read', 'ai.memory', [source!]);
      const facts = [...new Set(await this.model.extractFacts(source!.content, app))];
      await tx(this.db, async (c) => {
        const done = await c.query("update extractions set status = 'succeeded', updated_at = now() where source_id = $1 and status = 'queued'", [sourceId]);
        if (!done.rowCount) return;
        await c.query(
          `insert into memory_candidates (source_id, workspace_id, project_id, owner_id, origin_app, level, content)
           select s.id, s.workspace_id, s.project_id, s.owner_id, s.origin_app, s.level, f
             from sources s, unnest($2::text[]) f where s.id = $1 on conflict do nothing`,
          [sourceId, facts],
        );
      });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await this.fail(sourceId, e.code);
    }
  }

  async fail(sourceId: string, code: string) {
    await this.db.query("update extractions set status = 'failed', error_code = $2, updated_at = now() where source_id = $1 and status = 'queued'", [sourceId, code]);
  }

  async list(actor: Actor, project: Guarded): Promise<Candidate[]> {
    await this.access.requireMember(actor, project.workspaceId);
    const { rows } = await this.db.query(
      "select * from memory_candidates where project_id = $1 and owner_id = $2 and status = 'pending' order by created_at, id limit 200",
      [project.id, actor.userId],
    );
    return this.access.filter(actor, 'view', rows.map(map), (c) => c);
  }

  /** The user may correct the wording while accepting. */
  async decide(actor: Actor, workspaceId: string, id: string, d: { choice: 'accept' | 'reject'; content?: string }): Promise<Memory | null> {
    await this.access.requireMember(actor, workspaceId);
    const { rows } = await this.db.query('select * from memory_candidates where id = $1 and workspace_id = $2 and owner_id = $3', [id, workspaceId, actor.userId]);
    if (!rows[0]) throw notFound('Memory candidate');
    const candidate = map(rows[0]);
    await this.access.authorize(actor, 'write', 'view', [candidate]);
    return tx(this.db, async (c) => {
      const { rowCount } = await c.query("update memory_candidates set status = $2 where id = $1 and status = 'pending'", [id, d.choice === 'accept' ? 'accepted' : 'rejected']);
      if (!rowCount) throw new AppError(409, 'already_decided', 'This candidate has already been decided');
      if (d.choice === 'reject') return null;
      return this.memories.insert(c, {
        workspaceId,
        projectId: candidate.projectId!,
        ownerId: candidate.ownerId,
        app: candidate.originApp,
        level: candidate.level,
        content: d.content ?? candidate.content,
        sourceIds: [candidate.sourceId],
      });
    });
  }
}
