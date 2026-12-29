import type { Actor } from '../core/types.ts';
import { tx, type Db } from '../db/db.ts';
import type { Memories } from './memories.ts';

/**
 * Export and erasure cover only the app named in the token. Otherwise either would
 * let one app read or destroy another app's data without a grant.
 */
export class Account {
  constructor(private db: Db, private memories: Memories) {}

  async export(actor: Actor) {
    const own = async (sql: string) => (await this.db.query(sql, [actor.userId, actor.app])).rows;
    const cols = 'id, workspace_id, project_id, level, created_at';
    return {
      userId: actor.userId,
      app: actor.app,
      exportedAt: new Date().toISOString(),
      entities: await own(`select ${cols}, type, data, version from entities where owner_id = $1 and origin_app = $2 order by created_at`),
      sources: await own(`select ${cols}, external_id, content from sources where owner_id = $1 and origin_app = $2 order by created_at`),
      memories: await own(`select ${cols}, content, supersedes from memories where owner_id = $1 and origin_app = $2 order by created_at`),
      memoryCandidates: await own(`select ${cols}, content, status from memory_candidates where owner_id = $1 and origin_app = $2 order by created_at`),
      runs: await own('select id, workspace_id, document_id, instruction, status, created_at from runs where user_id = $1 and app = $2 order by created_at'),
      devices: await own('select pubkey, label, created_at from devices where user_id = $1 and app = $2 order by created_at'),
      grants: await own('select id, workspace_id, project_id, from_app, to_app, purposes, max_level, expires_at, revoked_at from grants where user_id = $1 and from_app = $2 order by created_at'),
    };
  }

  /**
   * Physically deletes private content. Items shared with a workspace (L0/L1) stay,
   * because colleagues rely on them. The audit log stays too: it holds ids, not content.
   */
  async erase(actor: Actor) {
    const who = [actor.userId, actor.app];
    return tx(this.db, async (c) => {
      const del = async (sql: string) => (await c.query(sql, who)).rowCount ?? 0;
      const { rows } = await c.query('select id from memories where owner_id = $1 and origin_app = $2', who);
      const memories = await this.memories.deleteChains(c, rows.map((r) => r.id));
      return {
        memories,
        runs: await del('delete from runs where user_id = $1 and app = $2'),
        sources: await del('delete from sources where owner_id = $1 and origin_app = $2'),
        conflicts: await del('delete from entity_conflicts x using entities e where e.id = x.entity_id and x.user_id = $1 and e.origin_app = $2'),
        devices: await del('delete from devices where user_id = $1 and app = $2'),
        grants: await del('delete from grants where user_id = $1 and (from_app = $2 or to_app = $2)'),
        entities:
          (await del("delete from entities where owner_id = $1 and origin_app = $2 and level = 'L2' and type <> 'project'")) +
          // A private project that still holds another app's items is kept until those are erased as well
          (await del(
            `delete from entities p where p.owner_id = $1 and p.origin_app = $2 and p.level = 'L2' and p.type = 'project'
               and not exists (select 1 from entities e where e.project_id = p.id and e.id <> p.id)
               and not exists (select 1 from sources s where s.project_id = p.id)
               and not exists (select 1 from memories m where m.project_id = p.id)`,
          )),
      };
    });
  }
}
