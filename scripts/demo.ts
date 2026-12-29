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

// 用临时数据库完整演示第一期流程，跑完即清理。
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
  const { id: ws } = await chatClient.createWorkspace('演示工作区');
  const chat = chatClient.workspace(ws);
  const word = as('xiaoming', 'lokaword').workspace(ws);

  say('LokaChat：建立项目，保存选中的聊天和一条记忆');
  const project = await chat.createEntity({ type: 'project', data: { name: 'A 项目', budget: '50 万' } });
  const src = await chat.addSource({ projectId: project.id, externalId: 'msg-1', content: 'A 项目预算 50 万，月底交方案。' });
  await chat.remember({ projectId: project.id, content: '客户希望方案突出数据安全', sourceIds: [src.id] });

  say('LokaWord：还没有授权，读取项目应被拒绝');
  await word.getEntity(project.id).then(
    () => { throw new Error('不应成功'); },
    (e) => { if (!(e instanceof LokaApiError) || e.status !== 403) throw e; console.log(`  被拒绝：${e.message}（${e.details.reason}）`); },
  );

  say('LokaChat：用户开启一次授权，之后不再询问');
  await chat.grant({ projectId: project.id, toApp: 'lokaword', purposes: ['view', 'ai.draft'], maxLevel: 'L2' });

  say('LokaWord：建立文档，启动 3 个并行步骤');
  const doc = await word.createEntity({ type: 'document', projectId: project.id, level: 'L2', data: { title: 'A 项目方案' } });
  const run = await word.startRun({ documentId: doc.id, sourceIds: [src.id], instruction: '写一份突出数据安全的项目方案', idempotencyKey: 'demo-1' });
  let state = await word.getRun(run.id);
  for (let i = 0; i < 200 && !['succeeded', 'failed'].includes(state.status); i++) {
    await new Promise((r) => setTimeout(r, 50));
    state = await word.getRun(run.id);
  }
  if (!state.suggestion) throw new Error(`任务没有成功：${state.status} ${state.errorCode}`);
  console.log(`  完成步骤：${state.finishedSteps.join('、')}\n\n${state.suggestion.content}`);

  say('LokaWord：用户接受建议，写入文档');
  const saved = await word.decide(state.suggestion.id, 'accept');
  console.log(`  文档版本 ${doc.version} → ${saved!.version}`);

  say('审计：谁因什么读了什么（不含正文）');
  const { rows } = await db.query('select app, actor_kind, purpose, resource_kind, allowed, reason, count(*)::int as n from access_log group by 1,2,3,4,5,6 order by 1,2,3,4,5');
  console.table(rows);
} finally {
  await dispatcher.stop();
  await db.end();
  await pg.stop();
  await rm(dir, { recursive: true, force: true });
}
