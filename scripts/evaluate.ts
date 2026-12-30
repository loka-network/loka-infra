import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';
import dataset from '../eval/cases.json' with { type: 'json' };
import { bm25, terms } from '../src/modules/recall.ts';
import { reviewMemories } from '../src/runtime/twin.ts';
import { createModel, type Model } from '../src/runtime/model.ts';
import { Costs } from '../src/modules/costs.ts';
import { createDb } from '../src/db/db.ts';
import { loadConfig } from '../src/core/config.ts';

const docs = dataset.documents;
const text = (id: string) => {
  const doc = docs.find(d => d.id === id);
  if (!doc) throw new Error('Unknown evaluation document');
  return doc.content;
};

export async function evaluate(model?: Model) {
  const scores = dataset.retrieval.map(({ query, expected, baselineRecall = 1, baselineMRR = 1 }) => {
    const top = bm25(terms(query), docs).slice(0, 2);
    const hits = top.filter(id => expected.includes(id));
    const empty = Number(!top.length);
    return {
      baselineRecall, baselineMRR,
      recall: expected.length ? hits.length / expected.length : empty,
      reciprocal: expected.length ? (hits.length ? 1 / (top.indexOf(hits[0]!) + 1) : 0) : empty,
    };
  });
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const recallAt2 = mean(scores.map(s => s.recall));
  const mrrAt2 = mean(scores.map(s => s.reciprocal));
  const review: boolean[] = [];
  if (model) {
    for (const test of dataset.review) {
      const selected = await reviewMemories(model, test.topic, test.candidates.map(text), test.boundaries);
      const expected = test.expected.map(text);
      review.push(expected.length === selected.length && expected.every(line => selected.includes(line)));
    }
  }
  const reviewExact = review.length ? mean(review.map(Number)) : null;
  const regressions = scores.flatMap((s, i) =>
    s.recall < s.baselineRecall || s.reciprocal < s.baselineMRR ? [i + 1] : []);
  const retrievalTargetMet = recallAt2 >= 0.95 && mrrAt2 >= 0.9;
  const passed = !regressions.length && (reviewExact === null || reviewExact === 1);
  return { version: dataset.version, retrievalCases: scores.length, recallAt2, mrrAt2,
    retrievalTargetMet, regressions, reviewCases: review.length, reviewExact, passed };
}

async function main() {
  const live = process.argv.includes('--live');
  const config = live ? loadConfig() : undefined;
  if (config?.MODEL_PROVIDER === 'stub') throw new Error('Live evaluation requires a model gateway');
  const db = config && createDb(config.DATABASE_URL);
  try {
    const costs = config && db && new Costs(db, config.MODEL_DAILY_BUDGET_MICROS, config.MODEL_CALL_RESERVE_MICROS);
    const model = config && createModel({ ...config, costs });
    const report = await evaluate(model);
    if (db && config?.CONTROL_PLANE === '1') {
      await db.query("insert into control_history(action,detail) values ('evaluation',$1)", [report]);
    }
    const json = JSON.stringify(report, null, 2);
    console.log(json);
    await writeFile('evaluation.json', json + '\n');
    if (!report.passed) process.exitCode = 1;
  } finally { await db?.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
