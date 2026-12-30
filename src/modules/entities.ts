import type { PoolClient } from 'pg';
import { AppError, notFound } from '../core/errors.ts';
import { ENTITY_SCHEMAS, parsePatch, relationLimits, type EntityType } from '../core/ontology.ts';
import type { Actor, App, Level } from '../core/types.ts';
import { tx, type Db } from '../db/db.ts';
import { decodeCursor, slicePage, type Page, type PageRequest } from '../db/page.ts';
import { guard, type Access, type Guarded } from './access.ts';
import { noteChange } from './devices.ts';
import type { Sources } from './sources.ts';

export interface Entity extends Guarded {
  type: EntityType;
  data: Record<string, any>;
  version: number;
  sourceIds: string[];
}
const map = (r: any): Entity => ({ ...guard('entity', r), type: r.type, data: r.data, version: r.version, sourceIds: r.source_ids });

export type PatchResult = { ok: true; entity: Entity } | { ok: false; conflictId: string; fields: string[]; entity: Entity };

export class Entities {
  constructor(private db: Db, private access: Access, private sources: Sources) {}

  async createWorkspace(actor: Actor, name: string) {
    return tx(this.db, async (c) => {
      const { rows } = await c.query('insert into workspaces (name, created_by) values ($1, $2) returning id, name', [name, actor.userId]);
      await c.query("insert into workspace_members values ($1, $2, 'owner')", [rows[0].id, actor.userId]);
      return rows[0] as { id: string; name: string };
    });
  }

  async addMember(actor: Actor, workspaceId: string, userId: string) {
    if ((await this.access.requireMember(actor, workspaceId)) !== 'owner') throw new AppError(403, 'forbidden', 'Only the workspace owner can add members');
    await this.db.query("insert into workspace_members values ($1, $2, 'member') on conflict do nothing", [workspaceId, userId]);
  }

  async create(
    actor: Actor,
    workspaceId: string,
    e: { type: EntityType; projectId?: string; level: Level; data: Record<string, unknown>; sourceIds: string[] },
  ): Promise<Entity> {
    await this.access.requireMember(actor, workspaceId);
    const data = ENTITY_SCHEMAS[e.type].parse(e.data);
    if (e.type === 'project') {
      if (e.projectId) throw new AppError(400, 'invalid_project', 'A project cannot belong to another project');
    } else if (e.projectId) {
      await this.access.authorize(actor, 'read', 'view', [await this.loadProject(workspaceId, e.projectId)]);
    }
    const level = await this.sources.inheritLevel(actor, workspaceId, e.sourceIds, e.level);
    return tx(this.db, async (c) => {
      const { rows } = await c.query(
        `with n as (select gen_random_uuid() as id)
         insert into entities (id, workspace_id, type, project_id, owner_id, origin_app, level, data, source_ids)
         select n.id, $1, $2, case when $2 = 'project' then n.id else $3::uuid end, $4, $5, $6, $7, $8::uuid[] from n returning *`,
        [workspaceId, e.type, e.projectId ?? null, actor.userId, actor.app, level, data, e.sourceIds],
      );
      await this.logChange(c, rows[0], data, actor);
      return map(rows[0]);
    });
  }

  /** Internal: the caller must authorize the result. */
  async load(workspaceId: string, id: string): Promise<Entity> {
    const { rows } = await this.db.query('select * from entities where workspace_id = $1 and id = $2', [workspaceId, id]);
    if (!rows[0]) throw notFound('Entity');
    return map(rows[0]);
  }

  async loadProject(workspaceId: string, id: string): Promise<Entity> {
    const e = await this.load(workspaceId, id);
    if (e.type !== 'project') throw notFound('Project');
    return e;
  }

  async get(actor: Actor, workspaceId: string, id: string): Promise<Entity> {
    await this.access.requireMember(actor, workspaceId);
    const e = await this.load(workspaceId, id);
    await this.access.authorize(actor, 'read', 'view', [e]);
    return e;
  }

  async list(actor: Actor, workspaceId: string, f: PageRequest & { type?: EntityType; projectId?: string }): Promise<Page<Entity>> {
    await this.access.requireMember(actor, workspaceId);
    const { rows } = await this.db.query(
      `select *, created_at::text as cursor_at from entities
        where workspace_id = $1 and ($2::text is null or type = $2) and ($3::uuid is null or project_id = $3)
          and ($4::timestamptz is null or (created_at, id) < ($4::timestamptz, $5::uuid))
        order by created_at desc, id desc limit $6`,
      [workspaceId, f.type ?? null, f.projectId ?? null, ...decodeCursor(f.cursor), f.limit + 1],
    );
    const page = slicePage(rows, f.limit);
    return { items: await this.access.filter(actor, 'view', page.rows.map(map), (e) => e), nextCursor: page.nextCursor };
  }

  async patch(actor: Actor, workspaceId: string, id: string, baseVersion: number, patch: Record<string, unknown>): Promise<PatchResult> {
    await this.access.requireMember(actor, workspaceId);
    const e = await this.load(workspaceId, id);
    await this.access.authorize(actor, 'write', 'view', [e]);
    const clean = parsePatch(e.type, patch);
    return tx(this.db, (c) => this.applyPatch(c, actor, e, baseVersion, clean));
  }

