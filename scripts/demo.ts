import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LokaApiError, LokaClient } from '../src/client/index.ts';
import type { App } from '../src/core/types.ts';
import { createDb, migrate } from '../src/db/db.ts';
import { createApp, issueToken } from '../src/http/app.ts';
import { PostgresIndex } from '../src/modules/memory-index.ts';
import { stubModel } from '../src/runtime/model.ts';
import { InlineRunner } from '../src/runtime/runner.ts';
import { createDispatcher, createServices } from '../src/services.ts';
import { startLocalPg } from './local-pg.ts';

// Walks through the whole phase 1 flow on a temporary database, then cleans up.
const SECRET = 'demo-secret-demo-secret-demo-secret';
const dir = await mkdtemp(join(tmpdir(), 'loka-demo-'));
const pg = await startLocalPg(join(dir, 'pg'), false);
const db = createDb(pg.url);
await migrate(db);
const services = createServices(db, { index: new PostgresIndex(db), model: stubModel });
const dispatcher = createDispatcher(services, new InlineRunner(services.runs), { pollMs: 50 });
dispatcher.start();
const app = createApp(services, SECRET);
const as = (user: string, name: App) =>
  new LokaClient('http://demo', () => issueToken(SECRET, user, name), (async (u: any, i: any) => app.request(u, i)) as typeof fetch);
const say = (s: string) => console.log(`\n▶ ${s}`);

try {
  const chatClient = as('xiaoming', 'lokachat');
  const { id: ws } = await chatClient.createWorkspace('Demo workspace');
  const chat = chatClient.workspace(ws);
  const word = as('xiaoming', 'lokaword').workspace(ws);

  say('LokaChat: create a project, save a selected message and a memory');
  const project = await chat.createEntity({ type: 'project', data: { name: 'Project A', budget: 'USD 50,000' } });
  const src = await chat.addSource({ projectId: project.id, externalId: 'msg-1', content: 'Project A has a budget of USD 50,000. The proposal is due at the end of the month.' });
  await chat.remember({ projectId: project.id, content: 'The client wants the proposal to focus on data security', sourceIds: [src.id] });

  say('LokaWord: no grant yet, so reading the project must be denied');
  await word.getEntity(project.id).then(
    () => { throw new Error('Should not succeed'); },
    (e) => { if (!(e instanceof LokaApiError) || e.status !== 403) throw e; console.log(`  Denied: ${e.message} (${e.details.reason})`); },
  );

  say('LokaChat: the user grants access once and is not asked again');
  await chat.grant({ projectId: project.id, toApp: 'lokaword', purposes: ['view', 'ai.draft'], maxLevel: 'L2' });

  say('LokaWord: create a document and start 3 parallel steps');
  const doc = await word.createEntity({ type: 'document', projectId: project.id, level: 'L2', data: { title: 'Project A proposal' } });
  const run = await word.startRun({ documentId: doc.id, sourceIds: [src.id], instruction: 'Write a project proposal that focuses on data security', idempotencyKey: 'demo-1' });
  let state = await word.getRun(run.id);
  for (let i = 0; i < 200 && !['succeeded', 'failed'].includes(state.status); i++) {
    await new Promise((r) => setTimeout(r, 50));
    state = await word.getRun(run.id);
  }
  if (!state.suggestion) throw new Error(`The run did not succeed: ${state.status} ${state.errorCode}`);
  console.log(`  Finished steps: ${state.finishedSteps.join(', ')}\n\n${state.suggestion.content}`);

  say('LokaWord: the user accepts the suggestion and it is written to the document');
  const saved = await word.decide(state.suggestion.id, 'accept');
  console.log(`  Document version ${doc.version} → ${saved!.version}`);

  say('Audit: who read what, and why (never the content)');
  const { rows } = await db.query('select app, actor_kind, purpose, resource_kind, allowed, reason, count(*)::int as n from access_log group by 1,2,3,4,5,6 order by 1,2,3,4,5');
  console.table(rows);
} finally {
  await dispatcher.stop();
  await db.end();
  await pg.stop();
  await rm(dir, { recursive: true, force: true });
}
