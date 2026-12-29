# 接入指南

## 登录凭证

基建层不管理账号，只验证你们账号服务签发的 JWT（HS256，密钥为 `AUTH_JWT_SECRET`）：

```json
{ "sub": "用户的统一 id", "app": "lokachat", "exp": 1798761600 }
```

- 两个应用里同一个人的 `sub` **必须相同**，这是打通的前提。
- `app` 只能由各应用的后端写入，不能由浏览器决定，否则授权隔离会失效。
- 签名密钥只能放在服务器上。

## 使用客户端

```ts
import { LokaClient } from './src/client/index.ts';

const loka = new LokaClient('http://localhost:8787', () => getToken());
const ws = loka.workspace(workspaceId);
```

客户端目前随仓库提供，还没有发布成 npm 包。API 也没有开启跨域，现在应由各应用的后端调用。

## LokaChat 要做的事

```ts
// 1. 用户建立项目
const project = await ws.createEntity({ type: 'project', data: { name: 'A 项目' } });

// 2. 用户点"用这段聊天生成文档"时，只提交选中的片段
const source = await ws.addSource({ projectId: project.id, externalId: messageId, content: text });

// 3. 第一次使用时，弹窗征得同意后开通授权
await ws.grant({ projectId: project.id, toApp: 'lokaword', purposes: ['view', 'ai.draft'], maxLevel: 'L2' });
```

## LokaWord 要做的事

```ts
const doc = await ws.createEntity({ type: 'document', projectId, level: 'L2', data: { title: '方案' } });

const run = await ws.startRun({
  documentId: doc.id,
  sourceIds: [source.id],
  instruction: '写一份项目方案',
  idempotencyKey: crypto.randomUUID(), // 每次点击生成一个；网络重试时用同一个
});

const state = await ws.getRun(run.id); // 每隔一两秒查询，直到 succeeded 或 failed
await ws.decide(state.suggestion!.id, 'accept');
```

## 接口

所有路径以 `/v1/workspaces/:ws` 开头，另有 `POST /v1/workspaces` 用于新建工作区。

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/members` | 添加成员（仅所有者） |
| POST / GET | `/entities` | 新建 / 列出实体 |
| GET / PATCH | `/entities/:id` | 读取 / 修改，修改必须带 `baseVersion` |
| GET | `/entities/:id/conflicts` | 待处理的冲突 |
| POST | `/conflicts/:id/resolve` | `apply` 或 `discard` |
| POST | `/relations` | 建立关系 |
| GET | `/entities/:id/relations` | 查看关系 |
| POST | `/sources` | 保存用户选中的片段 |
| DELETE | `/sources/:id` | 删除片段 |
| POST / GET | `/grants` | 开通 / 查看授权 |
| DELETE | `/grants/:id` | 撤销授权 |
| POST / GET | `/memories` | 新增 / 列出记忆 |
| POST | `/memories/search` | 搜索记忆 |
| DELETE | `/memories/:id` | 彻底删除 |
| POST | `/runs` | 启动并行任务 |
| GET | `/runs/:id` | 查询进度和建议 |
| POST | `/suggestions/:id/decide` | `accept` 或 `reject` |

## 需要处理的错误

错误格式为 `{ "error": { "code", "message", "details" } }`。

| 状态 | code | 应用应该怎么做 |
|---|---|---|
| 401 | `unauthorized` | 重新获取凭证 |
| 403 | `forbidden`，原因 `no_grant` | 引导用户去数据所在的应用开通授权 |
| 409 | `conflict` | 展示两个版本，让用户选择 |
| 409 | `level_too_low` | 改用 L2 文档 |
