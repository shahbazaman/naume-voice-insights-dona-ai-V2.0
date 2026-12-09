import 'dotenv/config';
import { z } from 'zod';

const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const optStr = z.string().optional().transform((s) => (s?.trim() ? s.trim() : undefined));

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().default(4000),
    MONGODB_URI: z.string().min(1, 'MongoDB connection string'),
    JWT_SECRET: z.string().min(32, 'at least 32 random characters (openssl rand -hex 32)'),
    ANDROID_SYNC_SECRET: z.string().min(16, 'pepper used to hash device tokens'),
    FRONTEND_URL: z.string().min(1).default('http://localhost:5173'),
    BACKEND_URL: z.string().default('http://localhost:4000'),
    REDIS_URL: optStr,
    QUEUE_DRIVER: z.enum(['mongo', 'redis']).optional(),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(1),
    QUEUE_POLL_MS: z.coerce.number().int().min(100).default(1500),
    STALE_LOCK_MS: z.coerce.number().int().min(1000).default(600_000),
    SERVE_FRONTEND: z
      .enum(['true', 'false'])
      .default(() => (process.env.VERCEL ? 'false' : 'true'))
      .transform((v) => v === 'true'),
    STORAGE_PROVIDER: z.enum(['local', 's3', 'gridfs']).default('local'),
    STORAGE_BUCKET: optStr,
    STORAGE_ACCESS_KEY: optStr,
    STORAGE_SECRET_KEY: optStr,
    STORAGE_ENDPOINT: optStr,
    STORAGE_REGION: z.string().default('auto'),
    LOCAL_STORAGE_DIR: z.string().default('./.local-storage'),
    AI_MODE: z.enum(['mock', 'gemini']).default('mock'),
    GEMINI_API_KEY: optStr,
    GEMINI_MODEL: z.string().default('gemini-3.5-flash'),
    GEMINI_TRANSCRIBE_MODEL: optStr,
    GEMINI_ANALYSIS_MODEL: optStr,
    GEMINI_THINKING_BUDGET: z.coerce.number().int().min(0).default(0),
    WHISPER_URL: optStr,
    WHISPER_API_KEY: optStr,
    WHISPER_MODEL: z.string().default('Systran/faster-whisper-large-v3'),
    WHISPER_FALLBACK_TO_GEMINI: bool,
    MIN_AI_DURATION_SEC: z.coerce.number().int().min(0).default(10),
    AUDIO_DENOISE_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    AUDIO_TRIM_SILENCE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    AUDIO_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
    DELETE_AUDIO_ON_SUCCESS: bool,
    DB_MAX_MB: z.coerce.number().int().min(0).default(420),
    DB_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
    MAX_USERS: z.coerce.number().int().min(0).default(0),
    MAX_DEVICES: z.coerce.number().int().min(0).default(0),
    MAX_UPLOAD_MB: z.coerce.number().positive().default(500),
    MAX_DURATION_MIN: z.coerce.number().positive().default(240),
    SIGNED_URL_TTL_SEC: z.coerce.number().int().positive().default(600),
    ENABLE_INLINE_WORKER: bool,
    AI_COST_INPUT_PER_MTOK: z.coerce.number().min(0).default(0),
    AI_COST_OUTPUT_PER_MTOK: z.coerce.number().min(0).default(0),
    ALLOW_REGISTRATION: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    APP_NAME: z.string().default('Voice Insights'),
  })
  .transform((v) => ({
    ...v,
    QUEUE_DRIVER: (v.QUEUE_DRIVER ?? (v.REDIS_URL ? 'redis' : 'mongo')) as 'mongo' | 'redis',
  }))
  .superRefine((v, ctx) => {
    const need = (cond: boolean, path: string, msg: string) =>
      cond && ctx.addIssue({ code: 'custom', path: [path], message: msg });
    need(v.AI_MODE === 'gemini' && !v.GEMINI_API_KEY, 'GEMINI_API_KEY', 'required when AI_MODE=gemini');
    need(v.QUEUE_DRIVER === 'redis' && !v.REDIS_URL, 'REDIS_URL', 'required when QUEUE_DRIVER=redis');
    if (v.STORAGE_PROVIDER === 's3') {
      need(!v.STORAGE_BUCKET, 'STORAGE_BUCKET', 'required when STORAGE_PROVIDER=s3');
      need(!v.STORAGE_ACCESS_KEY, 'STORAGE_ACCESS_KEY', 'required when STORAGE_PROVIDER=s3');
      need(!v.STORAGE_SECRET_KEY, 'STORAGE_SECRET_KEY', 'required when STORAGE_PROVIDER=s3');
    }
    if (v.NODE_ENV === 'production') {
      need(v.STORAGE_PROVIDER === 'local', 'STORAGE_PROVIDER', 'use s3 or gridfs in production (local disk is development only)');
      need(v.AI_MODE === 'mock', 'AI_MODE', 'mock AI is not allowed in production');
      need(v.FRONTEND_URL.includes('*'), 'FRONTEND_URL', 'wildcard origins are not allowed in production');
    }
  });

export type Env = z.infer<typeof schema>;

export class EnvConfigError extends Error {
  constructor(message: string, public readonly fields: string[]) { super(message); this.name = 'EnvConfigError'; }
}

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const r = schema.safeParse(source);
  if (!r.success) {
    const fields = [...new Set(r.error.issues.map((i) => i.path.join('.') || 'env'))];
    const lines = r.error.issues.map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`);
    throw new EnvConfigError(
      `Invalid or missing environment configuration:\n${lines.join('\n')}\n` +
        'Copy .env.example to backend/.env and fill the values (see docs/ANTIGRAVITY_SETUP.md).',
      fields,
    );
  }
  return r.data;
}

let cached: Env | undefined;
export function env(): Env {
  return (cached ??= parseEnv());
}
export function allowedOrigins(): string[] {
  return env().FRONTEND_URL.split(',').map((s) => s.trim()).filter(Boolean);
}
