import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { literalUnion } from '../../api_models/common.js';
import { Secret } from '../../masking/secret.js';

const SettingsSchema = Type.Object({
  PORT: Type.Integer({ minimum: 0, maximum: 65535, default: 8080 }),
  HOST: Type.String({ default: '::' }),
  DATABASE_URL: Type.String({ minLength: 1 }),
  REDIS_URL: Type.String({ minLength: 1 }),
  JWT_SECRET: Type.String({ minLength: 32 }),
  WEBHOOK_SECRET: Type.String({ minLength: 1 }),
  WEBHOOK_TOLERANCE_S: Type.Integer({ minimum: 1, default: 300 }),
  WEBHOOK_DUPLICATE_STATUS: Type.Union([Type.Literal(200), Type.Literal(409)], { default: 200 }),
  EVAL_HOOKS_ENABLED: Type.Boolean({ default: false }),
  EVAL_HOOK_TOKEN: Type.Optional(Type.String()),
  MOCK_PAYMENTS_ENABLED: Type.Boolean({ default: false }),
  ANTHROPIC_API_KEY: Type.String({ minLength: 1 }),
  ANTHROPIC_MODEL: Type.String({ default: 'claude-sonnet-5-5' }),
  LLM_TIMEOUT_MS: Type.Integer({ minimum: 100, default: 8000 }),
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

type Parsed = Static<typeof SettingsSchema>;
// The settings that are credentials, or carry one (the two URLs hold passwords).
type SecretKey = 'DATABASE_URL' | 'REDIS_URL' | 'JWT_SECRET' | 'WEBHOOK_SECRET' | 'EVAL_HOOK_TOKEN' | 'ANTHROPIC_API_KEY' | 'ADMIN_PASSWORD';

// Secret settings are held as Secret<string>, so printing or serializing the settings can never reveal them.
export type Settings = Readonly<{ [K in keyof Parsed]: K extends SecretKey ? Secret<NonNullable<Parsed[K]>> : Parsed[K] }>;
export type SettingsInput = Record<string, string | number | boolean | undefined>;

function seal(value: string): Secret<string>;
function seal(value: string | undefined): Secret<string> | undefined;
function seal(value: string | undefined) {
  return value === undefined ? undefined : new Secret(value);
}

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
  // written out key by key so the compiler rejects a secret setting that was left unwrapped
  const settings: Settings = {
    ...value,
    DATABASE_URL: seal(value.DATABASE_URL),
    REDIS_URL: seal(value.REDIS_URL),
    JWT_SECRET: seal(value.JWT_SECRET),
    WEBHOOK_SECRET: seal(value.WEBHOOK_SECRET),
    EVAL_HOOK_TOKEN: seal(value.EVAL_HOOK_TOKEN),
    ANTHROPIC_API_KEY: seal(value.ANTHROPIC_API_KEY),
    ADMIN_PASSWORD: seal(value.ADMIN_PASSWORD),
  };
  return Object.freeze(settings);
}
