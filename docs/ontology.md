# Loka core ontology

[Core v1](../ontology/core.v1.yaml) defines the contract for entity creation, partial updates and directed relation writes. The API and worker load [the compiled artifact](../src/core/ontology.generated.json) at startup. Python runs only during development and CI. GET /healthz reports the deployed ontologyVersion.

## From schema to write

```mermaid
flowchart LR
  A[core.v1.yaml] --> B[Python compiler]
  B --> C[ontology.generated.json]
  C --> D[TypeScript validator]
  E[Entity or relation request] --> D
  D -->|Valid shape| F[Apply project access and persistence checks]
  D -->|Invalid| G[Reject write]
```

For example, a task can be `assigned_to` a person. Reversing the endpoints changes the meaning and fails validation. A valid relation still requires authorization. The schema gives workspace clients a shared vocabulary. Twin consent and memory retrieval have separate enforcement paths.

## Source and scope

The build embeds the loader, model, engine and verb syntax modules from [loka-platform at 996b1ca](https://github.com/loka-network/loka-platform/tree/996b1ca8fee18d8dc75f9511440c0cff9c98120f/services/ontology). The local package exports a smaller interface. The engine, action, override and path tests use local copies of the upstream examples. When refreshing the engine, review changes to all four files together and rerun both suites.

The compiler resolves inherited properties and expands abstract endpoints to concrete entity types. It accepts the classic entity and relation format. Action execution, norms, inference, tenant-specific schemas and live editing are outside this contract. Unsupported declaration keys fail the build. Memory remains a separate resource.

The API applies strict field validation. Strings are trimmed, nonempty and limited to 500 characters unless overridden. The local extensions are abstract, maxLength, enum, raw and default. Raw document content preserves spaces and accepts an empty string. Dates use ISO calendar dates. Partial updates never populate omitted defaults.

## Relation writes

| Relation | Source | Target | Limit |
| --- | --- | --- | --- |
| belongs_to | person, task or document | project | One target matching the existing projectId |
| assigned_to | task | person | One target per task |
| derived_from | document | document | Multiple targets |
| mentions | Any concrete entity | Any concrete entity | Multiple targets |

Project membership comes from projectId. Adding a link cannot move an entity or grant access. The API checks workspace membership and endpoint permissions before evaluating the relation. Invalid endpoints return HTTP 400 (invalid_relation). An inconsistent parent returns HTTP 400 (project_mismatch). A competing assignment returns HTTP 409 (relation_cardinality). Repeating a valid edge is idempotent. There is no reassignment endpoint in this release.

The writer locks constrained entity rows in ID order before checking existing edges in a PostgreSQL transaction. This guarantee assumes all writers use the same service path. Direct SQL and earlier API versions bypass these checks.

## Build and verify

From the repository root, use Python 3.13 and Node 24.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r ontology/requirements.txt
python ontology/build.py
python ontology/build.py --check
(cd ontology && python -m pytest -q)
npm ci
npm run check
npm run demo
```

## Release and rollback

1. Edit the YAML and bump its version. Review changes to defaults, required properties and existing relations. Update the audit query and tests when changing constraints.
2. Generate the artifact and commit it alongside the source. CI checks for drift and runs both test suites.
3. Before deploying v1, run the read-only check below against the intended database. Review returned edge IDs with the data owner. Existing rows remain readable and unchanged. The query checks relations only.
4. Deploy matching API and worker builds. Drain earlier writers and repeat the audit after rollout. Check ontologyVersion on each instance.
5. To roll back, redeploy the previous application revision with its matching artifact. This release requires no database migration. Rolling back the application does not undo data written during deployment.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ontology/audit.v1.sql
```
