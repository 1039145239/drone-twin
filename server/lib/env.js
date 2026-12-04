const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { z } = require('zod');

const port = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(65535));
const flag = z.enum(['true', 'false']).optional();
const redisUrl = z.url({ protocol: /^(redis|rediss)$/ });
const origin = z.string().refine((value) => {
  const url = URL.parse(value);
  return url && /^https?:$/.test(url.protocol) && url.origin === value;
}, '必须为完整 HTTP(S) Origin，例如 https://console.example.com');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).optional(),
  PORT: port.optional(),
  WEB_PORT: port.optional(),
  DB_HOST: z.string().refine((host) => host.trim() === host && host.length > 0).optional(),
  DB_PORT: port.optional(),
  DB_USER: z.string().min(1).optional(),
  DB_NAME: z.string().min(1).optional(),
  REDIS_ENABLED: flag,
  REDIS_URL: redisUrl.optional(),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).optional(),
  CORS_ALLOWED_ORIGINS: z.string().default('').transform((value) =>
    value.split(',').map((item) => item.trim()).filter(Boolean)).pipe(z.array(origin)),
  COOKIE_SECURE: flag,
  TRUST_PROXY: flag,
  SEED_ADMIN_ACCOUNTS: flag,
  DEMO_MINIAPP_ENABLED: flag,
  BOOTSTRAP_ADMIN_USERNAME: z.string().regex(/^[\w-]{3,24}$/).optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(16).optional(),
}).refine((env) => Boolean(env.BOOTSTRAP_ADMIN_USERNAME) === Boolean(env.BOOTSTRAP_ADMIN_PASSWORD), {
  path: ['BOOTSTRAP_ADMIN_USERNAME'], message: '必须与 BOOTSTRAP_ADMIN_PASSWORD 同时设置',
});

function loadDotEnvFallback(file = resolve(__dirname, '../../.env'), env = process.env) {
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    if (!Object.hasOwn(env, key)) env[key] = /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
  }
}

function readEnv(env = process.env) {
  // Empty optional values retain the existing defaults and permit commented-example placeholders.
  const values = Object.fromEntries(Object.keys(schema.shape).map((key) => [key, env[key] || undefined]));
  const result = schema.safeParse(values);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))].join(', ');
    throw Object.assign(new Error(`环境变量配置无效 (${fields})`), { code: 'INVALID_ENV', fields });
  }
  return {
    port: result.data.PORT ?? result.data.WEB_PORT ?? 5180,
    allowedOrigins: result.data.CORS_ALLOWED_ORIGINS,
  };
}

module.exports = { loadDotEnvFallback, readEnv };
