import { inspect } from 'node:util';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { Secret } from '../src/masking/secret.js';
import { loadSettings } from '../src/router/configs/settings.js';
import { TEST_SETTINGS } from './helpers.js';

describe('secret masking', () => {
  it('gives up its value only through expose()', () => {
    const secret = new Secret('sk-live-12345');
    const printed = [
      String(secret),
      `${secret}`,
      'key=' + secret,
      JSON.stringify({ secret }),
      JSON.stringify(Object.entries({ ...secret })),
      inspect(secret),
      inspect({ nested: { secret } }, { depth: null, showHidden: true }),
    ];
    for (const text of printed) expect(text).not.toContain('12345');
    expect(secret.expose()).toBe('sk-live-12345');
  });

  it('keeps every credential out of printed, serialized and logged settings', () => {
    const credentials = {
      DATABASE_URL: 'postgres://app:db-password-value@db.internal/tomato',
      REDIS_URL: 'redis://:redis-password-value@cache.internal:6379',
      JWT_SECRET: 'jwt-secret-value-that-is-long-enough-to-pass',
      WEBHOOK_SECRET: 'whsec_value',
      EVAL_HOOK_TOKEN: 'eval-token-value',
      ANTHROPIC_API_KEY: 'sk-ant-value',
      ADMIN_PASSWORD: 'admin-password-value',
    };
    const conf = loadSettings({ ...TEST_SETTINGS, ...credentials, ADMIN_EMAIL: 'ops@example.com', PORT: 9000 });

    const lines: string[] = [];
    pino({}, { write: (line: string) => lines.push(line) }).info({ conf }, 'boot');
    const printed = [
      JSON.stringify(conf),
      inspect(conf, { depth: null }),
      String(Object.values(conf)),
      lines.join(''),
    ].join('\n');

    for (const value of Object.values(credentials)) expect(printed).not.toContain(value);
    // ordinary settings stay readable
    expect(lines.join('')).toContain('"PORT":9000');
    expect(conf.JWT_SECRET.expose()).toBe(credentials.JWT_SECRET);
    expect(conf.ADMIN_PASSWORD?.expose()).toBe(credentials.ADMIN_PASSWORD);
  });
});
