import { z } from 'zod';

const blank = (v: unknown) => (v === '' ? undefined : v);
const opt = <T extends z.ZodType>(s: T) => z.preprocess(blank, s.optional());
const list = <T extends z.ZodType>(s: T) =>
  z.preprocess((v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v), z.array(s).default([]));
const HEX64 = /^[0-9a-f]{64}$/;

const Env = z
  .object({
    NODE_ENV: z.string().default('development'),
    DATABASE_URL: z.string().min(1),
    PORT: z.coerce.number().int().default(8787),
    AUTH_JWT_SECRET: z.string().min(32, 'AUTH_JWT_SECRET must be at least 32 characters'),
    TWIN_GATEWAY_URL: opt(z.url().refine((v) => {
      const u = new URL(v);
      return !u.username && !u.password && !u.search && !u.hash &&
        (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)));
    })),
    TWIN_CHAT_KEY: opt(z.string().min(32)),
    TWIN_MEMORY_REVIEW: z.enum(['0', '1']).default('0'),
    TWIN_WORLD_KEY: opt(z.string().min(32)),
    WORKFLOW_FILE: opt(z.string()),
    TASK_RUNNER: z.enum(['inline', 'hatchet']).default('inline'),
    /** How long a worker may be silent before another worker takes over its jobs. */
    WORKER_LEASE_MS: z.coerce.number().int().min(1000).default(30_000),
    /** Per user and UTC day. 0 switches the feature off. */
    DAILY_RUN_LIMIT: z.coerce.number().int().min(0).default(50),
    DAILY_EXTRACTION_LIMIT: z.coerce.number().int().min(0).default(200),
    /** Enables GET /internal/stats when set. */
    CONTROL_PLANE: z.enum(['0', '1']).default('0'),
    CONTROL_ADMIN_TOKEN: opt(z.string().min(32)),
    CONTROL_CHAT_MODELS: list(z.string().min(1).max(120)),
    OPS_TOKEN: opt(z.string().min(24)),
    /** Comma-separated relay addresses. Change notices and partner tasks are off when empty. */
    NOSTR_RELAYS: list(z.url({ protocol: /^wss?$/ })),
    NOSTR_SECRET_KEY: opt(z.string().regex(HEX64, 'Must be 64 lowercase hex characters')),
    /** Comma-separated public keys that may send tasks to our agent. */
    NOSTR_PARTNERS: list(z.string().regex(HEX64, 'Each key must be 64 lowercase hex characters')),
    DAILY_PARTNER_TASK_LIMIT: z.coerce.number().int().min(0).default(100),
    MEMORY_INDEX: z.enum(['postgres', 'mem0', 'pgvector']).default('postgres'),
    MODEL_PROVIDER: z.enum(['stub', 'openai-compatible', 'litellm']).default('stub'),
    MODEL_DAILY_BUDGET_MICROS: opt(z.coerce.number().int().nonnegative()),
    MODEL_CALL_RESERVE_MICROS: opt(z.coerce.number().int().positive()),
    MODEL_BASE_URL: opt(z.url()),
    MODEL_API_KEY: opt(z.string()),
    MODEL_NAME: opt(z.string()),
    MEMORY_MIN_SIMILARITY: z.coerce.number().min(0).max(1).default(0.3),
    EMBEDDING_MODEL: opt(z.string()),
    EMBEDDING_DIMS: opt(z.coerce.number().int().positive()),
  })
  .superRefine((e, ctx) => {
    const need = (keys: (keyof typeof e)[], why: string) => {
      for (const k of keys) if (e[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `Required by ${why}` });
    };
    if (e.CONTROL_PLANE === '1' && !e.OPS_TOKEN && !e.CONTROL_ADMIN_TOKEN)
      ctx.addIssue({ code: 'custom', message: 'Configure a control plane credential' });
    if (e.CONTROL_PLANE === '1' && e.OPS_TOKEN && [e.AUTH_JWT_SECRET, e.TWIN_CHAT_KEY, e.TWIN_WORLD_KEY, e.MODEL_API_KEY].includes(e.OPS_TOKEN))
      ctx.addIssue({ code: 'custom', message: 'Use a distinct operations token' });
    if (e.CONTROL_ADMIN_TOKEN && [e.OPS_TOKEN, e.AUTH_JWT_SECRET, e.TWIN_CHAT_KEY, e.TWIN_WORLD_KEY, e.MODEL_API_KEY].includes(e.CONTROL_ADMIN_TOKEN))
      ctx.addIssue({ code: 'custom', message: 'Use a distinct control plane admin token' });
    if (e.MODEL_DAILY_BUDGET_MICROS !== undefined) {
      need(['MODEL_CALL_RESERVE_MICROS'], 'model budget');
      if (e.MODEL_PROVIDER !== 'litellm' || e.MEMORY_INDEX === 'mem0')
        ctx.addIssue({ code: 'custom', message: 'Model budgets require LiteLLM and a managed memory index' });
    }
    if (e.TWIN_GATEWAY_URL) {
      need(['TWIN_CHAT_KEY', 'TWIN_WORLD_KEY'], 'Twin bridge');
      if (e.TWIN_CHAT_KEY === e.TWIN_WORLD_KEY) ctx.addIssue({ code: 'custom', message: 'Use separate Twin keys' });
    }
    if (e.NOSTR_RELAYS.length) need(['NOSTR_SECRET_KEY'], 'NOSTR_RELAYS');
    if (e.MODEL_PROVIDER !== 'stub') need(['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME'], 'openai-compatible models');
    if (e.MEMORY_INDEX === 'pgvector')
      need(['MODEL_BASE_URL', 'MODEL_API_KEY', 'EMBEDDING_MODEL', 'EMBEDDING_DIMS'], 'pgvector');
    if (e.MEMORY_INDEX === 'mem0')
      need(['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME', 'EMBEDDING_MODEL', 'EMBEDDING_DIMS'], 'Mem0');
    if (e.NODE_ENV === 'production' && e.MODEL_PROVIDER === 'stub')
      ctx.addIssue({ code: 'custom', path: ['MODEL_PROVIDER'], message: 'The stub model is not allowed in production' });
  });

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = Env.safeParse(env);
  if (!r.success) throw new Error(`Invalid configuration:\n${z.prettifyError(r.error)}`);
  return r.data;
}
