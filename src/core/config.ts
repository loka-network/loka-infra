import { z } from 'zod';

const blank = (v: unknown) => (v === '' ? undefined : v);
const opt = <T extends z.ZodType>(s: T) => z.preprocess(blank, s.optional());

const Env = z
  .object({
    NODE_ENV: z.string().default('development'),
    DATABASE_URL: z.string().min(1),
    PORT: z.coerce.number().int().default(8787),
    AUTH_JWT_SECRET: z.string().min(32, 'AUTH_JWT_SECRET 至少 32 个字符'),
    TASK_RUNNER: z.enum(['inline', 'hatchet']).default('inline'),
    /** worker 失联多久后，任务由其他 worker 接手。 */
    WORKER_LEASE_MS: z.coerce.number().int().min(1000).default(30_000),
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
      for (const k of keys) if (e[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `${why} 需要设置它` });
    };
    if (e.MODEL_PROVIDER === 'openai-compatible') need(['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME'], '真实模型');
    if (e.MEMORY_INDEX === 'mem0')
      need(['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME', 'EMBEDDING_MODEL', 'EMBEDDING_DIMS'], 'Mem0');
    if (e.NODE_ENV === 'production' && e.MODEL_PROVIDER === 'stub')
      ctx.addIssue({ code: 'custom', path: ['MODEL_PROVIDER'], message: '生产环境不能使用 stub 模型' });
  });

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = Env.safeParse(env);
  if (!r.success) throw new Error(`配置有误：\n${z.prettifyError(r.error)}`);
  return r.data;
}
