# Memory retrieval and LiteLLM

## Workspace memory lifecycle

```mermaid
flowchart TD
  A[Authorized source] --> B[Request extraction]
  B --> C[Worker proposes candidates]
  C --> D{Owner review}
  D -->|Reject| E[No active memory]
  D -->|Accept or edit and accept| F[(PostgreSQL memories)]
  G[Manual memory] --> F
  F --> H[Postgres keyword search]
  F --> I[Optional index synchronization]
  I --> J[Hybrid vector search or Mem0]
  J --> K[Check current records and permissions]
  H --> K
  K --> L[Visible active memories]
```

Treat index matches as candidates. The [memory module](../src/modules/memories.ts) checks current records so expired or superseded entries cannot become authoritative through stale search hits. [Twin collaboration](twin.md) reads delegated context separately.

Choose the same MEMORY_INDEX on the API and all workers. The default postgres mode works without a model or a vector extension. Run npm run migrate before deploying this release. Migration 004 creates a GIN index on memory text. Schedule a maintenance window for large tables because index creation can block writes.

| Mode | Retrieval | External processing |
| --- | --- | --- |
| postgres | PostgreSQL full text and BM25 | No embedding calls |
| pgvector | BM25 and cosine similarity combined with reciprocal rank fusion | Saved memory text and search queries go to the configured embedding provider |
| mem0 | Existing Mem0 adapter | Uses its own model and vector clients |

## How ranking works

The [ranking functions](../src/modules/recall.ts) port BM25 (k1 = 1.4, b = 0.75) and reciprocal rank fusion (k = 60) from [Loka Platform 996b1ca](https://github.com/loka-network/loka-platform/blob/996b1ca/services/memory/loka_memory/recall.py#L57-L89). The test suite includes a reference ranking produced by that Python revision.

Postgres searches the full project history before selecting candidates. A simple full-text query matches any query term, with an additional substring path for CJK character pairs. BM25 statistics use the selected candidates, at least 256 slots, rather than the whole corpus. Hybrid search combines the two lists over a minimum window of 24, expanding the window for larger requests. The default minimum cosine similarity is 0.3. Tune it against labeled queries for your embedding model. Exact cosine scans suit small projects. Benchmark before enabling large workspaces.

The index returns IDs. The service reloads current rows and checks workspace, project, expiry, corrections and grants before returning content. Filtering after ranking can return fewer results than requested. Candidate confirmation remains unchanged. The digital twin's automatic promotion, decay, graph traversal and personality scoring are outside this integration.

## Run the optional gateway

The sample routes two aliases to an OpenAI-compatible upstream. Run the gateway in a separate environment. Supply secrets through the environment or a secret manager. Use a trusted upstream approved to process your data, including private memories. Enabling embeddings sends all live saved memories for indexing, independent of cross-app read grants. Keep postgres mode if that processing is not authorized.

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install 'litellm[proxy]==1.116.0'
export UPSTREAM_BASE_URL=https://api.openai.com/v1
# Set UPSTREAM_API_KEY and LITELLM_MASTER_KEY in the gateway environment.
.venv/bin/litellm --config integrations/litellm/config.yaml --host 127.0.0.1 --port 4000
```

Use a scoped gateway key for the application in a shared deployment. Keep upstream credentials in the gateway. Set DATABASE_URL and AUTH_JWT_SECRET as usual. Add these settings to the application's untracked .env file and supply MODEL_API_KEY securely.

```dotenv
MODEL_PROVIDER=litellm
MODEL_BASE_URL=http://127.0.0.1:4000/v1
MODEL_NAME=loka-chat
MEMORY_INDEX=pgvector
EMBEDDING_MODEL=loka-embedding-v1
EMBEDDING_DIMS=1536
MEMORY_MIN_SIMILARITY=0.3
```

EMBEDDING_DIMS validates the upstream output size. It does not resize embeddings. Each successful LiteLLM call emits a model.usage JSON log with application, route, model alias, latency, tokens and optional gateway-reported USD cost. Missing usage or cost is null. These logs are operational estimates. They do not enforce billing limits or include prompts.

## Enable hybrid search

1. Stop old workers before queueing backfill. Use a PostgreSQL installation with the vector extension available, such as the postgres service in docker-compose.yml.
2. Run the commands below. The smoke check sends synthetic inputs to both configured routes and may incur upstream charges. The setup command needs permission to enable the extension and create the table.
3. Start the API and worker with the same configuration. Monitor memory.sync retries and dead jobs. Estimate embedding costs before backfilling large datasets.

```sh
npm run migrate
npm run gateway:smoke
npm run vector:setup
npm run start:worker
# In a second terminal
npm run start:api
```

Setup queues missing or mismatched live vectors using the existing outbox. Pending and leased sync jobs are reused. Repeat after changing the embedding alias or dimension. Always change the alias when changing the underlying embedding model, even if the dimension stays the same. One vector is stored per memory. Deleting the memory cascades to its vector. Superseded entries are excluded immediately and removed asynchronously.

Query embedding failures fall back to lexical search. Indexing errors follow normal outbox retries. A missing vector table fails startup in hybrid mode. To roll back, set MEMORY_INDEX=postgres on the API and workers and restart them. Stored vectors remain until their parent rows are deleted or the table is explicitly retired.

## Verification

Run npm run check on Node 24. Tests use embedded PostgreSQL, PGlite with the real vector extension and a local HTTP fixture. They cover ranking, older memories, cross-app revocation, embedding errors, deletion and repeated setup. The separate gateway smoke command exercises a running proxy.
