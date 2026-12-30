# Control plane

The console uses Preact, Lucide and esbuild inside the existing Hono service.
The same origin serves the browser bundle, API and styles. No CDN, separate
frontend service or external analytics are needed. PostgreSQL stores policy
and history. The screenshots below use local synthetic workspaces and a stub model.

![Desktop overview](control-overview.png)

[Mobile overview](control-mobile.png)

## Local setup

Use Node 24 and a recent npm release. In a clean checkout of this branch:

```sh
npm ci
export CONTROL_PLANE=1
export CONTROL_ADMIN_TOKEN="$(openssl rand -hex 32)"
export OPS_TOKEN="$(openssl rand -hex 32)"
npm run dev
```

Open [the console](http://127.0.0.1:8787/control) and paste one of the
tokens from that shell. The development server binds to loopback and
migrates the embedded database. The shell and static assets contain no
deployment data. The API requires a bearer token. The application keeps
credentials in memory, signs out after 30 minutes and does not write
tokens to local storage. Reloading signs out. The server tokens themselves
remain valid until rotated. Browser extensions and password managers are
outside the application's control.

## Deployment

1. Back up the database and run `npm run migrate` before rolling out the API,
   workers or evaluation CLI. Migration 007 is required even with the UI off.
2. Configure identical workflow definitions, model aliases, provider settings
   and budget limits on all processes sharing the database. Set
   CONTROL_PLANE=1 on the API and configure at least one token. Serve the full
   source tree and dependencies. The API compiles the UI once on first use.
3. Restrict the console to an internal network behind TLS and a trusted access
   proxy. Redact Authorization, X-Twin-Owner, request bodies and responses in
   logs. Keep the origin isolated from untrusted scripts. Use a separate
   access proxy for per-person identity and auditing. The built-in roles
   use shared tokens and the history identifies policy revisions, not people.
4. Start the API and workers, sign in as a viewer, then confirm administrator
   controls using a separate session. Select Refresh for a new snapshot.
   Deployment labels describe configuration, not remote health probes.

| Credential | Authority |
| --- | --- |
| OPS_TOKEN | Read deployment metadata, aggregates, run IDs, agent definitions and policy history. Also authorizes the existing internal metrics routes. |
| CONTROL_ADMIN_TOKEN | View the console, change admission and model policy, validate workflow bundles and run offline evaluations. |
| Workspace JWT | Independently authorizes the existing workspace endpoints. Supply it with workspace and project UUIDs on Memory. |
| Twin owner token | Required in addition to console access for viewing grants and reports. Revocation through the console also requires administrator access. |

Console credentials alone cannot read personal memories, prompts, run outputs
or Twin reports. Workspace actions follow the existing membership and grant
checks. Only the administrator UI exposes candidate decisions and workspace
revocation. A workspace owner's direct API rights remain unchanged.
Clear personal data after inspection and sign out before sharing the screen.

## Operating the console

- **Overview and Runs** show deployment settings, queue totals and recent
  submissions. Search the latest 50 runs by app, status, workflow or ID.
  Select an ID to inspect completed steps. Use the run UUID as
  `loka.trace_id` in the [trace collector](operations.md).
- **Registry and Workflows** read the configured agents, tool permissions,
  versions and dependencies. Pause new document submissions by app, agent,
  tool or workflow. Pauses combine. A paused agent blocks every plan using it.
  Existing runs and retries with the original idempotency key continue.
  Preview a complete custom JSON bundle using the production DAG compiler.
  Publishing requires updating WORKFLOW_FILE and restarting the API and workers.
- **Models** switches chat calls between MODEL_NAME and aliases listed in
  CONTROL_CHAT_MODELS. The selected alias must be approved locally by every
  caller. An unavailable selection falls back to MODEL_NAME. Endpoint,
  credential, embedding and index changes require deployment. Direct external
  product calls and Mem0's internal requests do not use this routing policy.
- **Costs** shows up to 30 UTC days. With LiteLLM budget mode enabled, set a
  lower ceiling or reset it to the deployment limit. Zero blocks new gateway
  admissions. Existing reservations remain in place. See [accounting](operations.md)
  for missing prices and the distinction between reserved and actual spend.
- **Evaluations** runs the offline retrieval benchmark and records its gate
  separately from the quality target. For paid tests, use `npm run eval:live`
  with CONTROL_PLANE=1, the shared database and matching model settings.
  The CLI writes scores to history without saving model responses.
- **Ontology** displays the generated entity fields, required properties,
  relation endpoints and cardinality. Edit the versioned ontology source
  and regenerate it through the existing [ontology workflow](ontology.md).
- **Memory and Access** separate operational counts from personal data.
  Memory shows the first page of visible records and supports approving or
  rejecting candidates and revoking workspace grants. Access displays the
  last 24 hours of workspace checks. LokaWorld grants and reports use the
  separate Twin bridge. The legacy lokaword workspace identifier remains distinct.
- **History** shows the latest 50 evaluations and policy changes. Stale edits
  return HTTP 409. Refresh before retrying. The database retains history
  until removed under the deployment's retention policy.

## Rollback and checks

Reset the route and budget and resume paused resources before disabling
the UI. Turning off CONTROL_PLANE hides the console and leaves saved policies
in effect. Re-enable it to manage them. Older binaries ignore the additive
tables. Never mix old and new workers when enforcing policy.

Run `npm run check`, `npm run demo` and `npm run eval`. On a test deployment,
pause a workflow, verify a new submission is refused, then resume it. Verify
that two simultaneous revisions cannot both succeed and that a viewer cannot
change policy. Test with synthetic records before connecting a real owner.
