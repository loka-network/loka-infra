# Agent runtime and DAG workflows

A Loka workflow is a directed acyclic graph (DAG). Each step names one agent, selects its tools and declares the earlier steps whose outputs it consumes. The API and workers compile the same JSON at startup. Clients select an installed workflow at run time. Changing a graph requires reloading the services. Clients cannot upload code, prompts for agent roles or arbitrary tool implementations.

## Built-in workflows

The [built-in bundle](../src/runtime/workflows.json) defines both workflows. Existing callers that omit workflowId use draft-document. Its requirements, research and draft steps run in parallel before merge. The reviewed-document workflow routes the first two outputs into the writer and then checks the draft against the requirements.

```mermaid
flowchart LR
    A[Requirements] --> C[Draft]
    B[Research] --> C
    A --> D[Review]
    C --> D
    D --> E[Pending suggestion]
    E --> F[User decision]
```

The reusable runtime produces text. The current HTTP adapter requires a project document and selected sources. Only the declared output becomes a suggestion. The document changes only after acceptance, subject to the original version conflict checks.

## Call from an application

Use a workspace member token. GET /v1/workspaces/{workspaceId}/workflows returns IDs, versions, steps and output names. POST /v1/workspaces/{workspaceId}/runs accepts an optional workflowId. GET /v1/workspaces/{workspaceId}/runs/{runId} includes workflowId, workflowVersion, workflowDigest, finishedSteps and the suggestion when ready.

```ts
const workspace = client.workspace(workspaceId);
const { items } = await workspace.listWorkflows();
const workflow = items.find((item) => item.id === 'reviewed-document');
if (!workflow) throw new Error('Review workflow unavailable');

const run = await workspace.startRun({
  workflowId: workflow.id,
  documentId,
  sourceIds: [sourceId],
  instruction: 'Prepare a proposal and check the requirements.',
  idempotencyKey: requestId,
});
const status = await workspace.getRun(run.id);
```

Reuse the same key for retries of the same logical request. A different workflow with the same key returns HTTP 409. Unknown workflow IDs return HTTP 400. The API preserves old request hashes for the default workflow.

## Install a workflow

1. Run npm run migrate with the target DATABASE_URL. Migration 005 adds workflow metadata and maps pre-migration rows to draft-document v1.
2. Set WORKFLOW_FILE=examples/workflows.json on the API and every worker to add the [project-brief example](../examples/workflows.json). Relative paths resolve from the process working directory.
3. Select TASK_RUNNER=inline or TASK_RUNNER=hatchet. Configure the Hatchet client token and connection in the worker environment for Hatchet mode.
4. Start matching API and worker builds. Verify the workflow list before submitting requests. Drain older workers before enabling new workflow IDs.

The optional file adds to the built-ins. It can define agents, workflows or both. Each agent has an id, a role and an explicit tool allowlist. The workflow has an id, a positive integer version, a single output step and 1–32 steps. Each step has id and agent fields. Optional tools and dependsOn arrays default to empty. Declaration order does not matter. IDs start with a lowercase letter and contain at most 48 lowercase letters, numbers or hyphens. The step name mark-failed is reserved.

Startup rejects duplicate IDs, cycles, missing dependencies, disconnected outputs and undeclared tools. Each run stores a digest of its graph and referenced agent definitions. An incompatible worker fails the run instead of mixing definitions. Keep old definitions installed until their runs finish. For overlapping releases use a new workflow ID and preserve any referenced old agent IDs. A digest detects configuration drift but does not snapshot handler code or model weights.

## Tool boundaries

[ToolRegistry](../src/runtime/agents.ts) installs trusted functions in server code. An agent's allowlist is the upper bound. A step explicitly selects which handlers run. The model receives direct parent outputs and selected tool results. It cannot choose arbitrary handlers. Parent outputs can carry information forward even when a later step invokes no tools.

| Tool | Input boundary |
| --- | --- |
| selected-sources | User-selected, authorized sources from the target project |
| project-memory | Current project memories filtered by grants, purpose and document sensitivity |

Handlers receive scoped readers. Register reviewed, read-only handlers with defaultTools().register(name, handler) and supply the registry as the third Workflows constructor argument on both services. Side effects require a separate approval and idempotency design. Do not embed secrets in workflow definitions. Treat external bundles as trusted deployment inputs.

## Execution and recovery

The inline runner executes parallel layers and waits for siblings before retrying. Hatchet registers a native task per node with the declared parents. It can release a node as soon as its dependencies finish. The worker has 20 slots and a per-workflow concurrency limit of two runs per user. Each task has a three-minute timeout and four retries for transient errors. Only run and user IDs are sent as workflow inputs. Hatchet receives step IDs as task results. Material and model output stay out of scheduler payloads.

PostgreSQL stores one result per run and step. A retry skips finished steps. In-flight retries can repeat model calls. Source access is checked on each step and again before publishing the suggestion. A permanent permission failure stops the run. The service does not retroactively erase accepted text after a grant is revoked.

## Tests

```sh
npm run check
TEST_HATCHET=1 npm test -- test/hatchet-live.test.ts
```

The opt-in test uses the SDK's embedded Hatchet v0.123.4 engine and the local stub model. It downloads a native binary on first use, creates a separate UTC test database, and runs two built-in graphs and one external graph. Use a disposable test database server with database creation privileges. No production scheduler or model credentials are required.