  /**
   * Different fields merge automatically. A field changed since baseVersion is stored as a conflict.
   * The caller has authorized the write and runs this in a transaction.
   */
  async applyPatch(c: PoolClient, actor: Actor, target: Entity, baseVersion: number, patch: Record<string, unknown>): Promise<PatchResult> {
    const { rows } = await c.query('select * from entities where id = $1 for update', [target.id]);
    if (!rows[0]) throw notFound('Entity');
    const current = map(rows[0]);
    if (baseVersion > current.version) throw new AppError(400, 'invalid_version', 'baseVersion is newer than the current version');

    const since = await c.query('select distinct jsonb_object_keys(patch) as k from entity_changes where entity_id = $1 and version > $2', [target.id, baseVersion]);
    const touched = new Set(since.rows.map((r) => r.k));
    const fields = Object.keys(patch).filter((k) => touched.has(k) && JSON.stringify(current.data[k]) !== JSON.stringify(patch[k]));
    if (fields.length) {
      const { rows: x } = await c.query(
        `insert into entity_conflicts (workspace_id, entity_id, base_version, current_version, fields, patch, user_id)
         values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [current.workspaceId, current.id, baseVersion, current.version, fields, patch, actor.userId],
      );
      return { ok: false, conflictId: x[0].id, fields, entity: current };
    }

    const { rows: updated } = await c.query(
      'update entities set data = data || $2::jsonb, version = version + 1, updated_at = now() where id = $1 returning *',
      [current.id, patch],
    );
    await this.logChange(c, updated[0], patch, actor);
    return { ok: true, entity: map(updated[0]) };
  }

  async listConflicts(actor: Actor, workspaceId: string, entityId: string) {
    await this.get(actor, workspaceId, entityId);
    const { rows } = await this.db.query(
      `select id, base_version as "baseVersion", current_version as "currentVersion", fields, patch, user_id as "userId", created_at as "createdAt"
         from entity_conflicts where entity_id = $1 and status = 'open' order by created_at`,
      [entityId],
    );
    return rows;
  }

  /** apply: write the conflicting values on top of the latest version. discard: drop them. */
  async resolveConflict(actor: Actor, workspaceId: string, conflictId: string, choice: 'apply' | 'discard'): Promise<Entity> {
    await this.access.requireMember(actor, workspaceId);
    const { rows } = await this.db.query('select entity_id from entity_conflicts where id = $1 and workspace_id = $2', [conflictId, workspaceId]);
    if (!rows[0]) throw notFound('Conflict');
    const e = await this.load(workspaceId, rows[0].entity_id);
    await this.access.authorize(actor, 'write', 'view', [e]);
    return tx(this.db, async (c) => {
      const { rows: locked } = await c.query('select version from entities where id = $1 for update', [e.id]);
      const { rows: x } = await c.query("update entity_conflicts set status = $2 where id = $1 and status = 'open' returning patch", [
        conflictId,
        choice === 'apply' ? 'applied' : 'discarded',
      ]);
      if (!x[0]) throw new AppError(409, 'already_resolved', 'This conflict has already been resolved');
      if (choice === 'discard') return map((await c.query('select * from entities where id = $1', [e.id])).rows[0]);
      const r = await this.applyPatch(c, actor, e, locked[0].version, x[0].patch);
      return r.entity;
    });
  }

  async relate(actor: Actor, workspaceId: string, fromId: string, type: string, toId: string) {
    await this.access.requireMember(actor, workspaceId);
    const [from, to] = [await this.load(workspaceId, fromId), await this.load(workspaceId, toId)];
    await this.access.authorize(actor, 'write', 'view', [from]);
    await this.access.authorize(actor, 'read', 'view', [to]);
    const { singleTarget, singleSource } = relationLimits(type, from.type, to.type);
    if (type === 'belongs_to' && from.projectId !== to.id) {
      throw new AppError(400, 'project_mismatch', 'Membership must match the entity project');
    }
    await tx(this.db, async (c) => {
      if (singleTarget || singleSource) {
        // Serialize competing inserts even when no edge exists yet. Lock in stable order.
        const ids = [...(singleTarget ? [from.id] : []), ...(singleSource ? [to.id] : [])];
        await c.query('select id from entities where id = any($1::uuid[]) order by id for update', [ids]);
        const conflict = await c.query(
          `select 1 from relations where workspace_id = $1 and type = $2
           and (($5 and from_id = $3 and to_id <> $4) or ($6 and to_id = $4 and from_id <> $3)) limit 1`,
          [workspaceId, type, from.id, to.id, singleTarget, singleSource],
        );
        if (conflict.rowCount) throw new AppError(409, 'relation_cardinality', 'Relation limit exceeded');
      }
      await c.query(
        'insert into relations (workspace_id, from_id, type, to_id, created_by) values ($1,$2,$3,$4,$5) on conflict do nothing',
        [workspaceId, from.id, type, to.id, actor.userId],
      );
    });
  }

  /** Returns only relations whose both ends are readable, so hidden entities stay hidden. */
  async relationsOf(actor: Actor, workspaceId: string, id: string) {
    await this.get(actor, workspaceId, id);
    const { rows } = await this.db.query(
      `select r.from_id, r.type as rel, r.to_id, e.* from relations r
         join entities e on e.id = case when r.from_id = $2 then r.to_id else r.from_id end
        where r.workspace_id = $1 and (r.from_id = $2 or r.to_id = $2) limit 200`,
      [workspaceId, id],
    );
    const visible = await this.access.filter(actor, 'view', rows, (r) => guard('entity', r));
    return visible.map((r) => ({ fromId: r.from_id as string, type: r.rel as string, toId: r.to_id as string }));
  }

  private async logChange(c: PoolClient, row: any, patch: object, actor: Actor & { app: App }) {
    await c.query('insert into entity_changes (entity_id, version, patch, user_id, app) values ($1,$2,$3,$4,$5)', [row.id, row.version, patch, actor.userId, actor.app]);
    await noteChange(c, { item: guard('entity', row), version: row.version });
  }
}
