"""Public surface of the embedded Loka Platform ontology engine."""
from .engine import OntologyEngine
from .loader import OntologyLoadError, load_ontology, load_ontology_str
from .model import BaseType, Cardinality, VerbClass
