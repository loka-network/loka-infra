"""Compile the supported Loka Platform subset for the TypeScript API."""
import argparse
import json
from pathlib import Path

import yaml
from loka_ontology import OntologyEngine, load_ontology_str

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "core.v1.yaml"
OUTPUT = ROOT.parent / "src/core/ontology.generated.json"


def check_keys(item, allowed):
    extra = item.keys() - set(allowed.split())
    if extra:
        raise ValueError(f"Unsupported keys: {sorted(extra)}")


def compile_schema(text):
    raw = yaml.safe_load(text)
    check_keys(raw, "version entities relations")
    if not raw.get("version"):
        raise ValueError("Missing schema version")
    engine = OntologyEngine(load_ontology_str(text))
    fields = {}
    for item in raw["entities"]:
        check_keys(item, "type subtype_of properties abstract")
        name = item["type"]
        if name in fields:
            raise ValueError(f"Duplicate entity: {name}")
        fields[name] = {}
        for prop in item.get("properties", []):
            check_keys(prop, "name type required raw maxLength enum default")
            if prop["type"] not in ("string", "date"):
                raise ValueError(f"Unsupported field: {prop}")
            if prop["type"] == "date":
                check_keys(prop, "name type required")
            if "enum" in prop:
                check_keys(prop, "name type required enum default")
                values = prop["enum"]
                if not isinstance(values, list) or not values or not all(isinstance(v, str) for v in values):
                    raise ValueError("Expected a nonempty string enum")
                if "default" in prop and prop["default"] not in values:
                    raise ValueError("Invalid enum default")
            if "maxLength" in prop and (type(prop["maxLength"]) is not int or prop["maxLength"] < 1):
                raise ValueError("Invalid maximum length")
            for flag in ("required", "raw"):
                if flag in prop and type(prop[flag]) is not bool:
                    raise ValueError(f"Invalid flag: {flag}")
            fields[name][prop["name"]] = prop

    entities = {}
    for item in raw["entities"]:
        if item.get("abstract"):
            continue
        name = item["type"]
        chain = [name, *engine.supertypes(name)]
        entities[name] = [
            {**next(fields[t][key] for t in chain if key in fields[t]),
             "type": prop.base_type.value, "required": prop.required}
            for key, prop in engine.properties_of(name).items()
        ]

    def endpoints(parent):
        types = [t for t in entities if engine.is_subtype(t, parent)]
        if not types:
            raise ValueError(f"No concrete endpoints for {parent}")
        return types

    relations = {}
    for item in raw["relations"]:
        check_keys(item, "name from to cardinality")
        rel = engine.relation(item["name"])
        if rel.name in relations:
            raise ValueError(f"Duplicate relation: {rel.name}")
        relations[rel.name] = dict(sources=endpoints(rel.from_type), targets=endpoints(rel.to_type),
                                   cardinality=rel.effective_cardinality.value)
    return dict(version=engine.version, entities=entities, relations=relations)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    result = json.dumps(compile_schema(SOURCE.read_text()), indent=2) + "\n"
    if args.check:
        if not OUTPUT.exists() or OUTPUT.read_text() != result:
            raise SystemExit("Stale ontology. Run python ontology/build.py")
    else:
        OUTPUT.write_text(result)
