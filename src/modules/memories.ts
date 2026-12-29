import { AppError, notFound } from '../core/errors.ts';
import type { Actor, Level, Purpose } from '../core/types.ts';
import { tx, type Db } from '../db/db.ts';
import { enqueue } from '../db/outbox.ts';
import { guard, type Access, type Guarded } from './access.ts';
import type { MemoryIndex } from './memory-index.ts';
import type { Sources } from './sources.ts';

export interface Memory extends Guarded {
  content: string;
  sourceIds: string[];
  supersedes: string | null;
}
const map = (r: any): Memory => ({ ...guard('memory', r), content: r.content, sourceIds: r.source_ids, supersedes: r.supersedes });
const LIVE = 'not exists (select 1 from memories n where n.supersedes = m.id) and (m.expires_at is null or m.expires_at > now())';

export class Memories {
  constructor(private db: Db, private access: Access, private sources: Sources, private index: MemoryIndex) {}

  async remember(
    actor: Actor,
    project: Guarded,
    m: { content: string; level: Level; sourceIds: string[]; supersedes?: string; expiresAt?: Date },
  ): Promise<Memory> {
    await this.access.authorize(actor, 'read', 'view', [project]);
    const level = await this.sources.inheritLevel(actor, project.workspaceId, m.sourceIds, m.level);
    if (m.supersedes) {
      const old = await this.load(project.workspaceId, m.supersedes);
      if (old.projectId !== project.id || old.ownerId !== actor.userId) throw new AppError(403, 'forbidden', '只能修正自己在同一项目中的记忆');
      await this.access.authorize(actor, 'write', 'view', [old]);
    }
    try {
      return await tx(this.db, async (c) => {
        const { rows } = await c.query(
          `insert into memories (workspace_id, project_id, owner_id, origin_app, level, content, source_ids, supersedes, expires_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
          [project.workspaceId, project.id, actor.userId, actor.app, level, m.content, m.sourceIds, m.supersedes ?? null, m.expiresAt ?? null],
        );
        await enqueue(c, 'memory.sync', { memoryId: rows[0].id });
        if (m.supersedes) await enqueue(c, 'memory.sync', { memoryId: m.supersedes });
        return map(rows[0]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError(409, 'already_superseded', '这条记忆刚被修正过，请刷新后重试');
      throw e;
    }
  }

  async list(actor: Actor, project: Guarded): Promise<Memory[]> {
    await this.access.requireMember(actor, project.workspaceId);
    const { rows } = await this.db.query(`select * from memories m where project_id = $1 and ${LIVE} order by created_at desc limit 200`, [project.id]);
    return this.access.filter(actor, 'view', rows.map(map), (m) => m);
  }

  /** 索引给候选，再用 memories 表核对是否仍有效、是否有权查看。 */
  async search(actor: Actor, project: Guarded, query: string, limit: number, purpose: Purpose): Promise<Memory[]> {
    await this.access.requireMember(actor, project.workspaceId);
    const ids = await this.index.search({ workspaceId: project.workspaceId, projectId: project.id, query, limit: limit * 4 });
    const { rows } = await this.db.query(
      `select m.* from memories m where id = any($1::uuid[]) and workspace_id = $2 and project_id = $3 and ${LIVE} order by array_position($1::uuid[], id)`,
      [ids, project.workspaceId, project.id],
    );
    return (await this.access.filter(actor, purpose, rows.map(map), (m) => m)).slice(0, limit);
  }

  /** 物理删除，连同被它修正过的旧版本，避免旧内容重新出现。 */
  async forget(actor: Actor, workspaceId: string, id: string) {
    await this.access.requireMember(actor, workspaceId);
    const m = await this.load(workspaceId, id);
    if (m.ownerId !== actor.userId) throw new AppError(403, 'forbidden', '只能删除自己的记忆');
    await tx(this.db, async (c) => {
      const { rows } = await c.query(
        `with recursive chain as (
           select id, supersedes from memories where id = $1
           union all select o.id, o.supersedes from memories o join chain on o.id = chain.supersedes)
         delete from memories where id in (select id from chain) returning id`,
        [id],
      );
      for (const r of rows) await enqueue(c, 'memory.sync', { memoryId: r.id });
    });
  }

  /** 由 worker 调用。按当前事实重建单条索引，所以重复或乱序执行都安全。 */
  async sync(memoryId: string) {
    await tx(this.db, async (c) => {
      // 同一条记忆串行处理，防止"先读到、后删除、又写回索引"
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [memoryId]);
      const { rows } = await c.query(`select * from memories m where id = $1 and ${LIVE}`, [memoryId]);
      if (!rows[0]) return this.index.remove(memoryId);
      const m = map(rows[0]);
      await this.index.upsert({ id: m.id, workspaceId: m.workspaceId, projectId: m.projectId!, ownerId: m.ownerId, content: m.content });
    });
  }

  private async load(workspaceId: string, id: string): Promise<Memory> {
    const { rows } = await this.db.query('select * from memories where workspace_id = $1 and id = $2', [workspaceId, id]);
    if (!rows[0]) throw notFound('记忆');
    return map(rows[0]);
  }
}
