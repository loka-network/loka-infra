import { z } from 'zod';

const blank = (v: unknown) => (v === '' ? undefined : v);
const opt = <T extends z.ZodType>(s: T) => z.preprocess(blank, s.optional());

const Env = z
  .object({
    NODE_ENV: z.string().default('development'),
    DATABASE_URL: z.string().min(1),
    PORT: z.coerce.number().int().default(8787),
    AUTH_JWT_SECRET: z.string().min(32, 'AUTH_JWT_SECRET must be at least 32 characters'),
    TASK_RUNNER: z.enum(['inline', 'hatchet']).default('inline'),
    /** How long a worker may be silent before another worker takes over its jobs. */
    WORKER_LEASE_MS: z.coerce.number().int().min(1000).default(30_000),
    /** Per user and UTC day. 0 switches the feature off. */
    DAILY_RUN_LIMIT: z.coerce.number().int().min(0).default(50),
    DAILY_EXTRACTION_LIMIT: z.coerce.number().int().min(0).default(200),
    /** Enables GET /internal/stats when set. */
    OPS_TOKEN: opt(z.string().min(24)),
    MEMORY_INDEX: z.enum(['postgres', 'mem0']).default('postgres'),
    MODEL_PROVIDER: z.enum(['stub', 'openai-compatible']).default('stub'),
    MODEL_BASE_URL: opt(z.url()),
    MODEL_API_KEY: opt(z.string()),
    MODEL_NAME: opt(z.string()),
    EMBEDDING_MODEL: opt(z.string()),
    EMBEDDING_DIMS: opt(z.coerce.number().int().positive()),
  })
  .superRefine((e, ctx) => {
    const need = (keys: (keyof typeof e)[], why: string) => {
      for (const k of keys) if (e[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `Required by ${why}` });
    };
    if (e.MODEL_PROVIDER === 'openai-compatible') need(['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME'], 'openai-compatible models');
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
