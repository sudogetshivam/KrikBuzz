import { z } from 'zod';
import {
  resolveDailyCommentaryCap,
  resolveProviderDailyRequestLimit,
} from '../ai/requestBudget.js';

const emptyToUndefined = (value) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const optionalNumber = (schema) =>
  z.preprocess(emptyToUndefined, schema.optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  MONGODB_URI: z
    .string()
    .trim()
    .min(1, 'MONGODB_URI is required')
    .refine(
      (v) => /^mongodb(\+srv)?:\/\//.test(v),
      'MONGODB_URI must start with mongodb:// or mongodb+srv://'
    ),
  MONGODB_SERVER_SELECTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(500)
    .max(120000)
    .default(8000),
  JWT_SECRET: z
    .string()
    .trim()
    .min(16, 'JWT_SECRET must be at least 16 characters long'),
  JWT_EXPIRES_IN: z.string().trim().min(1).default('7d'),
  ADMIN_EMAIL: z.string().trim().email().optional().or(z.literal('')),
  ADMIN_PASSWORD: z.string().optional().or(z.literal('')),
  ADMIN_NAME: z.string().trim().default('Admin'),
  LLM_PROVIDER: z.string().trim().optional().or(z.literal('')),
  LLM_API_KEY: z.string().trim().optional().or(z.literal('')),
  LLM_MODEL: z.string().trim().optional().or(z.literal('')),
  LLM_BASE_URL: z.string().trim().url('LLM_BASE_URL must be a valid URL').optional().or(z.literal('')),
  LLM_REASONING_EFFORT: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['low', 'medium', 'high', '']))
    .optional(),
  LLM_COMMENTARY_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(3_600_000)
    .default(12_000),
  LLM_DAILY_REQUEST_LIMIT: optionalNumber(
    z.coerce.number().int().min(1).max(1_000_000)
  ),
  LLM_DAILY_COMMENTARY_CAP: optionalNumber(
    z.coerce.number().int().min(0).max(100_000)
  ),
  LLM_FALLBACK_PROVIDER: z.string().trim().optional().or(z.literal('')),
  LLM_FALLBACK_API_KEY: z.string().trim().optional().or(z.literal('')),
  LLM_FALLBACK_MODEL: z.string().trim().optional().or(z.literal('')),
  LLM_FALLBACK_BASE_URL: z
    .string()
    .trim()
    .url('LLM_FALLBACK_BASE_URL must be a valid URL')
    .optional()
    .or(z.literal('')),
  LLM_FALLBACK_REASONING_EFFORT: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['low', 'medium', 'high', '']))
    .optional(),
  CLIENT_ORIGIN: z.string().trim().optional().or(z.literal('')),
  // Legacy alias kept so older .env files keep working.
  CORS_ORIGIN: z.string().trim().optional().or(z.literal('')),
});

/**
 * Validate environment variables using zod.
 * Throws a descriptive error listing every invalid/missing variable.
 */
export function loadEnv(source = process.env) {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const data = result.data;
  const llmEnabled = Boolean(data.LLM_PROVIDER && data.LLM_API_KEY && data.LLM_MODEL);
  const llmFallbackEnabled = Boolean(
    data.LLM_FALLBACK_PROVIDER && data.LLM_FALLBACK_API_KEY && data.LLM_FALLBACK_MODEL
  );

  const hasExplicitCommentaryCap =
    source.LLM_DAILY_COMMENTARY_CAP !== undefined && emptyToUndefined(source.LLM_DAILY_COMMENTARY_CAP) !== undefined;
  const providerDailyRequestLimit = resolveProviderDailyRequestLimit({
    provider: data.LLM_PROVIDER,
    explicitLimit: data.LLM_DAILY_REQUEST_LIMIT,
  });
  const dailyCommentaryCap = resolveDailyCommentaryCap({
    provider: data.LLM_PROVIDER,
    providerDailyLimit: providerDailyRequestLimit,
    envCap: data.LLM_DAILY_COMMENTARY_CAP,
  });

  return {
    ...data,
    LLM_DAILY_REQUEST_LIMIT: providerDailyRequestLimit,
    LLM_DAILY_COMMENTARY_CAP: dailyCommentaryCap,
    LLM_DAILY_COMMENTARY_CAP_SOURCE: hasExplicitCommentaryCap
      ? 'env'
      : 'provider_default',
    ADMIN_EMAIL: data.ADMIN_EMAIL || undefined,
    ADMIN_PASSWORD: data.ADMIN_PASSWORD || undefined,
    LLM_PROVIDER: data.LLM_PROVIDER || undefined,
    LLM_API_KEY: data.LLM_API_KEY || undefined,
    LLM_MODEL: data.LLM_MODEL || undefined,
    LLM_BASE_URL: data.LLM_BASE_URL || undefined,
    LLM_REASONING_EFFORT: data.LLM_REASONING_EFFORT || undefined,
    LLM_FALLBACK_PROVIDER: data.LLM_FALLBACK_PROVIDER || undefined,
    LLM_FALLBACK_API_KEY: data.LLM_FALLBACK_API_KEY || undefined,
    LLM_FALLBACK_MODEL: data.LLM_FALLBACK_MODEL || undefined,
    LLM_FALLBACK_BASE_URL: data.LLM_FALLBACK_BASE_URL || undefined,
    LLM_FALLBACK_REASONING_EFFORT: data.LLM_FALLBACK_REASONING_EFFORT || undefined,
    CLIENT_ORIGIN: data.CLIENT_ORIGIN || data.CORS_ORIGIN || undefined,
    CORS_ORIGIN: data.CORS_ORIGIN || undefined,
    llmEnabled,
    llmFallbackEnabled,
  };
}
