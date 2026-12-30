# Architecture and concurrency

## Runtime boundaries

Use the [system map](../README.md#architecture) to choose an entry point. The [Twin bridge](twin.md) calls Twin synchronously and leaves authorization there. The following pipeline applies to workspace jobs.

```mermaid
flowchart LR
  A[Workspace API] --> B[Check caller and grant]
  B --> C[(Commit run and outbox job)]
  C --> D[Worker claims lease]
  D --> E[Load permitted inputs]
  E --> F[Execute workflow DAG]
  F --> G[(Persist steps and draft)]
  G --> H[Owner reviews draft]
  F -->|Failure| I{Retry available?}
  I -->|Yes| C
  I -->|No| J[Dead job]
```

The retry arrow represents rescheduling the existing job. A worker crash can leave an external call completed before its result is saved. Account for repeated external calls when designing a tool.

## How a run works

This sequence follows the synthetic document workflow in the [workspace guide](integration.md).

```mermaid
sequenceDiagram
  actor U as User
  participant C as Chat client
  participant W as Document client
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

A project is an entity. The diagram focuses on project data. Additional tables support the following operations.

| Responsibility | Tables |
|---|---|
| Delivery and recovery | `outbox`, `devices`, `partner_tasks` |
| Audit and limits | `access_log`, `usage_daily`, `model_usage_daily` |
| Operator changes | `control_policy`, `control_history` |
| Optional vector retrieval | `memory_vectors` |

Entities are `person`, `project`, `document` and `task`, defined in [the versioned core ontology](../ontology/core.v1.yaml) and compiled for [runtime validation](ontology.md). Memories use a separate searchable table. Relations are `belongs_to`, `mentions`, `assigned_to` and `derived_from`.

The project is the unit of sharing: grants are given per project, and every source and memory belongs to one.

## Deployment boundaries

Run the API and worker against the same migrated database. Keep worker configuration consistent across replicas, including workflow definitions and model settings. Hatchet adds orchestration while PostgreSQL retains application state. Monitor the age of queued jobs even when the API responds.

Use [operator controls](control-plane.md) for admission and [operations telemetry](operations.md) for diagnosis. Pausing new work does not cancel in-flight provider requests or revoke Twin grants.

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
| A frozen worker wakes up | The lease fence prevents stale acknowledgment or retry |
| A step fails | On retry, completed steps reuse persisted results from `run_steps` |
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
- Per-user run and extraction quotas coexist with a separate optional daily model budget. See [accounting](operations.md#accounting-and-admission).
