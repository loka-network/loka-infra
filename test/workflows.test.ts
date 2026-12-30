import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { AgentRuntime, defaultTools } from '../src/runtime/agents.ts';
import { Workflows } from '../src/runtime/workflows.ts';
import { InlineRunner } from '../src/runtime/runner.ts';
import { stubModel } from '../src/runtime/model.ts';
import { loadConfig } from '../src/core/config.ts';
import { servicesFromConfig } from '../src/services.ts';
import { setup, errorOf, SECRET } from './helpers.ts';

const node = (id: string, ...dependsOn: string[]) => ({ id, agent: 'editor', dependsOn });
const custom = (steps: object[]) => ({ workflows: [{ id: 'custom', version: 1, output: 'end', steps }] });
it('rejects invalid graphs, unregistered agents and undeclared capabilities before dispatch', () => {
  for (const steps of [
    [node('end'), node('end')], [node('end', 'missing')], [node('end', 'end')],
    [node('a', 'end'), node('end', 'a')], [node('orphan'), node('end')],
    [node('start'), node('end', 'start', 'start')], [node('wrong-output')],
    [{ ...node('end'), agent: 'missing' }], [{ ...node('end'), tools: ['project-memory'] }],
    [node('mark-failed'), node('end', 'mark-failed')],
  ]) expect(() => new Workflows(stubModel, custom(steps))).toThrow();
  expect(() => new Workflows(stubModel, { agents: [{ id: 'a', role: 'x', tools: ['shell'] }] })).toThrow(/Unknown tool/);
});

it('passes only explicitly selected tools and direct parent results to an agent', async () => {
  const sources = vi.fn(async () => []);
  const context = { sources, memories: async () => [] };
  const tools = defaultTools().register('calendar', async () => [{ label: 'Date', text: 'Monday' }]);
  const runtime = new AgentRuntime(stubModel, tools, [{ id: 'scheduler', role: 'schedule', tools: ['calendar'] }]);
  const request = { app: 'lokachat' as const, instruction: 'plan', parents: [{ label: 'Input', text: 'Meeting' }], context };
  const result = await runtime.execute('scheduler', { ...request, tools: ['calendar'] });
  expect(result).toContain('Meeting');
  expect(result).toContain('Monday');
  await expect(runtime.execute('scheduler', { ...request, tools: ['selected-sources'] })).rejects.toMatchObject({ code: 'tool_denied' });
  expect(sources).not.toHaveBeenCalled();
  expect(() => tools.register('calendar', sources)).toThrow(/Duplicate/);
});

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => void (t = await setup()));
afterAll(() => t.db.end());

async function begin() {
  const s = await t.scene();
  await s.grant();
  const doc = await s.document();
  const req = { workflowId: 'reviewed-document', documentId: doc.id, instruction: 'Prepare a brief',
    sourceIds: [s.source.id], idempotencyKey: 'review' };
  return { ...s, req };
}

it('discovers plans for members, executes a multi-layer DAG and keeps one suggestion', async () => {
  const { word, ws, req } = await begin();
  expect((await word.listWorkflows()).items.map((w) => w.id)).toEqual(['draft-document', 'reviewed-document']);
  expect((await errorOf(t.client('outside', 'lokaword').workspace(ws).listWorkflows())).status).toBe(404);
  expect((await errorOf(word.startRun({ ...req, workflowId: 'missing' }))).code).toBe('unknown_workflow');
  const run = await word.startRun(req);
  expect(run.workflowVersion).toBe(1);
  expect((await errorOf(word.startRun({ ...req, workflowId: 'draft-document' }))).code).toBe('idempotency_key_reused');
  const { runs } = t.services;
  await expect(runs.executeStep(run.id, 'review')).rejects.toThrow(/Dependency/);
  const runner = new InlineRunner(runs);
  await runner.launch(run.id);
  await runner.launch(run.id);
  const result = await word.getRun(run.id);
  expect(result.finishedSteps.slice(-2)).toEqual(['draft', 'review']);
  expect(result.suggestion?.content).toContain('Secret budget');
  expect(result.status).toBe('succeeded');
});

it('fails closed if the worker definition differs from the pinned definition', async () => {
  const { word, req } = await begin();
  const run = await word.startRun(req);
  await t.db.query("update runs set workflow_digest = 'different' where id = $1", [run.id]);
  await new InlineRunner(t.services.runs).launch(run.id);
  expect(await word.getRun(run.id)).toMatchObject({ errorCode: 'workflow_changed', finishedSteps: [], suggestion: null });
});

it('loads a custom one-step workflow without changing the runner', async () => {
  const { ws, word, req } = await begin();
  const service = await servicesFromConfig(loadConfig({
    DATABASE_URL: t.url, AUTH_JWT_SECRET: SECRET, WORKFLOW_FILE: resolve('examples/workflows.json'),
  }), t.db);
  const run = await service.runs.start({ userId: 'ming', kind: 'human', app: 'lokaword' }, ws, { ...req, workflowId: 'project-brief' });
  await new InlineRunner(service.runs).launch(run.id);
  const result = await word.getRun(run.id);
  expect(result.finishedSteps).toEqual(['brief']);
  expect(result.suggestion?.content).toContain('Secret budget');
});

it('withholds a single-step suggestion when the grant is revoked during generation', async () => {
  const { chat, word, ws, project, source, document, grant } = await t.scene();
  const g = await grant();
  const doc = await document();
  const model = { ...stubModel, generate: async () => {
    await chat.revokeGrant(g.id);
    return 'Restricted text';
  } };
  const { createServices } = await import('../src/services.ts');
  const { PostgresIndex } = await import('../src/modules/memory-index.ts');
  const workflows = new Workflows(model, custom([{ id: 'end', agent: 'analyst', tools: ['selected-sources'] }]));
  const { runs } = createServices(t.db, { model, workflows, index: new PostgresIndex(t.db) });
  const run = await runs.start({ userId: 'ming', app: 'lokaword', kind: 'human' }, ws, {
    workflowId: 'custom', documentId: doc.id, instruction: 'Summarize', sourceIds: [source.id], idempotencyKey: project.id,
  });
  await new InlineRunner(runs).launch(run.id);
  expect(await word.getRun(run.id)).toMatchObject({ status: 'failed', errorCode: 'forbidden', suggestion: null });
});
