import { z } from 'zod';
import { AgentRuntime, ToolRegistry } from './agents.ts';
import type { Model } from './model.ts';

/** Agents select references only. Generated prose can never become a Twin memory. */
export async function reviewMemories(model: Model, topic: string, snippets: string[], boundaries: string[]) {
  if (!snippets.length) return [];
  const ids = snippets.map((_, index) => index);
  const material = (indices: number[]) => indices.map(i => ({ label: 'memory-' + i, text: snippets[i]! }));
  const tools = new ToolRegistry().register('twin-summaries', ctx => ctx.memories());
  const runtime = new AgentRuntime(model, tools, [
    { id: 'selector', role: 'Select only memories directly relevant to the simulation topic.', tools: ['twin-summaries'] },
    { id: 'reviewer', role: 'Reject irrelevant, contradictory or sensitive selections. Respect every decision boundary.', tools: [] },
  ]);
  const context = { sources: async () => [], memories: async () => material(ids) };
  async function select(agent: string, allowed: number[]) {
    const first = agent === 'selector';
    const answer = await runtime.execute(agent, {
      app: 'partner', instruction: 'Return only a JSON array of integer memory IDs from supplied labels. Use [] if unsure.',
      parents: [{ label: 'topic', text: topic }, ...boundaries.map(text => ({ label: 'boundary', text })),
        ...(first ? [] : material(allowed))],
      tools: first ? ['twin-summaries'] : [], context,
    });
    const selected = z.array(z.number().int().refine(i => allowed.includes(i))).max(8).parse(JSON.parse(answer));
    return [...new Set(selected)];
  }
  const shortlist = await select('selector', ids);
  if (!shortlist.length) return [];
  return (await select('reviewer', shortlist)).map(i => snippets[i]!);
}
