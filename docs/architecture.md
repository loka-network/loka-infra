# 架构与并发

## 完整架构

**实线是已实现的代码，虚线是计划中的部分。** LokaChat 和 LokaWord 的接口已就绪，但产品本身还没有接入。各部分的完成和验证情况见[路线图](roadmap.md)。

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

三条最重要的规则：

1. **所有读写都先过授权检查**，应用和 Agent 走同一套规则。
2. **Postgres 是唯一事实来源**，记忆索引和 Nostr 通知都可以丢失后重建。
3. **Agent 只产出建议**，用户接受后才写入文档。

## 一次任务怎么执行

```mermaid
sequenceDiagram
  actor U as 用户
  participant C as LokaChat
  participant W as LokaWord
  participant A as API
  participant D as Postgres
  participant K as Worker
  participant M as AI 模型

  U->>C: 选中聊天片段，首次使用时同意授权
  C->>A: 保存片段，开通授权
  A->>D: 写入片段和授权
  U->>W: 生成文档
  W->>A: 启动任务，带幂等键
  A->>D: 检查授权，同一事务写入任务和 Outbox
  A-->>W: 返回任务编号
  K->>D: 领取任务，取得租约
  par 整理需求
    K->>D: 检查授权，读取片段
    K->>M: 生成
    K->>D: 保存结果
  and 梳理背景
    K->>D: 检查授权，检索记忆
    K->>M: 生成
    K->>D: 保存结果
  and 撰写初稿
    K->>D: 检查授权，读取片段
    K->>M: 生成
    K->>D: 保存结果
  end
  K->>D: 再次检查授权
  K->>M: 合并三份结果
  K->>D: 保存为修改建议
  W->>A: 查询进度，取得建议
  U->>W: 接受
  W->>A: 写入文档
  A->>D: 按版本合并，有冲突则保留两份
```

**每一步开始前都会重新检查授权**，所以中途撤销会让后续步骤停下。已经发给模型的那次请求无法收回。

## 授权怎么判断

```mermaid
flowchart TD
  s(["读或写一条数据"]) --> a["是工作区成员？"]
  a -- 否 --> x["拒绝"]
  a -- 是 --> b["数据已过期？"]
  b -- 是 --> x
  b -- 否 --> c["跨越交易所边界？"]
  c -- 是 --> x
  c -- 否 --> d["是别人的 L2 私密数据？"]
  d -- 是 --> x
  d -- 否 --> e["本人在数据所属应用里操作？"]
  e -- 是 --> y["放行"]
  e -- "否：跨应用，或由 AI 处理" --> f["有完全匹配的有效授权？"]
  f -- 否 --> x
  f -- 是 --> y
```

放行和拒绝都会写入审计，有两个例外：非成员直接得到“不存在”，不写审计；列表和搜索只记录实际返回的内容。详细规则见[隐私与授权](privacy.md)。

## 数据结构

```mermaid
erDiagram
  workspaces ||--o{ workspace_members : "成员"
  workspaces ||--o{ entities : "包含"
  entities ||--o{ entity_changes : "修改历史"
  entities ||--o{ entity_conflicts : "待处理冲突"
  entities ||--o{ relations : "关系"
  entities ||--o{ sources : "项目下的片段"
  entities ||--o{ memories : "项目下的记忆"
  entities ||--o{ grants : "项目的授权"
  entities ||--o{ runs : "项目和目标文档"
  memories |o--o| memories : "修正"
  runs ||--o{ run_steps : "步骤结果"
  runs ||--o| suggestions : "修改建议"
```

另有两张独立的表：`outbox`（待执行任务）和 `access_log`（访问审计）。项目本身也是一种实体。

实体有 `person`、`project`、`document`、`task` 四种，字段定义在 `src/core/ontology.ts`。第五种"记忆"需要检索，单独存在 `memories` 表。关系有 `belongs_to`、`mentions`、`assigned_to`、`derived_from`。

项目是共享的基本单位：授权按项目发放，片段和记忆必须属于某个项目。

