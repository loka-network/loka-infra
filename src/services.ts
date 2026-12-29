import type { Config } from './core/config.ts';
import type { Db } from './db/db.ts';
import { Dispatcher, type DispatcherOptions } from './db/outbox.ts';
import { Access } from './modules/access.ts';
import { Entities } from './modules/entities.ts';
import { Memories } from './modules/memories.ts';
import { createMem0Index, PostgresIndex, type MemoryIndex } from './modules/memory-index.ts';
import { Runs } from './modules/runs.ts';
import { Sources } from './modules/sources.ts';
import { createModel, type Model } from './runtime/model.ts';
import { InlineRunner, type TaskRunner } from './runtime/runner.ts';

export function createServices(db: Db, o: { index: MemoryIndex; model: Model }) {
  const access = new Access(db);
  const sources = new Sources(db, access);
  const entities = new Entities(db, access, sources);
  const memories = new Memories(db, access, sources, o.index);
  const runs = new Runs(db, access, entities, sources, memories, o.model);
  return { db, access, sources, entities, memories, runs, closeIndex: () => o.index.close() };
}
export type Services = ReturnType<typeof createServices>;

export async function servicesFromConfig(c: Config, db: Db): Promise<Services> {
  const index = c.MEMORY_INDEX === 'mem0' ? await createMem0Index(c) : new PostgresIndex(db);
  return createServices(db, { index, model: createModel(c) });
}

export async function runnerFromConfig(c: Config, s: Services): Promise<TaskRunner> {
  if (c.TASK_RUNNER === 'inline') return new InlineRunner(s.runs);
  const { createHatchetRunner } = await import('./runtime/hatchet.ts');
  return createHatchetRunner(s.runs);
}

export function createDispatcher(s: Services, runner: TaskRunner, o: Partial<DispatcherOptions> = {}) {
  return new Dispatcher(s.db, {
    handle: async (j) => {
      if (j.topic === 'run.requested') return runner.launch(j.payload.runId);
      if (j.topic === 'memory.sync') return s.memories.sync(j.payload.memoryId);
      throw new Error(`未知任务类型 ${j.topic}`);
    },
    onDead: async (j) => {
      if (j.topic === 'run.requested') await s.runs.fail(j.payload.runId, 'retries_exhausted');
    },
    ...o,
  });
}
