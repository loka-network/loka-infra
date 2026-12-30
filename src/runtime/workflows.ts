import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../core/errors.ts';
import { agentSchema, AgentRuntime, defaultTools, identifier } from './agents.ts';
import type { Model } from './model.ts';
import builtins from './workflows.json' with { type: 'json' };

export const DEFAULT_WORKFLOW = 'draft-document';
const stepSchema = z.strictObject({
  id: identifier, agent: identifier,
  tools: z.array(identifier).max(8).default([]),
  dependsOn: z.array(identifier).max(31).default([]),
});
const definition = z.strictObject({
  id: identifier, version: z.number().int().positive().max(999999),
  output: identifier, steps: z.array(stepSchema).min(1).max(32),
});
const bundle = z.strictObject({
  agents: z.array(agentSchema).max(128).default([]),
  workflows: z.array(definition).max(64).default([]),
});
export type Node = z.infer<typeof stepSchema>;
export type Workflow = z.infer<typeof definition>;
export interface Plan extends Workflow {
  digest: string;
  layers: Node[][];
}

function compile(flow: Workflow, runtime: AgentRuntime): Plan {
  const ids = new Set(flow.steps.map((s) => s.id));
  if (ids.size !== flow.steps.length || ids.has('mark-failed')) throw new Error('Duplicate or reserved step id');
  const parents = new Set<string>();
  for (const step of flow.steps) {
    const agent = runtime.get(step.agent);
    if (new Set(step.tools).size !== step.tools.length || step.tools.some((t) => !agent.tools.includes(t)))
      throw new Error('Invalid tool selection for ' + step.id);
    if (new Set(step.dependsOn).size !== step.dependsOn.length) throw new Error('Duplicate dependency');
    for (const id of step.dependsOn) {
      if (!ids.has(id)) throw new Error('Unknown dependency: ' + id);
      parents.add(id);
    }
  }
  const done = new Set<string>();
  const layers: Node[][] = [];
  while (done.size < ids.size) {
    const ready = flow.steps.filter((s) => !done.has(s.id) && s.dependsOn.every((p) => done.has(p)));
    if (!ready.length) throw new Error('Cycle in workflow: ' + flow.id);
    layers.push(ready);
    for (const s of ready) done.add(s.id);
  }
  if (!ids.has(flow.output) || parents.has(flow.output) || parents.size !== ids.size - 1)
    throw new Error('Every step must lead to the single declared output');
  const agents = flow.steps.map((s) => runtime.get(s.agent));
  const digest = createHash('sha256').update(JSON.stringify([flow, agents])).digest('hex');
  return { ...flow, digest, layers };
}

export class Workflows {
  readonly runtime: AgentRuntime;
  private plans = new Map<string, Plan>();

  constructor(model: Model, extra: unknown = {}, tools = defaultTools()) {
    const custom = bundle.parse(extra);
    const base = bundle.parse(builtins);
    this.runtime = new AgentRuntime(model, tools, [...base.agents, ...custom.agents]);
    for (const flow of [...base.workflows, ...custom.workflows]) {
      if (this.plans.has(flow.id)) throw new Error('Duplicate workflow: ' + flow.id);
      this.plans.set(flow.id, compile(flow, this.runtime));
    }
  }

  list() { return [...this.plans.values()]; }

  get(id: string, digest?: string | null) {
    const plan = this.plans.get(id);
    if (!plan) throw new AppError(400, 'unknown_workflow', 'Unknown workflow');
    if (digest != null && plan.digest !== digest)
      throw new AppError(409, 'workflow_changed', 'Worker definition differs from the submitted workflow');
    return plan;
  }
}
