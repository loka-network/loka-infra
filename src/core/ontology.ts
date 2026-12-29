import { z } from 'zod';

const text = (max = 500) => z.string().trim().min(1).max(max);

/** The phase 1 ontology. Memory is the fifth kind; it needs search, so it has its own table. */
export const ENTITY_SCHEMAS = {
  person: z.strictObject({ name: text(), note: text(2000).optional() }),
  project: z.strictObject({
    name: text(),
    goal: text(2000).optional(),
    budget: text().optional(),
    dueDate: z.iso.date().optional(),
    status: z.enum(['active', 'done', 'archived']).optional(),
  }),
  document: z.strictObject({ title: text(), content: z.string().max(500_000).default('') }),
  task: z.strictObject({
    title: text(),
    status: z.enum(['todo', 'doing', 'done']).default('todo'),
    dueDate: z.iso.date().optional(),
  }),
} as const;

export type EntityType = keyof typeof ENTITY_SCHEMAS;
export const ENTITY_TYPES = Object.keys(ENTITY_SCHEMAS) as [EntityType, ...EntityType[]];
export const RELATION_TYPES = ['belongs_to', 'mentions', 'assigned_to', 'derived_from'] as const;

/** Keeps only fields the caller sent, so partial() cannot slip default values into the patch. */
export function parsePatch(type: EntityType, patch: Record<string, unknown>): Record<string, unknown> {
  const parsed = ENTITY_SCHEMAS[type].partial().parse(patch) as Record<string, unknown>;
  return Object.fromEntries(Object.keys(patch).map((k) => [k, parsed[k]]));
}
