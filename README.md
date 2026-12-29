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

实线已实现，虚线为计划中的部分。LokaChat 和 LokaWord 的接口已就绪，但产品本身还没有接入。

```mermaid
flowchart TB
  subgraph apps["应用层"]
    direction LR
    chat["LokaChat 网页"]
    word["LokaWord 网页"]
    mobile["手机 App"]
    exch["现金流交易所<br/>账本与撮合独立"]
  end

  subgraph api["接入层：API 进程"]
    direction LR
    auth["登录凭证验证"]
    http["HTTP 接口"]
  end

  subgraph core["基建核心"]
    policy{{"授权检查<br/>默认拒绝，每次读写必经"}}
    direction LR
    onto["本体<br/>人、项目、文档、任务、关系"]
    mem["记忆"]
    src["原文片段"]
    runs["任务与修改建议"]
  end

  subgraph data["数据层：Postgres"]
    direction LR
    facts[("业务数据<br/>唯一事实来源")]
    audit[("访问审计<br/>不含正文")]
    outbox[("Outbox<br/>待执行任务")]
    vec[("pgvector<br/>可重建的索引")]
  end

  subgraph work["执行层：Worker 进程，可多个"]
    direction LR
    disp["任务领取<br/>租约、续租、重试"]
    dag["并行步骤<br/>进程内 或 Hatchet"]
    idx["记忆索引<br/>关键词 或 Mem0"]
  end

  model["AI 模型服务"]

  subgraph net["交换层"]
    direction LR
    gw["Nostr 事件网关<br/>只发加密的更新通知"]
    relay["Relay<br/>局域网 或 公网"]
    device["用户的其他设备"]
  end

  chat --> auth
  word --> auth
  mobile -.-> auth
  exch -. "只发布获准披露的结果" .-> auth
  auth --> http --> policy
  policy --> onto & mem & src & runs
  policy --> audit
  onto & mem & src & runs --> facts
  mem & runs -- "同一事务" --> outbox
  outbox --> disp
  disp --> dag & idx
  dag -- "每步重新检查授权" --> policy
  dag --> model
  idx --> vec
  idx -- "生成向量" --> model
  outbox -.-> gw -.-> relay -.-> device
  device -. "收到通知后取内容" .-> auth

  classDef plan stroke-dasharray:5 5
  class mobile,exch,gw,relay,device plan
```

任务流程、授权判断、数据结构和部署形态的图，见[架构与并发](docs/architecture.md)。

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
