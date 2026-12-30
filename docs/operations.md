# Operating the AI gateway

Run Node 24, install with `npm ci`, back up PostgreSQL and run `npm run migrate`
before upgrading the API and all workers. Migration 006 adds a daily aggregate
table. The API and workers must share the same database and budget settings.
The existing user quotas continue to apply independently.

## Observability

Set OPS_TOKEN to a random server-only secret of at least 24 characters.
Restrict the internal routes to the operations network and use TLS across
hosts. Missing or incorrect credentials yield HTTP 404.

```sh
curl -fsS -H "Authorization: Bearer $OPS_TOKEN" http://127.0.0.1:8787/internal/stats
curl -fsS -H "Authorization: Bearer $OPS_TOKEN" http://127.0.0.1:8787/internal/metrics
curl -fsS -H "Authorization: Bearer $OPS_TOKEN" 'http://127.0.0.1:8787/internal/costs?days=7'
```

Use the [Prometheus configuration](../integrations/observability/prometheus.yml)
and [alert rules](../integrations/observability/alerts.yml). Mount the raw
token at /run/secrets/loka_ops_token and adjust the target for the network.
Import the [Grafana dashboard](../integrations/observability/grafana.json)
and choose that Prometheus data source. Use one job per database. HTTP
histograms are process-local. Database gauges include all workers and reset
by UTC date. Deduplicate replicated snapshots before summing them. The
dashboard uses max by label set for this purpose. The alert rules assume
a single scrape target per database.

Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT to the full OTLP HTTP traces URL
and OTEL_SERVICE_NAME to loka-api or loka-worker. Restart each process.
The Node SDK batches spans and flushes on shutdown. Without an endpoint
the SDK exporter stays off. API responses include X-Trace-Id. Find the
same value in the loka.trace_id attribute and model usage logs. Worker
steps use the run UUID for correlation across independent Hatchet tasks.
This correlation key is separate from the OpenTelemetry span trace ID.

HTTP spans contain the route template and status. Agent and tool spans
include their registered names and tool result counts. Model spans include
route, model alias and available usage data. The instrumentation excludes
prompt text, generated content, credentials and exception payloads. Keep
model aliases free of personal data. Tool item counts measure availability,
not relevance.

## Accounting and admission

```mermaid
flowchart TD
  A[Gateway request] --> B{Daily cap enabled?}
  B -->|No| C[Call provider and account for usage]
  B -->|Yes| D[Lock UTC daily ledger]
  D --> E{Spend plus holds plus reservation within cap?}
  E -->|No| F[Reject before provider call]
  E -->|Yes| G[Reserve funds and call provider]
  G --> H{Price settled?}
  H -->|Yes| I[Replace hold with actual cost]
  H -->|No| J[Keep hold against this UTC day]
```

The ledger covers gateway chat and embedding requests from Infra services,
including Twin review, the gateway smoke command and live evaluations.
Direct calls by other products and Mem0's internal traffic are outside this
ledger. The stub has no billable calls. Only LiteLLM responses supply prices
through x-litellm-response-cost. Other providers produce unpriced usage.

Costs are integer millionths of one US dollar, rounded up per request.
PostgreSQL bigint fields are decimal strings in the JSON response. Request
1 to 90 UTC days, including today. The worker prunes old aggregates
through its regular cleanup loop. Missing prices and missing token counts
are separate counters. A failed model request can still have a known cost.
Completion and latency measure transport through JSON decoding. Application
validation happens afterward.

Leave both budget settings unset for observation. To enable admission with
LiteLLM, choose a daily limit and a positive reservation covering the most
expensive permitted request. For example, 10000000 and 100000 mean a ten
dollar daily budget and ten cents reserved per call. A zero limit blocks
all paid gateway attempts. Budget mode rejects Mem0 configurations.

1. PostgreSQL serializes reservations across replicas. If reported spend
   plus holds plus the new reservation exceeds the limit, the gateway
   rejects before contacting the provider.
2. A known price replaces the hold. A network failure, missing price or
   interrupted settlement leaves the reservation held for that UTC day.
   Inspect unpriced calls and started minus completed before changing limits.
3. Check the upstream billing records before reconciling any difference.
   Requests already admitted can cost more than their hold. Use provider
   limits for a hard ceiling. Changing day resets admission automatically.

For rollback, disable both budget settings and the OTLP endpoint, then
restart all processes. Older code can leave the additive table in place.

## Evaluation

Run `npm run eval` for the offline lexical retrieval suite. It uses the
production BM25 ranker on [synthetic examples](../eval/cases.json).
CI uploads evaluation.json. No remote model or production memory is needed.
The nine queries measure mean recall and reciprocal rank at two. A negative
case scores one only for an empty result.

The regression gate compares each query with its versioned baseline. Case
five uses the ambiguous word “cover”. Its baseline is 0.5 for both measures
because the rent example outranks a document cover. Other cases require
1.0. The initial mean is 0.9444 for both metrics. The separate quality
target requires recall of 0.95 and MRR of 0.90. A green regression gate can
therefore coexist with retrievalTargetMet=false. Review fixture and
baseline changes in code review. This small suite cannot estimate production
quality or vector recall.

Run `npm run eval:live` only with a migrated database and an approved model
gateway. It also runs four synthetic selector and reviewer cases, including
an injected instruction and an abstention case. Each case makes at most
two billable requests charged to partner. Exact set agreement must be
100 percent. Offline reports leave reviewExact null. Vitest exercises the
scorer using scripted passing and failing models. A failed command or
nonzero exit should block promotion until investigated.
