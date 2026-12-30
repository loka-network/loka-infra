import json

import pytest

from build import OUTPUT, SOURCE, compile_schema
from loka_ontology import OntologyEngine, load_ontology


def test_runtime_contract_matches_engine():
    engine = OntologyEngine(load_ontology(SOURCE))
    contract = json.loads(OUTPUT.read_text())
    assert contract == compile_schema(SOURCE.read_text())
    assert set(contract["entities"]) == {"person", "project", "task", "document"}
    for name, rule in contract["relations"].items():
        rel = engine.relation(name)
        for entity in contract["entities"]:
            assert (entity in rule["sources"]) == engine.is_subtype(entity, rel.from_type)
            assert (entity in rule["targets"]) == engine.is_subtype(entity, rel.to_type)
        assert bool(engine.validate_links(name, [("a", "x"), ("a", "y")])) == (
            rule["cardinality"] in ("many_to_one", "one_to_one")
        )


@pytest.mark.parametrize("change", [
    "actions: []",
    "  - {name: mentions, from: task, to: person}",
    "  - {name: unknown, from: task, to: missing}",
])
def test_invalid_or_unsupported_schema_fails_build(change):
    with pytest.raises(ValueError):
        compile_schema(SOURCE.read_text() + change + "\n")
