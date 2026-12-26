import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  MONGODB_URI: z.string().trim().min(1, 'MONGODB_URI is required'),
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

  return {
    ...data,
    ADMIN_EMAIL: data.ADMIN_EMAIL || undefined,
    ADMIN_PASSWORD: data.ADMIN_PASSWORD || undefined,
    LLM_PROVIDER: data.LLM_PROVIDER || undefined,
    LLM_API_KEY: data.LLM_API_KEY || undefined,
    LLM_MODEL: data.LLM_MODEL || undefined,
    CORS_ORIGIN: data.CORS_ORIGIN || undefined,
    llmEnabled,
  };
}