## 端、局域网、云

目标形态如下。**目前只实现了云端部分**，端侧和局域网在第二期。

```mermaid
flowchart LR
  subgraph edge["端侧"]
    direction TB
    web["网页<br/>查看、编辑、发起任务"]
    phone["手机 App<br/>保管密钥、离线缓存"]
  end
  subgraph lan["局域网：企业内部"]
    direction TB
    lapi["本地 API 与 Worker"]
    ldb[("本地 Postgres")]
    lrelay["内网 Relay"]
  end
  subgraph cloud["云端"]
    direction TB
    capi["API"]
    cwork["Worker"]
    cdb[("Postgres")]
    crelay["公网 Relay"]
  end

  web --> capi
  capi --> cdb
  cwork --> cdb
  phone -.-> capi
  phone -.-> lapi
  lapi -.-> ldb
  lapi -.-> lrelay
  lrelay -. "只同步允许外发的加密通知" .-> crelay
  capi -.-> crelay

  classDef plan stroke-dasharray:5 5
  class phone,lapi,ldb,lrelay,crelay plan
```

局域网和云端计划使用同一套代码。每个任务只归一边调度，断网时不能互相接管，否则会重复执行。

## 组成

| 部分 | 选型 | 说明 |
|---|---|---|
| 数据 | Postgres | 唯一事实来源 |
| 本体、授权 | 自己实现 | 三个产品打通的核心 |
| 记忆检索 | 关键词匹配，或 Mem0 + pgvector | 只负责找候选，可随时重建 |
| 并行任务 | 进程内执行，或 Hatchet | 两者运行同一套步骤代码 |
| 文档协作 | 计划用 Yjs + Hocuspocus | 尚未接入 |
| 跨设备通知 | 计划用 Nostr | 只有事件格式，尚未发布 |

代码是一个仓库、一个包，运行时分 API 和 worker 两个进程。现阶段拆成多个服务只会增加成本。

## 并发问题怎么处理

| 问题 | 处理 |
|---|---|
| 两人改同一实体的不同字段 | 自动合并 |
| 两人改同一字段 | 先到的写入，后到的存进 `entity_conflicts`，由人选择 |
| 多个 worker 抢同一任务 | `FOR UPDATE SKIP LOCKED`，只有一个能领到 |
| worker 崩溃 | 租约过期后由其他 worker 接手（默认 30 秒） |
| "假死"的 worker 醒来 | `fence` 编号已变，它的提交作废 |
| 重试 | 已完成的步骤不重跑；`run_steps` 主键保证每步只留一份结果 |
| 用户重复点击 | `idempotencyKey` 相同则返回同一个任务 |
| 生成期间用户改了正文 | 接受建议时存为冲突，不覆盖用户的内容 |
| 记忆刚删除就被重新索引 | 同一条记忆加锁串行处理，搜索结果再与 `memories` 表核对 |
| 任务太多 | worker 只领取自己能执行的数量；Hatchet 模式下每个用户最多同时 2 个任务 |

**保证的是"结果只有一份"，不是"模型只调用一次"。** 如果 worker 在模型返回后、保存前崩溃，该步骤会再调用一次模型，产生额外费用。

正文目前作为一个字段整体处理，所以两人同时改正文会产生冲突。接入 Yjs 后才能逐字合并。

## 主要取舍

- **Mem0 不是事实来源。** 用 `infer: false` 原样索引，它不会改写或合并记忆。自动从聊天中提取记忆还没有做。
- **Hatchet 只收到 id。** 正文不进入它的数据库和控制台。

## 已知限制

- Mem0 对每个进程只用一条数据库长连接，断开后进程会退出。请用能自动重启的方式运行 API 和 worker。
- Mem0 3.3.1 间接依赖的 zod 3 有一条高危公告（[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)，超大集合校验会耗尽内存），上游还没有兼容的修复。我们自己的接口使用 zod 4，并限制请求体大小。
- 列表接口最多返回 200 条，还没有分页。
