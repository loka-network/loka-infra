import type { Config } from './core/config.ts';
import type { Db } from './db/db.ts';
import { Dispatcher, type DispatcherOptions } from './db/outbox.ts';
import { Access } from './modules/access.ts';
import { Account } from './modules/account.ts';
import { Candidates } from './modules/candidates.ts';
import { Entities } from './modules/entities.ts';
import { Maintenance } from './modules/maintenance.ts';
import { Memories } from './modules/memories.ts';
import { createMem0Index, PostgresIndex, type MemoryIndex } from './modules/memory-index.ts';
import { Runs } from './modules/runs.ts';
import { Sources } from './modules/sources.ts';
import type { Limits } from './modules/usage.ts';
import { createModel, type Model } from './runtime/model.ts';
import { InlineRunner, type TaskRunner } from './runtime/runner.ts';

export function createServices(db: Db, o: { index: MemoryIndex; model: Model; limits?: Partial<Limits> }) {
  const access = new Access(db);
  const sources = new Sources(db, access);
  const entities = new Entities(db, access, sources);
  const memories = new Memories(db, access, sources, o.index);
  const limits = { run: 50, extraction: 200, ...o.limits };
  const runs = new Runs(db, access, entities, sources, memories, o.model, limits);
  const candidates = new Candidates(db, access, sources, memories, o.model, limits);
  const account = new Account(db, memories);
  const maintenance = new Maintenance(db, memories);
  return { db, access, sources, entities, memories, candidates, runs, account, maintenance, closeIndex: () => o.index.close() };
}
export type Services = ReturnType<typeof createServices>;

export async function servicesFromConfig(c: Config, db: Db): Promise<Services> {
  const index = c.MEMORY_INDEX === 'mem0' ? await createMem0Index(c) : new PostgresIndex(db);
  return createServices(db, { index, model: createModel(c), limits: { run: c.DAILY_RUN_LIMIT, extraction: c.DAILY_EXTRACTION_LIMIT } });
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
      if (j.topic === 'memory.extract') return s.candidates.extract(j.payload.sourceId);
      throw new Error(`Unknown job topic ${j.topic}`);
    },
    onDead: async (j) => {
      if (j.topic === 'run.requested') await s.runs.fail(j.payload.runId, 'retries_exhausted');
      if (j.topic === 'memory.extract') await s.candidates.fail(j.payload.sourceId, 'retries_exhausted');
    },
    ...o,
  });
}
