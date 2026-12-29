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
 * 索引只负责"找到候选 id"，可以随时重建。
 * memories 表才是唯一事实来源，权限也只以它为准。
 */
export interface MemoryIndex {
  upsert(m: IndexedMemory): Promise<void>;
  remove(id: string): Promise<void>;
  search(q: { workspaceId: string; projectId: string; query: string; limit: number }): Promise<string[]>;
  close(): Promise<void>;
}

const bigrams = (s: string) => {
  const t = s.toLowerCase().replace(/[\s\p{P}]+/gu, '');
  return new Set(t.length < 2 ? [t] : Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2)));
};

/** 不需要模型的关键词匹配，供本地开发使用；只看最近 1000 条。 */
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
    const want = bigrams(q.query);
    return rows
      .map((r) => ({ id: r.id as string, score: [...bigrams(r.content)].filter((b) => want.has(b)).length }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, q.limit)
      .map((r) => r.id);
  }
}

/** Mem0 开源版 + pgvector。agentId 存工作区，runId 存我们的记忆 id，便于精确删除。 */
export async function createMem0Index(c: Config): Promise<MemoryIndex> {
  process.env.MEM0_TELEMETRY = 'false'; // 必须在加载 Mem0 之前关闭遥测
  const { Memory } = await import('mem0ai/oss');
  const model = { apiKey: c.MODEL_API_KEY!, baseURL: c.MODEL_BASE_URL! };
  const mem = new Memory({
    disableHistory: true, // 历史库会另存一份明文，这里不需要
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
      // 3.3.1 没有公开的 close()，之后的版本才有；没有时直接关闭它持有的两个连接
      const m = mem as any;
      if (m.close) return m.close();
      await Promise.all([m.vectorStore, m._entityStore].map((s) => s?.client?.end()));
    },
    async upsert(m) {
      await remove(m.id);
      // infer:false 表示原样索引，不让 Mem0 改写或合并用户的记忆
      await mem.add(m.content, { userId: m.ownerId, agentId: m.workspaceId, runId: m.id, metadata: { loka_project: m.projectId }, infer: false });
    },
    async search(q) {
      const r = await mem.search(q.query, { topK: q.limit, threshold: 0, filters: { agent_id: q.workspaceId, loka_project: q.projectId } });
      return r.results.map((x: any) => x.runId ?? x.run_id ?? x.metadata?.run_id).filter(Boolean);
    },
  };
}
