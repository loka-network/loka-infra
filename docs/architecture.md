# Architecture and concurrency

## Overview

**Solid lines are implemented; dashed lines are planned.** The API for LokaChat and LokaWord is ready, but the products themselves are not connected yet. The [roadmap](roadmap.md) shows what is done and verified.

```mermaid
flowchart TB
  subgraph apps["Applications"]
    direction LR
    chat["LokaChat web"]
    word["LokaWord web"]
    mobile["Mobile app"]
    exch["Cash flow exchange<br/>separate ledger and matching"]
  end

  subgraph api["API process"]
    direction LR
    auth["Token check"]
    http["HTTP API"]
  end

  subgraph core["Core"]
    policy{{"Access policy<br/>denies by default"}}
    direction LR
    onto["Ontology<br/>people, projects,<br/>documents, tasks"]
    mem["Memories and<br/>candidates"]
    src["Sources"]
    runs["Runs and<br/>suggestions"]
  end

  subgraph data["Postgres"]
    direction LR
    facts[("Business data<br/>source of truth")]
    audit[("Access log<br/>no content")]
    outbox[("Outbox<br/>jobs to run")]
    vec[("pgvector<br/>rebuildable index")]
  end

  subgraph work["Worker process, one or many"]
    direction LR
    disp["Job dispatcher<br/>leases and retries"]
    dag["Parallel steps<br/>in-process or Hatchet"]
    ext["Memory extraction"]
    idx["Memory index<br/>BM25, hybrid or Mem0"]
  end

  model["AI model service"]

  subgraph net["Nostr"]
    direction LR
    gw["Gateway in the worker<br/>encrypts, sends, receives"]
    relay["Relay<br/>private, LAN or public"]
    device["User's devices"]
    partner["Partner organizations"]
  end

  chat --> auth
  word --> auth
  mobile -.-> auth
  exch -. "approved results only" .-> auth
  auth --> http --> policy
  policy --> onto & mem & src & runs
  policy --> audit
  onto & mem & src & runs --> facts
  mem & runs -- "same transaction" --> outbox
  outbox --> disp
  disp --> dag & ext & idx
  dag & ext -- "checked again" --> policy
  dag & ext --> model
  idx --> vec
  idx -- "embeddings" --> model
  disp --> gw
  gw -- "change notices<br/>without content" --> relay --> device
  relay <-- "tasks and results" --> partner
  device -- "fetches content" --> auth

  classDef plan stroke-dasharray:5 5
  class mobile,exch plan
```

Three rules matter most:

1. **Every read and write passes the access policy.** Apps and agents follow the same rules.
2. **Postgres is the source of truth.** The memory index can be rebuilt, and a lost Nostr notice only delays an update.
3. **AI only proposes.** Documents and memories change after the user accepts.

## How a run works

```mermaid
sequenceDiagram
  actor U as User
  participant C as LokaChat
  participant W as LokaWord
  participant A as API
  participant D as Postgres
  participant K as Worker
  participant M as AI model

  U->>C: Select messages, approve access the first time
  C->>A: Save source, create grant
  A->>D: Store source and grant
  U->>W: Generate document
  W->>A: Start run with idempotency key
  A->>D: Check access and daily limit, store run and job together
  A-->>W: Run id
  K->>D: Claim job with a lease
  par Requirements
    K->>D: Check access, read sources
    K->>M: Generate
    K->>D: Save result
  and Background
    K->>D: Check access, search memories
    K->>M: Generate
    K->>D: Save result
  and Draft
    K->>D: Check access, read sources
    K->>M: Generate
    K->>D: Save result
  end
  K->>D: Check access again
  K->>M: Merge the three results
  K->>D: Save as suggestion
  W->>A: Poll until finished
  U->>W: Accept
  W->>A: Write to document
  A->>D: Merge by version, keep both on conflict
```

**Access is checked again before every step**, so revoking a grant stops the remaining steps. A request already sent to the model cannot be recalled.

## How access is decided

```mermaid
flowchart TD
  s(["Read or write an item"]) --> a["Workspace member?"]
  a -- No --> x["Deny"]
  a -- Yes --> b["Expired?"]
  b -- Yes --> x
  b -- No --> c["Crosses the exchange boundary?"]
  c -- Yes --> x
  c -- No --> d["Someone else's private item?"]
  d -- Yes --> x
  d -- No --> e["Person working in the app the data came from?"]
  e -- Yes --> y["Allow"]
  e -- "No: another app, or AI" --> f["Valid grant that matches fully?"]
  f -- No --> x
  f -- Yes --> y
```

Decisions are written to the access log, with two exceptions: non-members simply get "not found", and lists and searches log only the items they return. Details are in [Privacy and access](privacy.md).

## Data model

