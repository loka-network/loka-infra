import { AppError, notFound } from '../core/errors.ts';
import { maxLevel, type Actor, type Level } from '../core/types.ts';
import type { Db } from '../db/db.ts';
import { guard, type Access, type Guarded } from './access.ts';

export interface Source extends Guarded {
  content: string;
  externalId: string;
}
const map = (r: any): Source => ({ ...guard('source', r), content: r.content, externalId: r.external_id });

export class Sources {
  constructor(private db: Db, private access: Access) {}

  /** Stores text the user selected in an app. Submitting the same item again creates no duplicate. */
  async add(actor: Actor, project: Guarded, s: { externalId: string; content: string; level: Level; expiresAt?: Date }): Promise<Source> {
    await this.access.authorize(actor, 'read', 'view', [project]);
    const { rows } = await this.db.query(
      `insert into sources (workspace_id, project_id, owner_id, origin_app, external_id, level, content, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (workspace_id, origin_app, owner_id, external_id) do nothing returning *`,
      [project.workspaceId, project.id, actor.userId, actor.app, s.externalId, s.level, s.content, s.expiresAt ?? null],
    );
    if (rows[0]) return map(rows[0]);
    const { rows: old } = await this.db.query(
      'select * from sources where workspace_id = $1 and origin_app = $2 and owner_id = $3 and external_id = $4',
      [project.workspaceId, actor.app, actor.userId, s.externalId],
    );
    if (!old[0]) throw notFound('Source');
    if (old[0].content !== s.content || old[0].project_id !== project.id || old[0].level !== s.level)
      throw new AppError(409, 'source_exists', 'This externalId is already stored with different content. Use another externalId.');
    return map(old[0]);
  }

  /** Internal: filters by workspace only. The caller must authorize the result. */
  async load(workspaceId: string, ids: string[]): Promise<Source[]> {
    const unique = [...new Set(ids)];
    const { rows } = await this.db.query('select * from sources where workspace_id = $1 and id = any($2::uuid[]) order by created_at, id', [workspaceId, unique]);
    if (rows.length !== unique.length) throw notFound('Source');
    return rows.map(map);
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    const [s] = await this.load(workspaceId, [id]);
    await this.access.authorize(actor, 'write', 'view', [s!]);
    if (s!.ownerId !== actor.userId) throw new AppError(403, 'forbidden', 'You can only delete your own sources');
    await this.db.query('delete from sources where id = $1', [id]);
  }

  /** Checks that sources are readable and returns the minimum level for data derived from them. */
  async inheritLevel(actor: Actor, workspaceId: string, sourceIds: string[], requested: Level): Promise<Level> {
    if (!sourceIds.length) return requested;
    const sources = await this.load(workspaceId, sourceIds);
    await this.access.authorize(actor, 'read', 'view', sources);
    return maxLevel(requested, ...sources.map((s) => s.level));
  }
}
