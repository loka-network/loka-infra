import type { Config } from '../core/config.ts';
import type { Db } from '../db/db.ts';

export interface IndexedMemory {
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
  upsert(m: IndexedMemory): Promise<void>;
  remove(id: string): Promise<void>;
  search(q: { workspaceId: string; projectId: string; query: string; limit: number }): Promise<string[]>;
  close(): Promise<void>;
}

const STOP = new Set('the and for with that this from are was has have not but you your our its their will'.split(' '));
/** Words for most languages, character pairs for Chinese and Japanese, which do not put spaces between words. */
export function terms(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w)) for (let i = 0; i < Math.max(1, w.length - 1); i++) out.add(w.slice(i, i + 2));
    else if (w.length > 1 && !STOP.has(w)) out.add(w);
  }
  return out;
}

/** Keyword matching without a model, for development. Looks at the latest 1000 memories only. */
export class PostgresIndex implements MemoryIndex {
  constructor(private db: Db) {}
  async upsert() {}
  async remove() {}
  async close() {}
  async search(q: { workspaceId: string; projectId: string; query: string; limit: number }) {
    const { rows } = await this.db.query(
      'select id, content from memories where workspace_id = $1 and project_id = $2 order by created_at desc limit 1000',
      [q.workspaceId, q.projectId],
    );
    const want = terms(q.query);
    return rows
      .map((r) => ({ id: r.id as string, score: [...terms(r.content)].filter((t) => want.has(t)).length }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, q.limit)
      .map((r) => r.id);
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
