# Roadmap

## Phase 1: LokaChat to parallel agents to LokaWord

Done and covered by automated tests:

- [x] Shared data format, grants and access log
- [x] Ontology, relations, field-level merging and conflicts
- [x] Memories: create, correct, delete, search
- [x] Memories proposed by AI and confirmed by the user
- [x] Three parallel steps with crash recovery and idempotency
- [x] Daily limits per user for runs and extractions
- [x] Data export, erasure and automatic cleanup of expired data
- [x] Operational statistics
- [x] Nostr: encrypted change notices to devices, and tasks from partner organizations
- [x] HTTP API, paging, client and demo

Remaining:

- [ ] Connect the real accounts and screens of LokaChat and LokaWord
- [ ] Check output quality with a real AI model
- [ ] Deploy a Nostr relay and test with it (tests use a local relay built on a separate library)
- [ ] Add entity and relation extraction by AI
- [ ] Validate production Hatchet deployment and capacity
- [ ] Try the Docker Compose file (never executed)

## Required before launch

- [ ] Confirm that both apps use the same user ids
- [ ] Database encryption, backups and a tested restore
- [ ] Request rate limiting at the gateway, and a spending cap in tokens or money
- [ ] Dashboards and alerts based on `/internal/stats`
- [ ] Confirm the AI provider's data retention policy
- [ ] Legal review of the privacy policy and consent text
- [ ] Row-level security in Postgres as a second line of defense
- [ ] Load test with realistic traffic

## Phase 2 and 3 infrastructure

- [x] Compile the shared ontology and validate entity and relation writes
- [x] Integrate hybrid memory retrieval and LiteLLM
- [x] Register agents, scoped tools and versioned DAGs
- [x] Run built-in workflows on an embedded Hatchet engine

## Future client capabilities

- Mobile app that holds the user's keys
- End-to-end encrypted private space
- Live document editing with Yjs
- LAN nodes that keep working offline

## Future services

- Paid agent services for external customers
- Private deployment for companies

## Last: cash flow exchange

Connected only after legal approval. Its ledger and matching always stay separate; this layer reads only results approved for disclosure.
