import type { App } from '../core/types.ts';
import type { Config } from '../core/config.ts';
import type { Db, Queryable } from '../db/db.ts';

export { terms } from './recall.ts';
import { bm25, CJK, fuse, terms } from './recall.ts';
import { embed } from '../runtime/gateway.ts';

export interface IndexedMemory {
  app?: App;
  id: string;
  workspaceId: string;
  projectId: string;
  ownerId: string;
  content: string;
}

/**
 * The index only proposes ids and can be rebuilt at any time.
 * The memories table is the source of truth, including for access decisions.
 */
export interface MemoryIndex {
  prepare?(content: string, app: App): Promise<string>;
  upsert(m: IndexedMemory, c?: Queryable, prepared?: string): Promise<void>;
  remove(id: string, c?: Queryable): Promise<void>;
  search(q: { app?: App; workspaceId: string; projectId: string; query: string; limit: number }): Promise<string[]>;
  close(): Promise<void>;
}

type Search = Parameters<MemoryIndex['search']>[0];
export const LIVE_MEMORY = 'not exists (select 1 from memories n where n.supersedes = m.id) and (m.expires_at is null or m.expires_at > now())';

export class PostgresIndex implements MemoryIndex {
  constructor(protected db: Db) {}
  async upsert(_m: IndexedMemory, _c?: Queryable) {}
  async remove(_id: string, _c?: Queryable) {}
  async close() {}
  async search(q: Search) {
    const words = terms(q.query);
    if (!words.size) return [];
    // Terms contain only letters and digits. Match across all ages before reranking.
    const cjk = [...words].filter((w) => CJK.test(w)).map((w) => '%' + w + '%');
    const { rows } = await this.db.query(
      `with query as (select to_tsquery('simple', $3) as ts)
       select m.id, m.content from memories m cross join query
       where m.workspace_id = $1 and m.project_id = $2 and ${LIVE_MEMORY}
       and (to_tsvector('simple', m.content) @@ ts or lower(m.content) like any($4::text[]))
       order by ts_rank(to_tsvector('simple', m.content), ts) desc, m.id limit $5`,
      [q.workspaceId, q.projectId, [...words].join(' | '), cjk, Math.max(256, q.limit * 4)],
    );
    return bm25(words, rows).slice(0, q.limit);
  }
}

export class VectorIndex extends PostgresIndex {
  constructor(db: Db, private config: Config) { super(db); }

  prepare(content: string, app: App) { return embed(this.config, content, app); }

  async upsert(m: IndexedMemory, c: Queryable = this.db, prepared?: string) {
    const vector = prepared ?? await embed(this.config, m.content, m.app);
    await c.query(
      `insert into memory_vectors (memory_id, model, embedding)
       select m.id, $2, $3::vector from memories m where m.id = $1 and ${LIVE_MEMORY}
       on conflict (memory_id) do update set model = excluded.model, embedding = excluded.embedding`,
      [m.id, this.config.EMBEDDING_MODEL, vector],
    );
  }

  async remove(id: string, c: Queryable = this.db) {
    await c.query('delete from memory_vectors where memory_id = $1', [id]);
  }

  async search(q: Search) {
    const limit = Math.max(24, q.limit);
    const lexical = await super.search({ ...q, limit });
    let vector: string;
    try {
      vector = await embed(this.config, q.query, q.app);
    } catch {
      console.warn('Embedding unavailable; using lexical memory search');
      return lexical.slice(0, q.limit);
    }
    const { rows } = await this.db.query(
      `select m.id from memory_vectors v join memories m on m.id = v.memory_id
       where m.workspace_id = $1 and m.project_id = $2 and v.model = $3 and ${LIVE_MEMORY}
         and case when vector_dims(v.embedding) = $4 then (v.embedding <=> $5::vector) <= 1 - $7::float8 else false end
       order by v.embedding <=> $5::vector, m.id limit $6`,
      [q.workspaceId, q.projectId, this.config.EMBEDDING_MODEL, this.config.EMBEDDING_DIMS, vector, limit, this.config.MEMORY_MIN_SIMILARITY],
    );
    return fuse(q.limit, lexical, rows.map((r) => r.id));
  }
}

/** Mem0 open source with pgvector. agentId holds the workspace, runId our memory id for exact deletion. */
export async function createMem0Index(c: Config): Promise<MemoryIndex> {
  process.env.MEM0_TELEMETRY = 'false'; // telemetry must be off before Mem0 is loaded
  const { Memory } = await import('mem0ai/oss');
  const model = { apiKey: c.MODEL_API_KEY!, baseURL: c.MODEL_BASE_URL! };
  const mem = new Memory({
    disableHistory: true, // the history store would keep another plaintext copy
    llm: { provider: 'openai', config: { ...model, model: c.MODEL_NAME! } },
    embedder: { provider: 'openai', config: { ...model, model: c.EMBEDDING_MODEL!, embeddingDims: c.EMBEDDING_DIMS! } },
    vectorStore: {
      provider: 'pgvector',
      config: { connectionString: c.DATABASE_URL, collectionName: 'mem0_memories', embeddingModelDims: c.EMBEDDING_DIMS!, dimension: c.EMBEDDING_DIMS! },
    },
  });
  const remove = async (id: string) => void (await mem.deleteAll({ runId: id }));
  return {
    remove,
    async close() {
      // 3.3.1 has no public close(); later versions do. Without it, end its two connections directly
      const m = mem as any;
      if (m.close) return m.close();
      await Promise.all([m.vectorStore, m._entityStore].map((s) => s?.client?.end()));
    },
    async upsert(m) {
      await remove(m.id);
      // infer:false indexes text as is, so Mem0 never rewrites or merges a user's memories
      await mem.add(m.content, { userId: m.ownerId, agentId: m.workspaceId, runId: m.id, metadata: { loka_project: m.projectId }, infer: false });
    },
    async search(q) {
      const r = await mem.search(q.query, { topK: q.limit, threshold: 0, filters: { agent_id: q.workspaceId, loka_project: q.projectId } });
      return r.results.map((x: any) => x.runId ?? x.run_id ?? x.metadata?.run_id).filter(Boolean);
    },
  };
}
