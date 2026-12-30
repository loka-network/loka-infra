# Release readiness

Use this checklist to distinguish repository coverage from deployment evidence. Production traffic, cost and memory quality still require a separate pilot.

| Phase | Implementation | Evidence required before expansion |
|---|---|---|
| 1 | [Ontology](ontology.md) | Check generated artifact and compare deployed ontologyVersion with the client contract |
| 2 | [Memory](memory.md) | Verify index backfill, retrieval relevance and revoked access against the selected backend |
| 3 | [Agents and Hatchet](workflows.md) | Exercise retries and worker recovery with the deployed workflow definitions |
| 4 | [Product bridge](twin.md#request-contracts) | Confirm proxy routing and separate service credentials |
| 5 | [Delegation](twin.md#follow-one-simulation) | Verify account isolation, receipt handling and revocation |
| 6 | [Operations](operations.md) | Reconcile gateway costs with provider bills and review unpriced requests |
| 7 | [Control plane](control-plane.md) | Verify operator access, policy history and rollback on the migrated database |
| 8 | [Pilot](twin.md#acceptance-and-rollback) | Compare pilot and direct traffic before increasing exposure |

## Reproducible checks

Run from the repository root with the [development prerequisites](../README.md#quick-start) and the [ontology test environment](ontology.md).

```sh
python ontology/build.py --check
(cd ontology && python -m pytest -q)
TEST_HATCHET=1 npm run check
npm run eval
```

Review `retrievalTargetMet` separately from the evaluation exit code. A regression check can pass while recall remains below target. At revision e89359a, nine offline cases produced Recall@2 of 94.44% (target 95%) and MRR@2 of 94.44% (target 90%). Synthetic retrieval cases cannot establish relevance for real Twin owners.

## Pilot record

Record deployed revisions, UTC window, eligible users, requests per route, error and timeout rates, p95 latency, priced spend per successful simulation and the unpriced fraction. Compare like workloads. Capture owner judgments of relevance and unsupported memories with consent. Keep raw prompts and tokens out of the release record. Agree on thresholds and a rollback owner before enabling traffic.
