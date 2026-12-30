import { expect, it } from 'vitest';
import { evaluate } from '../scripts/evaluate.ts';
import { stubModel } from '../src/runtime/model.ts';

it('gates the production lexical ranker against versioned synthetic cases', async () => {
  expect(await evaluate()).toMatchObject({ passed: true, reviewExact: null });
});

it('scores both Twin agents and detects a model that always abstains', async () => {
  const replies = ['[0,1]', '[1]', '[0]', '[0]', '[2]', '[2]', '[]'];
  const passing = await evaluate({ ...stubModel, generate: async () => replies.shift()! });
  expect(passing).toMatchObject({ reviewExact: 1, passed: true });
  const failing = await evaluate({ ...stubModel, generate: async () => '[]' });
  expect(failing).toMatchObject({ reviewExact: 0.25, passed: false });
});
