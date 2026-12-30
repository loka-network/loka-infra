import { afterAll, beforeAll, expect, it } from 'vitest';
import { bm25, fuse, terms } from '../src/modules/recall.ts';
import { setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => void (t = await setup()));
afterAll(() => t.db.end());

it('weights repeated terms and rewards agreement across rankings', () => {
  expect(bm25(terms('cost cost'), [
    { id: 'a', content: 'cost budget' }, { id: 'b', content: 'cost cost' },
  ])).toEqual(['b', 'a']);
  expect(fuse(3, ['a', 'b'], ['c', 'b'])).toEqual(['b', 'a', 'c']);
});

it('retrieves old facts, respects visibility and preserves CJK substring matching', async () => {
  const { chat, ws, project } = await t.scene();
  const fact = await chat.remember({ projectId: project.id, level: 'L2', content: 'Unusual forecast \u9879\u76ee\u9884\u7b97' });
  await t.db.query(
    `insert into memories (workspace_id, project_id, owner_id, origin_app, level, content)
     select $1, $2, 'ming', 'lokachat', 'L1', 'Routine update' from generate_series(1,1001)`, [ws, project.id]);
  for (const query of ['forecast', '\u9884\u7b97']) {
    expect((await chat.searchMemories(project.id, query)).items.map((m) => m.id)).toEqual([fact.id]);
  }
  await chat.addMember('other');
  expect((await t.client('other', 'lokachat').workspace(ws).searchMemories(project.id, 'forecast')).items).toEqual([]);
});

// Expected rankings from _rank(_bm25(...)) and _rank(_rrf(...)) at 996b1ca.
it('matches the Loka Platform reference rankings', () => {
  const docs = ['blue cover', 'project budget forecast', 'budget budget budget', 'forecast',
    'theory cost model', 'budget cover forecast blue'].map((content, i) => ({ content, id: String(i) }));
  const ranking = bm25(terms('budget forecast blue'), docs);
  expect(ranking).toEqual(['5', '1', '0', '2', '3']);
  expect(fuse(10, ranking, ['5', '4', '2', '3'])).toEqual(['5', '2', '3', '1', '4', '0']);
});
