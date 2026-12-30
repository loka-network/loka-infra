import { afterAll, beforeAll, expect, it } from 'vitest';
import { ENTITY_SCHEMAS, parsePatch } from '../src/core/ontology.ts';
import { errorOf, setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => void (t = await setup()));
afterAll(() => t.db.end());

it('preserves strict fields, dates and create-only defaults', () => {
  expect(ENTITY_SCHEMAS.task.parse({ title: ' A ' })).toEqual({ title: 'A', status: 'todo' });
  expect(ENTITY_SCHEMAS.document.parse({ title: 'A' }).content).toBe('');
  expect(parsePatch('document', { title: 'B' })).toEqual({ title: 'B' });
  expect(parsePatch('document', { content: '  raw  ' })).toEqual({ content: '  raw  ' });
  for (const patch of [{ dueDate: '2025-02-29' }, { status: 'active' }, { unknown: true }]) {
    expect(() => parsePatch('task', patch)).toThrow();
  }
});

it('enforces concrete endpoints and the canonical project', async () => {
  const { chat, project } = await t.scene();
  const task = await chat.createEntity({ type: 'task', projectId: project.id, data: { title: 'Review' } });
  const other = await chat.createEntity({ type: 'project', data: { name: 'Other' } });
  await chat.relate(task.id, 'belongs_to', project.id);
  expect((await errorOf(chat.relate(task.id, 'belongs_to', other.id))).code).toBe('project_mismatch');
  expect((await errorOf(chat.relate(task.id, 'assigned_to', project.id))).code).toBe('invalid_relation');
  expect((await errorOf(chat.relate(project.id, 'derived_from', task.id))).code).toBe('invalid_relation');
});

it('serializes competing assignments and permits an identical retry', async () => {
  const { chat, project } = await t.scene();
  const task = await chat.createEntity({ type: 'task', projectId: project.id, data: { title: 'Review' } });
  const people = await Promise.all(['A', 'B'].map((name) =>
    chat.createEntity({ type: 'person', projectId: project.id, data: { name } })));
  const assign = (id: string) => chat.relate(task.id, 'assigned_to', id);
  const results = await Promise.allSettled(people.map((p) => assign(p.id)));
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { status: 409, code: 'relation_cardinality' } },
  ]);
  await assign(people[results.findIndex((r) => r.status === 'fulfilled')]!.id);
  expect((await chat.relations(task.id)).items).toHaveLength(1);
});

it('flags legacy invalid edges without changing them', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../ontology/audit.v1.sql', import.meta.url), 'utf8');
  const { ws, project } = await t.scene();
  await t.db.query("insert into relations (workspace_id, from_id, type, to_id, created_by) values ($1,$2,'assigned_to',$2,'legacy')", [ws, project.id]);
  expect((await t.db.query(sql)).rows).toEqual([
    { workspace_id: ws, from_id: project.id, type: 'assigned_to', to_id: project.id },
  ]);
});
