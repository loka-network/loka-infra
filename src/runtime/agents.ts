import { agentTrace, observed } from './trace.ts';
import { z } from 'zod';
import type { App } from '../core/types.ts';
import { AppError } from '../core/errors.ts';
import type { Model } from './model.ts';

export const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const agentSchema = z.strictObject({
  id: identifier,
  role: z.string().trim().min(1).max(2000),
  tools: z.array(identifier).max(8),
});
export type Agent = z.infer<typeof agentSchema>;
export type Material = { label: string; text: string };
export interface ToolContext {
  sources(): Promise<Material[]>;
  memories(): Promise<Material[]>;
}
type Tool = (context: ToolContext) => Promise<Material[]>;

/** Only trusted server code can install handlers. Tools receive scoped readers, never a DB pool. */
export class ToolRegistry<Handler extends (...args: never[]) => Promise<unknown> = Tool> {
  private handlers = new Map<string, Handler>();

  register(name: string, handler: Handler) {
    identifier.parse(name);
    if (this.handlers.has(name)) throw new Error('Duplicate tool: ' + name);
    this.handlers.set(name, handler);
    return this;
  }

  names() { return [...this.handlers.keys()]; }

  resolve(name: string): Handler {
    const tool = this.handlers.get(name);
    if (!tool) throw new AppError(400, 'unknown_tool', 'Unknown tool: ' + name);
    return tool;
  }
}

export function defaultTools() {
  return new ToolRegistry()
    .register('selected-sources', (ctx) => ctx.sources())
    .register('project-memory', (ctx) => ctx.memories());
}

export class AgentRuntime {
  private agents = new Map<string, Agent>();
  constructor(private model: Model, private tools: ToolRegistry, definitions: Agent[]) {
    for (const definition of definitions) {
      const agent = agentSchema.parse(definition);
      if (this.agents.has(agent.id)) throw new Error('Duplicate agent: ' + agent.id);
      if (new Set(agent.tools).size !== agent.tools.length) throw new Error('Duplicate tool for ' + agent.id);
      for (const name of agent.tools) tools.resolve(name);
      this.agents.set(agent.id, agent);
    }
  }

  list() { return [...this.agents.values()]; }
  toolNames() { return this.tools.names(); }

  get(id: string) {
    const agent = this.agents.get(id);
    if (!agent) throw new AppError(400, 'unknown_agent', 'Unknown agent: ' + id);
    return agent;
  }

  async execute(id: string, request: {
    app: App | 'partner'; instruction: string; parents: Material[]; tools: string[]; context: ToolContext;
  }) {
    const agent = this.get(id);
    const handlers = request.tools.map((name) => {
      if (!agent.tools.includes(name)) throw new AppError(403, 'tool_denied', 'Tool is not allowed for this agent');
      return this.tools.resolve(name);
    });
    return agentTrace(id, async () => {
      const inputs = await Promise.all(handlers.map((handler, i) =>
        observed('tool.read', { tool: request.tools[i]! }, async span => {
          const result = await handler(request.context);
          span.setAttribute('loka.items', result.length);
          return result;
        })));
      return this.model.generate({
        app: request.app, instruction: request.instruction, role: agent.role,
        material: [...request.parents, ...inputs.flat()],
      });
    });
  }
}
