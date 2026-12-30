# Loka Infrastructure

Loka Infra provides a project workspace API and a separate bridge to Twin for LokaChat and LokaWorld. Start with the [system map](#architecture), [Twin request flows](docs/twin.md) and [release checklist](docs/roadmap.md).

> **Phase 7** adds the [control plane](docs/control-plane.md) at `/control`. It is disabled by default. Apply migration 007 on every shared database before upgrading API or worker processes.

Phase 6 includes [operations, cost accounting and evaluation](docs/operations.md). Apply migrations before starting upgraded services. Twin integration, trace export and budget enforcement require explicit configuration.

The [ontology guide](docs/ontology.md) covers the shared entity schema, relation constraints and release checks. The compiled schema ships with the API.

[Memory search and LiteLLM](docs/memory.md) covers hybrid retrieval, the optional gateway and vector backfill.

[Agent runtime and workflows](docs/workflows.md) covers the tool registry, workflow discovery, custom JSON graphs and Hatchet integration tests.

## Quick start

Requires Node.js 22.12 or later. Docker is not needed.

```bash
npm install
npm run demo
```

The demo uses a temporary database. A chat client saves a message, a document client requests access, and the owner grants it. Parallel steps prepare a draft for approval. This exercise uses synthetic workspace clients.



To run the service locally:

```bash
npm run dev                       # database, API and worker at http://localhost:8787
npm run token -- ming lokachat    # creates a development access token
```

The default model is a stub: it **does not call any AI** and only arranges the input in a fixed format. See [.env.example](.env.example) to connect a real model.

## Architecture

```mermaid
flowchart TB
  Chat[LokaChat proxy] -->|Owner session| B[Infra /bridge]
  World[LokaWorld backend] -->|Delegated token| B
  World -->|OAuth and direct routing| T[Twin API]
  B -->|Scoped reads and writes| T
  B -. Optional summary review .-> M[Model provider or LiteLLM]
  Apps[Workspace clients] -->|App JWT| API[Infra /v1]
  API --> DB[(PostgreSQL and outbox)]
  DB --> W[Worker]
  W --> R[Inline or Hatchet execution]
  R --> M
  W -. Optional delivery .-> N[Nostr relays]
  Admin[Operator] --> CP[Optional /control]
  CP --> DB
```

The workspace app ID `lokaword` belongs to the document example. LokaWorld uses the Twin bridge. A grant in one path does not grant access in the other.

### Source map

| Folder | Contents |
|---|---|
| `src/core` | Access policy, data levels, ontology, configuration |
| `src/modules` | Access, entities, sources, memories, runs, devices, partner tasks, usage limits, account data |
| `src/runtime` | AI model, parallel execution, Hatchet |
| `src/nostr` | Message formats, encryption and relay connections |
| `src/db` | Connections, migrations, outbox, paging |
| `src/http`, `src/client` | HTTP API and the client the apps use |
| `migrations` | Database schema |

## Documentation

| Task | Guides |
|---|---|
| Trace a request or debug a retry | [Architecture and data model](docs/architecture.md) · [Workflow runtime](docs/workflows.md) |
| Connect a product | [Twin and pilot routing](docs/twin.md) · [Workspace API](docs/integration.md) |
| Model project data | [Ontology](docs/ontology.md) · [Memory lifecycle](docs/memory.md) |
| Review data exposure | [Privacy](docs/privacy.md) · [Nostr](docs/nostr.md) |
| Operate a release | [Control plane](docs/control-plane.md) · [Cost and evaluation](docs/operations.md) · [Acceptance gates](docs/roadmap.md) |

## Commands

| Command | Purpose |
|---|---|
| `npm run check` | Type check and all tests |
| `npm run migrate` | Apply migrations to `DATABASE_URL` |
| `npm run announce -- "<name>" "<about>"` | Publish a public listing of our agent to the configured relays |
| `npm run start:api` | Start the API only |
| `npm run start:worker` | Start a worker; run as many as you need |

## Twin integration for LokaChat and LokaWorld

Leave all three settings unset to disable the bridge. To enable it, set
`TWIN_GATEWAY_URL` to the trusted Twin API prefix (for example,
`https://chat.loka.global/api/twin`). This endpoint must authenticate requests
and route directly to Twin. Never point it back at the bridge.
Generate two distinct secrets with separate runs of `openssl rand -hex 32`.
Share `TWIN_CHAT_KEY` only with the Chat proxy and `TWIN_WORLD_KEY` only
with the World backend. Restrict bridge access to those services and redact
Authorization and X-Loka-Bridge-Key in logs.

| Tool | Route under /bridge | Bearer identity |
| --- | --- | --- |
| list-grants | GET /v1/scout/oauth-apps/grants | Chat owner |
| revoke-grant | DELETE /v1/scout/oauth-apps/grants/:id | Chat owner |
| twin-context | POST /v1/open/twin/context | World OAuth delegate |
| simulation-report | POST /v1/open/twin/events | World OAuth delegate |

These tools use a separate registry unavailable to document agents.
Twin checks ownership, scopes and revocation. OAuth approval and token
exchange stay on the existing Twin routes. The bridge does not retry writes.

Enable the bridge first, then opt in each client. With a test account, link
World, confirm the grant in Chat, request a summary and submit a report.
Revoke in Chat and verify that another summary request fails. To roll back,
restore direct routing in both clients before removing the bridge settings.

## Phase 5 — delegated Twin collaboration

Use the Twin ID issued by OAuth as the shared subject. Chat signs in the
owner and World links its local user through the existing authorization code
flow. Neither local user IDs nor display names confer cross-product access.
No new login, grant database or shared vector namespace is required.

| Route under /bridge/v1 | Service | Contract |
| --- | --- | --- |
| POST /open/twin/collaborate | World | Context request plus expected_twin_id |
| POST /open/twin/report | World | Simulation event plus expected_twin_id |
| GET /scout/oauth-apps/reports | Chat | Personal session, recent World reports |

World supplies the expected subject as a consistency check. Infra resolves
the bearer at Twin's profile endpoint, verifies the subject and required
scope, then calls the scoped endpoint with the same token. Only partner-safe
summaries enter the simulation. The report path requires a storage receipt.
The owner can read past reports after revoking future access.

### Rollout and verification

1. Deploy Twin with partner record receipts and the owner reports endpoint.
   Use persistent storage in production. Drain legacy World queues first.
2. Deploy Infra with the existing bridge settings. Set TWIN_MEMORY_REVIEW=1
   only when the configured model is approved to process the topic, decision
   boundaries and partner-visible memory summaries. Leave it off for direct
   scoped recall. Use a real model for review, as the development stub does
   not generate selection arrays.
3. Enable TWIN_COLLABORATION=1 on World workers and backend. Build Chat with
   VITE_INFRA_GRANTS=1. Keep the service keys out of browser bundles.
4. Link a test account, run a personal simulation and reload Chat. Check the
   report under Twin growth. Verify a second account cannot see it. Revoke
   the grant and confirm a new request fails.

The selector sees at most eight summaries. The reviewer sees its shortlist
and can only remove items. Both use the existing AgentRuntime inline without
durable job payloads. Only original snippets still visible on a second read
can be returned. Invalid selections fail closed. Neither agent can submit
reports or manage grants. Allow up to 285 seconds for a reviewed request.

To roll back, disable review, disable World collaboration, then rebuild Chat
with the flag off before removing bridge routes. Do not replay uncertain
writes. Revocation cannot retract information already delivered.
