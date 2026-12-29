# Loka 基建层

让 LokaChat、LokaWord 和之后的 App，在用户授权下共享项目、文档和记忆，并让多个 Agent 并行干活。

> **状态：第一期框架。** 主流程可以在本机跑通，但还没有接入真实产品，也不能直接上生产。见[上线前必须完成](docs/roadmap.md#上线前必须完成)。

## 五分钟跑起来

需要 Node.js 22.12 以上，不需要 Docker。

```bash
npm install
npm run demo
```

`demo` 会用临时数据库完整走一遍：LokaChat 保存聊天片段 → 未授权时 LokaWord 被拒绝 → 用户授权一次 → 3 个步骤并行生成文档 → 用户接受建议。

启动本地服务：

```bash
npm run dev                          # 数据库、API、worker 一起启动，地址 http://localhost:8787
npm run token -- ming lokachat       # 生成一个开发用的登录凭证
```

默认使用 stub 模型，**不会调用真实 AI**，输出只是把材料按格式拼起来。接入真实模型见 [.env.example](.env.example)。

## 整体结构

```text
LokaChat ─┐
LokaWord ─┼─→ API ─→ 授权检查 ─→ 本体 / 记忆 / 片段 ─→ Postgres
App ──────┘                                              │ 同一事务写入 outbox
                                                         ▼
                                     worker ─→ 并行任务（进程内 或 Hatchet）
                                            └→ 记忆索引（关键词 或 Mem0）
```

| 目录 | 内容 |
|---|---|
| `src/core` | 授权规则、数据级别、本体定义、配置 |
| `src/modules` | 授权、实体、片段、记忆、任务 |
| `src/runtime` | 模型、并行执行、Hatchet、Nostr |
| `src/db` | 数据库连接、迁移、outbox |
| `src/http` · `src/client` | HTTP 接口，以及给各应用使用的客户端 |
| `migrations` | 数据库结构 |

## 文档

- [架构与并发](docs/architecture.md)：为什么这样设计，出错时会怎样
- [隐私与授权](docs/privacy.md)：谁能看到什么，平台能看到什么
- [接入指南](docs/integration.md)：LokaChat 和 LokaWord 怎么接
- [Nostr 与协议](docs/nostr.md)：什么能放上去，事件格式草案
- [路线图](docs/roadmap.md)：已完成、未完成、上线前必须完成

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run check` | 类型检查和全部测试 |
| `npm run migrate` | 对 `DATABASE_URL` 执行迁移 |
| `npm run start:api` | 单独启动 API |
| `npm run start:worker` | 单独启动 worker，可启动多个 |
