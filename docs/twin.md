# Twin integration and pilot routing

LokaChat manages the owner's grants. LokaWorld runs simulations. Twin owns identity, consent and stored reports. Infra checks service credentials, forwards the caller's bearer token and optionally reviews delegated summaries. The [workspace API](integration.md) has a separate grant system.

## Follow one simulation

```mermaid
sequenceDiagram
  actor U as Owner
  participant C as LokaChat
  participant W as LokaWorld
  participant I as Infra bridge
  participant T as Twin
  U->>W: Link personal Twin
  W->>T: Authorization code with PKCE and owner consent
  T-->>W: OAuth token and linked identity
  W->>I: Collaborate with expected Twin ID
  I->>T: Resolve profile and check scopes
  alt Identity or scope mismatch
    I-->>W: Deny access
  else Authorized
    I->>T: Read delegated context
    opt Memory review enabled
      I->>I: Select summaries and review shortlist
      I->>T: Read current context again
      I->>I: Retain visible original snippets only
    end
    I-->>W: Permitted context
    W->>W: Run simulation
    opt Report sharing authorized
      W->>I: Report with expected Twin ID
      I->>T: Verify profile and write scope
      I->>T: Append partner event
      T-->>I: Storage receipt
      I-->>W: Confirm record ID
    end
  end
  U->>C: Inspect reports and revoke grant
  C->>I: Delete grant using owner session
  I->>T: Revoke grant
  W->>I: Request more context
  I->>T: Recheck authority
  T-->>I: Access denied
  I-->>W: Stop delegated use
```

The diagram follows collaboration mode. World captures the linked Twin ID for the run. A different local account ID or a matching display name cannot substitute for that ID. Use `twin:profile`, `twin:context:read` and `twin:events:write` for the respective operations.

## Request contracts

All paths below start with `/bridge/v1`. See [service key setup](../README.md#twin-integration-for-lokachat-and-lokaworld) and the [HTTP implementation](../src/http/twin.ts).

| Caller | Method and path | Result |
|---|---|---|
| Chat proxy | GET `/scout/oauth-apps/grants` | Owner grants |
| Chat proxy | DELETE `/scout/oauth-apps/grants/:id` | Revoke future access |
| Chat proxy | GET `/scout/oauth-apps/reports` | Up to ten recent owner reports from the latest 200 records |
| World backend | POST `/open/twin/context` or `/open/twin/events` | Basic scoped forwarding |
| World backend | POST `/open/twin/collaborate` | Subject-checked context, optionally reviewed |
| World backend | POST `/open/twin/report` | Subject-checked event with a storage receipt |

With `TWIN_MEMORY_REVIEW=1`, the inline selector sees up to eight summaries. The reviewer can remove selections. Twin may supply up to five textual boundaries as context. The [workspace ontology](ontology.md) does not enforce these instructions. A `world_report` retains partner attribution and must never be presented as a statement made by the owner. Revocation leaves existing reports intact.

## World routing decision

```mermaid
flowchart TD
  A{TWIN_INFRA_PERCENT set?} -->|No| B{Existing bridge configured?}
  B -->|No| D[Direct Twin]
  B -->|Yes| E{Collaboration enabled?}
  A -->|Zero| D
  A -->|Positive| C{Eligible pilot and in stable cohort?}
  C -->|No| D
  C -->|Yes| F{Bridge configured?}
  F -->|No| G[Configuration error]
  F -->|Yes| E
  E -->|Yes| H[Collaborate and report]
  E -->|No| I[Context and events]
```

For a named pilot, configure `LOKA_INFRA_URL` and the World service key, set `TWIN_INFRA_PILOTS` to comma-separated Twin IDs and use `TWIN_INFRA_PERCENT=100`. An empty list makes every linked Twin eligible. Lower percentages use a stable Twin ID hash, so a small pilot may receive no traffic. Chat uses an independent build flag `VITE_INFRA_GRANTS=1`.

## Acceptance and rollback

1. Link a test owner and check grant visibility. Use a second account to test isolation. Attempt a mismatched subject and verify denial before simulation.
2. Check the returned snippets against the authorized context. Record latency, priced cost and missing-price counts separately. Confirm the report receipt and owner view. Reconcile uncertain writes before retrying.
3. Revoke and repeat the context request. Require denial. Stop expansion on stale access, missing receipts or cross-account visibility.
4. For routing rollback, set World to zero percent on backend and workers. This restores direct Twin traffic. Rebuild Chat with the flag off before removing bridge credentials. Revoke the grant to stop delegated access.

## Reference implementations

These revisions describe the clients reviewed for this guide. Verify deployed revisions separately.

- [Chat client](https://github.com/maoaixiao1314/lokachat-frontend/blob/d138ebd5188f9a917569a21ceb211b823230b584/src/scout/scoutApi.ts)
- [World routing](https://github.com/hetu-project/lokaworld/blob/f33e11772f6437f7e77c695fc29fbf7761a2f5f9/backend/app/services/twin_link.py)
- [Twin service](https://github.com/loka-network/loka-platform/blob/f3ee26e735cb0f62e9ffe177873aba8a938c902f/services/twin/loka_twin/app.py)
