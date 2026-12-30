import { AppError, notFound } from '../core/errors.ts';
import type { Actor, App, Level, Purpose } from '../core/types.ts';
import { tx, type Db, type Queryable } from '../db/db.ts';
import { enqueue } from '../db/outbox.ts';
import { decodeCursor, slicePage, type Page, type PageRequest } from '../db/page.ts';
import { guard, type Access, type Guarded } from './access.ts';
import { noteChange } from './devices.ts';
import { LIVE_MEMORY as LIVE, type MemoryIndex } from './memory-index.ts';
import type { Sources } from './sources.ts';

export interface Memory extends Guarded {
  content: string;
  sourceIds: string[];
  supersedes: string | null;
}
const map = (r: any): Memory => ({ ...guard('memory', r), content: r.content, sourceIds: r.source_ids, supersedes: r.supersedes });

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
      if (old.projectId !== project.id || old.ownerId !== actor.userId) throw new AppError(403, 'forbidden', 'You can only correct your own memories within the same project');
      await this.access.authorize(actor, 'write', 'view', [old]);
    }
    try {
      return await tx(this.db, (c) =>
        this.insert(c, { ...m, level, workspaceId: project.workspaceId, projectId: project.id, ownerId: actor.userId, app: actor.app }));
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError(409, 'already_superseded', 'This memory was just corrected. Reload and try again.');
      throw e;
    }
  }

  /** Internal: the caller has already authorized the write and runs this in a transaction. */
  async insert(
    c: Queryable,
    m: { workspaceId: string; projectId: string; ownerId: string; app: App; level: Level; content: string; sourceIds: string[]; supersedes?: string; expiresAt?: Date },
  ): Promise<Memory> {
    const { rows } = await c.query(
      `insert into memories (workspace_id, project_id, owner_id, origin_app, level, content, source_ids, supersedes, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [m.workspaceId, m.projectId, m.ownerId, m.app, m.level, m.content, m.sourceIds, m.supersedes ?? null, m.expiresAt ?? null],
    );
    await enqueue(c, 'memory.sync', { memoryId: rows[0].id });
    const created = map(rows[0]);
    await noteChange(c, { item: created });
    if (m.supersedes) {
      await enqueue(c, 'memory.sync', { memoryId: m.supersedes });
      const old = await c.query('select * from memories where id = $1', [m.supersedes]);
      await noteChange(c, { item: guard('memory', old.rows[0]), deleted: true });
    }
    return created;
  }

  /** Corrected and expired memories count as gone. */
  async get(actor: Actor, workspaceId: string, id: string): Promise<Memory> {
    await this.access.requireMember(actor, workspaceId);
    const { rows } = await this.db.query(`select m.* from memories m where workspace_id = $1 and id = $2 and ${LIVE}`, [workspaceId, id]);
    if (!rows[0]) throw notFound('Memory');
    const m = map(rows[0]);
    await this.access.authorize(actor, 'read', 'view', [m]);
    return m;
  }

  async list(actor: Actor, project: Guarded, p: PageRequest): Promise<Page<Memory>> {
    await this.access.requireMember(actor, project.workspaceId);
    const { rows } = await this.db.query(
      `select m.*, m.created_at::text as cursor_at from memories m where project_id = $1 and ${LIVE}
          and ($2::timestamptz is null or (m.created_at, m.id) < ($2::timestamptz, $3::uuid))
        order by m.created_at desc, m.id desc limit $4`,
      [project.id, ...decodeCursor(p.cursor), p.limit + 1],
    );
    const page = slicePage(rows, p.limit);
    return { items: await this.access.filter(actor, 'view', page.rows.map(map), (m) => m), nextCursor: page.nextCursor };
  }

  /** The index proposes ids; the memories table decides whether they are still valid and visible. */
  async search(actor: Actor, project: Guarded, query: string, limit: number, purpose: Purpose): Promise<Memory[]> {
    await this.access.requireMember(actor, project.workspaceId);
    const ids = await this.index.search({ app: actor.app, workspaceId: project.workspaceId, projectId: project.id, query, limit: limit * 4 });
    const { rows } = await this.db.query(
      `select m.* from memories m where id = any($1::uuid[]) and workspace_id = $2 and project_id = $3 and ${LIVE} order by array_position($1::uuid[], id)`,
      [ids, project.workspaceId, project.id],
    );
    return (await this.access.filter(actor, purpose, rows.map(map), (m) => m)).slice(0, limit);
  }

  /** Physically deletes the memory and the versions it replaced, so old content cannot resurface. */
  async forget(actor: Actor, workspaceId: string, id: string) {
    await this.access.requireMember(actor, workspaceId);
    const m = await this.load(workspaceId, id);
    if (m.ownerId !== actor.userId) throw new AppError(403, 'forbidden', 'You can only delete your own memories');
    await tx(this.db, (c) => this.deleteChains(c, [id]));
  }

  /** Internal: deletes the given memories with everything they superseded, and clears the index. */
  async deleteChains(c: Queryable, ids: string[]): Promise<number> {
    const { rows } = await c.query(
      `with recursive chain as (
         select id, supersedes from memories where id = any($1::uuid[])
         union select o.id, o.supersedes from memories o join chain on o.id = chain.supersedes)
       delete from memories where id in (select id from chain) returning *`,
      [ids],
    );
    for (const r of rows) {
      await enqueue(c, 'memory.sync', { memoryId: r.id });
      if (ids.includes(r.id)) await noteChange(c, { item: guard('memory', r), deleted: true });
    }
    return rows.length;
  }

  /** Called by the worker. Rebuilds one index entry from current facts, so repeats and reordering are safe. */
  async sync(memoryId: string) {
    // Metering uses a separate transaction. Embed before the lock, then recheck liveness.
    let prepared: string | undefined;
    let original: string | undefined;
    if (this.index.prepare) {
      const { rows } = await this.db.query(`select * from memories m where id = $1 and ${LIVE}`, [memoryId]);
      if (rows[0]) {
        const memory = map(rows[0]);
        original = memory.content;
        prepared = await this.index.prepare(memory.content, memory.originApp);
      }
    }
    await tx(this.db, async (c) => {
      // One at a time per memory; otherwise a deleted memory could be written back to the index
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [memoryId]);
      const { rows } = await c.query(`select * from memories m where id = $1 and ${LIVE}`, [memoryId]);
      if (!rows[0]) return this.index.remove(memoryId, c);
      const m = map(rows[0]);
      if (this.index.prepare && original !== m.content) throw new Error('Memory changed during indexing');
      await this.index.upsert({ app: m.originApp, id: m.id, workspaceId: m.workspaceId, projectId: m.projectId!, ownerId: m.ownerId, content: m.content }, c, prepared);
    });
  }

  private async load(workspaceId: string, id: string): Promise<Memory> {
    const { rows } = await this.db.query('select * from memories where workspace_id = $1 and id = $2', [workspaceId, id]);
    if (!rows[0]) throw notFound('Memory');
    return map(rows[0]);
  }
}
