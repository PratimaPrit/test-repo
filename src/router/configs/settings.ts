import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { literalUnion } from '../../api_models/common.js';

const SettingsSchema = Type.Object({
  PORT: Type.Integer({ minimum: 0, maximum: 65535, default: 8080 }),
  HOST: Type.String({ default: '::' }),
  DATABASE_URL: Type.String({ minLength: 1 }),
  REDIS_URL: Type.String({ minLength: 1 }),
  JWT_SECRET: Type.String({ minLength: 32 }),
  WEBHOOK_SECRET: Type.String({ minLength: 1 }),
  WEBHOOK_TOLERANCE_S: Type.Integer({ minimum: 1, default: 300 }),
  WEBHOOK_DUPLICATE_STATUS: Type.Integer({ minimum: 200, maximum: 499, default: 200 }),
  EVAL_HOOKS_ENABLED: Type.Boolean({ default: false }),
  EVAL_HOOK_TOKEN: Type.Optional(Type.String()),
  MOCK_PAYMENTS_ENABLED: Type.Boolean({ default: false }),
  ANTHROPIC_API_KEY: Type.Optional(Type.String()),
  ANTHROPIC_MODEL: Type.String({ default: 'claude-sonnet-5-5' }),
  LLM_TIMEOUT_MS: Type.Integer({ minimum: 100, default: 10000 }),
  ADMIN_EMAIL: Type.Optional(Type.String()),
  ADMIN_PASSWORD: Type.Optional(Type.String({ minLength: 10 })),
  ROLE: literalUnion(['all', 'api', 'worker'], { default: 'all' }),
  OFFER_TTL_MS: Type.Integer({ minimum: 50, default: 30000 }),
  RIDER_OFFLINE_AFTER_MS: Type.Integer({ minimum: 100, default: 60000 }),
  DISPATCH_RADIUS_M: Type.Integer({ minimum: 1, default: 5000 }),
  DISPATCH_MAX_RADIUS_M: Type.Integer({ minimum: 1, default: 20000 }),
  DISPATCH_SWEEP_MS: Type.Integer({ minimum: 20, default: 2000 }),
  DISPATCH_CONCURRENCY: Type.Integer({ minimum: 1, default: 20 }),
  TRACK_STREAMS_PER_USER: Type.Integer({ minimum: 1, default: 100 }),
  TRACK_REFRESH_MS: Type.Integer({ minimum: 50, default: 15000 }),
  RATE_LIMIT_ENABLED: Type.Boolean({ default: true }),
  RATE_LIMIT_MAX: Type.Integer({ minimum: 1, default: 1200 }),
  CORS_ORIGINS: Type.String({ default: '' }),
  TRUST_PROXY: Type.Boolean({ default: false }),
  PG_POOL_MAX: Type.Integer({ minimum: 1, default: 20 }),
  LOG_LEVEL: literalUnion(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], { default: 'info' }),
});

export type Settings = Readonly<Static<typeof SettingsSchema>>;
export type SettingsInput = Record<string, string | number | boolean | undefined>;

export function loadSettings(env: SettingsInput = process.env): Settings {
  const set = Object.keys(SettingsSchema.properties)
    .map((key) => [key, env[key]] as const)
    .filter(([, value]) => value !== undefined && value !== '');
  const value = Value.Convert(SettingsSchema, Value.Default(SettingsSchema, Object.fromEntries(set)));
  if (!Value.Check(SettingsSchema, value)) {
    // messages name the key and the rule, never the value: these are secrets
    const problems = Value.Errors(SettingsSchema, value).map((e) => `${e.instancePath || '/'} ${e.message}`);
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  return Object.freeze(value);
}
