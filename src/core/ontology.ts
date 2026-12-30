import { z } from 'zod';
import schema from './ontology.generated.json' with { type: 'json' };
import { AppError } from './errors.ts';

export const ONTOLOGY_VERSION = schema.version;
export type EntityType = keyof typeof schema.entities;
type RelationType = keyof typeof schema.relations;
export const ENTITY_TYPES = Object.keys(schema.entities) as EntityType[];
export const RELATION_TYPES = Object.keys(schema.relations) as RelationType[];

interface Field {
  name: string;
  type: string;
  required: boolean;
  maxLength?: number;
  raw?: boolean;
  enum?: string[];
  default?: string;
}

function validator(field: Field) {
  let value: z.ZodType<string>;
  if (field.type === 'date') value = z.iso.date();
  else if (field.type !== 'string') throw new Error('Unsupported ontology field type');
  else if (field.enum) value = z.enum(field.enum);
  else value = (field.raw ? z.string() : z.string().trim().min(1)).max(field.maxLength ?? 500);
  if (field.default !== undefined) return value.default(value.parse(field.default));
  return field.required ? value : value.optional();
}

function objectSchema(fields: Field[]) {
  return z.strictObject(Object.fromEntries(fields.map((f) => [f.name, validator(f)])));
}

export const ENTITY_SCHEMAS = Object.fromEntries(
  ENTITY_TYPES.map((name) => [name, objectSchema(schema.entities[name])]),
) as Record<EntityType, ReturnType<typeof objectSchema>>;

export function relationLimits(type: string, from: EntityType, to: EntityType) {
  if (!Object.hasOwn(schema.relations, type)) throw new AppError(400, 'unknown_relation', 'Unknown relation');
  const rule = schema.relations[type as RelationType];
  if (!rule.sources.includes(from) || !rule.targets.includes(to)) {
    throw new AppError(400, 'invalid_relation', 'The relation does not support these entity types');
  }
  return {
    singleTarget: ['many_to_one', 'one_to_one'].includes(rule.cardinality),
    singleSource: ['one_to_many', 'one_to_one'].includes(rule.cardinality),
  };
}

/** Apply create defaults only on creation. */
export function parsePatch(type: EntityType, patch: Record<string, unknown>): Record<string, unknown> {
  const parsed = ENTITY_SCHEMAS[type].partial().parse(patch);
  return Object.fromEntries(Object.keys(patch).map((k) => [k, parsed[k]]));
}
