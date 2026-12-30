import { deployment, type Deployment } from './modules/control.ts';
import { Costs } from './modules/costs.ts';
import { readFile } from 'node:fs/promises';
import { Workflows } from './runtime/workflows.ts';
import type { Config } from './core/config.ts';
import type { Db } from './db/db.ts';
import { Dispatcher, type DispatcherOptions } from './db/outbox.ts';
import { Access } from './modules/access.ts';
import { Account } from './modules/account.ts';
import { Candidates } from './modules/candidates.ts';
import { Devices, type NostrIdentity } from './modules/devices.ts';
import { Entities } from './modules/entities.ts';
import { Maintenance } from './modules/maintenance.ts';
import { Memories } from './modules/memories.ts';
import { createMem0Index, PostgresIndex, VectorIndex, type MemoryIndex } from './modules/memory-index.ts';
import { PartnerTasks } from './modules/partner-tasks.ts';
import { Runs } from './modules/runs.ts';
import { Sources } from './modules/sources.ts';
import type { Limits } from './modules/usage.ts';
import { getPublicKey } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import { Relays } from './nostr/relays.ts';
import { createModel, type Model } from './runtime/model.ts';
import { InlineRunner, type TaskRunner } from './runtime/runner.ts';

export function createServices(db: Db, o: { control?: { deployment: Deployment; admin?: string }; costs?: Costs; twin?: import('./http/twin.ts').Settings; workflows?: Workflows; index: MemoryIndex; model: Model; limits?: Partial<Limits>; nostr?: NostrIdentity }) {
  const access = new Access(db);
  const sources = new Sources(db, access);
  const entities = new Entities(db, access, sources);
  const memories = new Memories(db, access, sources, o.index);
  const limits = { run: 50, extraction: 200, partner_task: 100, ...o.limits };
  const runs = new Runs(db, access, entities, sources, memories, o.workflows ?? new Workflows(o.model), limits);
  const candidates = new Candidates(db, access, sources, memories, o.model, limits);
  const devices = new Devices(db, access, o.nostr);
  const partnerTasks = new PartnerTasks(db, o.model, limits, o.nostr);
  const account = new Account(db, memories);
  const maintenance = new Maintenance(db, memories);
  return { control: o.control, costs: o.costs ?? new Costs(db), twin: o.twin, db, access, sources, entities, memories, candidates, runs, account, maintenance, devices, partnerTasks, nostr: o.nostr, closeIndex: () => o.index.close() };
}
export type Services = ReturnType<typeof createServices>;

export function nostrFromConfig(c: Config): NostrIdentity | undefined {
  if (!c.NOSTR_RELAYS.length) return undefined;
  const secretKey = hexToBytes(c.NOSTR_SECRET_KEY!);
  return { secretKey, pubkey: getPublicKey(secretKey), relays: c.NOSTR_RELAYS, partners: c.NOSTR_PARTNERS };
}

export async function servicesFromConfig(c: Config, db: Db): Promise<Services> {
  const costs = new Costs(db, c.MODEL_DAILY_BUDGET_MICROS, c.MODEL_CALL_RESERVE_MICROS);
  const metered = { ...c, costs };
  const model = createModel(metered);
  const workflows = new Workflows(model, c.WORKFLOW_FILE ? JSON.parse(await readFile(c.WORKFLOW_FILE, 'utf8')) : {});
  if (c.MEMORY_INDEX === 'pgvector') await db.query('select memory_id, embedding::vector from memory_vectors limit 0');
  const index = c.MEMORY_INDEX === 'mem0' ? await createMem0Index(c)
    : c.MEMORY_INDEX === 'pgvector' ? new VectorIndex(db, metered) : new PostgresIndex(db);
  const control = c.CONTROL_PLANE === '1' ? { deployment: deployment(c), admin: c.CONTROL_ADMIN_TOKEN } : undefined;
  return createServices(db, { control, costs, twin: { reviewModel: c.TWIN_MEMORY_REVIEW === '1' ? model : undefined, TWIN_GATEWAY_URL: c.TWIN_GATEWAY_URL, TWIN_CHAT_KEY: c.TWIN_CHAT_KEY, TWIN_WORLD_KEY: c.TWIN_WORLD_KEY }, index, model, workflows, limits: { run: c.DAILY_RUN_LIMIT, extraction: c.DAILY_EXTRACTION_LIMIT, partner_task: c.DAILY_PARTNER_TASK_LIMIT }, nostr: nostrFromConfig(c) });
}

export async function runnerFromConfig(c: Config, s: Services): Promise<TaskRunner> {
  if (c.TASK_RUNNER === 'inline') return new InlineRunner(s.runs);
  const { createHatchetRunner } = await import('./runtime/hatchet.ts');
  return createHatchetRunner(s.runs);
}

/** Everything a worker does in the background: jobs, sending to relays, and receiving partner tasks. */
export function createDispatcher(s: Services, runner: TaskRunner, o: Partial<DispatcherOptions> = {}) {
  const relays = s.nostr && new Relays(s.nostr.relays, s.nostr.secretKey);
  const main = new Dispatcher(s.db, {
    handle: async (j) => {
      if (j.topic === 'run.requested') return runner.launch(j.payload.runId);
      if (j.topic === 'memory.sync') return s.memories.sync(j.payload.memoryId);
      if (j.topic === 'memory.extract') return s.candidates.extract(j.payload.sourceId);
      if (j.topic === 'nostr.notify') return s.devices.notify(j.payload);
      if (j.topic === 'partner.task') return s.partnerTasks.run(j.payload.partner, j.payload.taskId);
      throw new Error(`Unknown job topic ${j.topic}`);
    },
    onDead: async (j) => {
      if (j.topic === 'run.requested') await s.runs.fail(j.payload.runId, 'retries_exhausted');
      if (j.topic === 'memory.extract') await s.candidates.fail(j.payload.sourceId, 'retries_exhausted');
      if (j.topic === 'partner.task') await s.partnerTasks.fail(j.payload.partner, j.payload.taskId, 'retries_exhausted');
    },
    ...o,
  });
  // Runs even when Nostr is off, so events left over from an earlier configuration are cleared
  const publish = new Dispatcher(s.db, { ...o, lane: 'publish', concurrency: 10, handle: async (j) => relays?.publish(j.payload.event), onDead: undefined });
  return {
    start() {
      main.start();
      publish.start();
      if (s.nostr?.partners.length) relays!.listen((m) => s.partnerTasks.receive(m));
    },
    async stop() {
      await Promise.all([main.stop(), publish.stop()]);
      await relays?.close();
    },
  };
}