```mermaid
erDiagram
  workspaces ||--o{ workspace_members : "has"
  workspaces ||--o{ entities : "contains"
  entities ||--o{ entity_changes : "history"
  entities ||--o{ entity_conflicts : "to resolve"
  entities ||--o{ relations : "linked by"
  entities ||--o{ sources : "project"
  entities ||--o{ memories : "project"
  entities ||--o{ grants : "project"
  entities ||--o{ runs : "project and document"
  sources ||--o| extractions : "at most one"
  sources ||--o{ memory_candidates : "proposes"
  memories |o--o| memories : "corrects"
  runs ||--o{ run_steps : "results"
  runs ||--o| suggestions : "produces"
```

Five tables stand alone: `outbox` (jobs), `access_log` (audit), `usage_daily` (limits), `devices` (notice keys) and `partner_tasks` (work for partners). A project is an entity too.

Entities are `person`, `project`, `document` and `task`, defined in [the versioned core ontology](../ontology/core.v1.yaml) and compiled for [runtime validation](ontology.md). Memory is the fifth kind and has its own table because it needs search. Relations are `belongs_to`, `mentions`, `assigned_to` and `derived_from`.

The project is the unit of sharing: grants are given per project, and every source and memory belongs to one.

## Device, LAN and cloud

This is the target. **The cloud API, worker and database exist today, and the worker can already use any relay**. The mobile app and LAN nodes come in phase 2.

```mermaid
flowchart LR
  subgraph edge["Devices"]
    direction TB
    web["Web<br/>view, edit, start runs"]
    phone["Mobile app<br/>holds keys, offline cache"]
  end
  subgraph lan["Company LAN"]
    direction TB
    lapi["Local API and worker"]
    ldb[("Local Postgres")]
    lrelay["LAN relay"]
  end
  subgraph cloud["Cloud"]
    direction TB
    capi["API"]
    cwork["Worker"]
    cdb[("Postgres")]
    crelay["Public relay"]
  end

  web --> capi
  capi --> cdb
  cwork --> cdb
  phone -.-> capi
  phone -.-> lapi
  lapi -.-> ldb
  lapi -.-> lrelay
  lrelay -. "approved encrypted notices only" .-> crelay
  capi -.-> crelay

  classDef plan stroke-dasharray:5 5
  class phone,lapi,ldb,lrelay,crelay plan
```

LAN and cloud are meant to run the same code. Each run is scheduled by one side only. They cannot take over each other's runs while disconnected, or work would be done twice.

## Components

| Part | Choice | Notes |
|---|---|---|
| Data | Postgres | Source of truth |
| Ontology and access | Built here | The core that connects the products |
| Memory search | [BM25, native pgvector hybrid, or Mem0](memory.md) | Proposes ids only; can be rebuilt |
| Parallel work | In-process, or Hatchet | Both compile the same [versioned workflow definitions](workflows.md) |
| Live document editing | Planned: Yjs and Hocuspocus | Not started |
| Change notices and partner tasks | Nostr | Tested with a local relay; see [Nostr](nostr.md) |

One repository and one package, running as two processes: API and worker. Splitting it into more services now would only add cost.

## Concurrency

| Situation | What happens |
|---|---|
| Two people edit different fields | Merged automatically |
| Two people edit the same field | The first is saved, the second is kept in `entity_conflicts` for a person to decide |
| Several workers want the same job | `FOR UPDATE SKIP LOCKED` lets only one claim it |
| A worker crashes | Another takes over when the lease expires (30 seconds by default) |
| A frozen worker wakes up | Its `fence` number is outdated, so its result is ignored |
| A step fails | Only that step is retried; `run_steps` keeps one result per step |
| The user clicks twice | The same `idempotencyKey` returns the same run |
| The user edits the text during a run | Accepting the suggestion creates a conflict and never overwrites the user's text |
| A memory is deleted while being indexed | Work on one memory is serialized, and search results are checked against `memories` |
| A relay is slow or down | Sending has its own queue lane, so other work continues. Each event is retried for about 15 minutes |
| A partner task arrives several times | One row per partner and task id, so it runs once |
| Too much work | Workers claim only what they can start. Daily limits apply per user. With Hatchet, each user runs at most 2 at once per workflow |

**The guarantee is one result, not one model call.** If a worker crashes after the model answers but before the result is saved, that step calls the model again and costs extra.

Document text is a single field for now, so two people editing the text at once get a conflict. Merging character by character requires Yjs.

## Operations

- `GET /internal/stats` returns job and run counts. It is available only when `OPS_TOKEN` is set. Alert on `jobsDead` above 0 and on a growing `oldestJobWaitSeconds`.
- Each worker runs cleanup at startup and then hourly. It deletes expired sources and memories, and finished jobs older than 7 days.
- Run the API and workers under a supervisor that restarts them.

## Known limits

- Mem0 holds long-lived database connections. If one drops, the process exits and must be restarted.
- Mem0 3.3.1 depends on zod 3, which has a high severity advisory ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), memory exhaustion on very large collections) with no compatible fix upstream. Our own API uses zod 4 and limits request size.
- Daily limits count runs and extractions, not tokens or money.
