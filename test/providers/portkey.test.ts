import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { loadApiProvider } from '../../src/providers/index';
import { PortkeyChatCompletionProvider } from '../../src/providers/portkey';
import { mockHttp } from './mockHttp';

const http = mockHttp('OPENAI_');
const sent = () => http.mock.lastCall![0];
const model = 'gpt-4o';
const catalog = '@bedrock-eu/eu.anthropic.claude-sonnet-4-5-20250929-v1:0';
function provider(config: Record<string, unknown> = {}, env?: Record<string, string>) {
  return new PortkeyChatCompletionProvider(model, { config, env });
}
beforeEach(() => {
  vi.stubEnv('PORTKEY_API_KEY', 'portkey-env');
  vi.stubEnv('PORTKEY_API_BASE_URL', undefined);
  vi.stubEnv('OPENAI_API_KEY', 'openai-env');
  http.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await clearCache();
});

describe('Portkey headers', () => {
  it('maps Portkey settings and explicit headers, excluding promptfoo config and nulls', async () => {
    const p = provider(
      {
        portkeyCustomHost: 'proxy.example',
        portkeyMetadata: { tenant: 'acme' },
        portkeyFlag: false,
        portkeyRetries: 0,
        portkeyMissing: undefined,
        portkeyNull: null,
        portkeyApiBaseUrl: 'https://proxy.example/v1',
        max_tokens: 512,
        basePath: '/home/user/project',
        apiKey: 'upstream-key',
        instructions: 'line one\nline two',
        headers: { 'x-count': 5, 'x-flag': true, 'x-obj': { a: 1 }, 'x-skip': null },
      },
      { PORTKEY_API_KEY: 'provider-key' },
    );
    expect((await p.callApi('Hi')).output).toBe('ok');
    expect(sent().url).toBe('https://proxy.example/v1/chat/completions');
    const headers = Object.fromEntries(sent().headers);
    expect(headers).toMatchObject({
      'x-portkey-api-key': 'provider-key',
      authorization: 'Bearer upstream-key',
      'x-portkey-custom-host': 'proxy.example',
      'x-portkey-metadata': '{"tenant":"acme"}',
      'x-portkey-flag': 'false',
      'x-portkey-retries': '0',
      'x-count': '5',
      'x-flag': 'true',
      'x-obj': '{"a":1}',
    });
    for (const key of [
      'x-portkey-api-base-url',
      'x-portkey-missing',
      'x-portkey-null',
      'x-skip',
      'basepath',
      'max_tokens',
      'apikey',
      'instructions',
    ]) {
      expect(headers).not.toHaveProperty(key);
    }
  });

  const overrides = {
    authorization: 'Bearer explicit',
    'X-Portkey-Trace-Id': 'custom',
    'x-tenant-id': 'acme',
  };
  it.each([
    ['provider', overrides, undefined],
    ['prompt', undefined, overrides],
  ] as const)(
    'applies %s header overrides once and retains gateway credentials',
    async (_scope, headers, promptHeaders) => {
      const p = provider({
        portkeyApiKey: 'config-key',
        portkeyProvider: 'openai',
        portkeyTraceId: 'generated',
        headers,
      });
      await p.callApi('Hi', {
        vars: {},
        prompt: { raw: 'Hi', label: 'Hi', config: promptHeaders ? { headers: promptHeaders } : {} },
      });
      const actual = sent().headers;
      expect(actual.get('authorization')).toBe('Bearer explicit');
      expect(actual.get('x-portkey-trace-id')).toBe('custom');
      expect(actual.get('x-tenant-id')).toBe('acme');
      expect(actual.get('x-portkey-api-key')).toBe('config-key');
      expect(actual.get('x-portkey-provider')).toBe('openai');
    },
  );
});

describe('Portkey credentials', () => {
  it('puts ambient gateway and upstream credentials in separate headers', async () => {
    const p = provider({ portkeyProvider: 'openai', headers: 'wrong' });
    await p.callApi('Hi');
    const { url, headers } = sent();
    expect(url).toBe('https://api.portkey.ai/v1/chat/completions');
    expect(headers.get('x-portkey-api-key')).toBe('portkey-env');
    expect(headers.get('authorization')).toBe('Bearer openai-env');
    expect(headers.has('0')).toBe(false);
    expect(headers.get('x-portkey-provider')).toBe('openai');
    expect(p.config.portkeyApiKey).toBeUndefined();
  });

  it('accepts a header as the sole gateway credential', async () => {
    vi.stubEnv('PORTKEY_API_KEY', undefined);
    vi.stubEnv('OPENAI_API_KEY', undefined);
    await provider({ headers: { 'X-Portkey-Api-Key': 'header-key' } }).callApi('Hi');
    expect(sent().headers.get('x-portkey-api-key')).toBe('header-key');
    expect(sent().headers.has('authorization')).toBe(false);
  });

  it('authenticates with a gateway key alone unless a bearer is explicitly required', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
    await expect(provider({ apiKeyRequired: true }).callApi('Hi')).rejects.toThrow(
      'PORTKEY_API_KEY',
    );
    expect(http).not.toHaveBeenCalled();
    await provider({ portkeyProvider: 'openai' }).callApi('Hi');
    expect(sent().headers.get('x-portkey-api-key')).toBe('portkey-env');
    expect(sent().headers.has('authorization')).toBe(false);
  });

  it.each([
    [catalog, {}],
    [catalog, { apiKey: 'inherited' }],
    ['claude', { portkeyProvider: '@bedrock-eu' }],
    ['claude', { portkeyVirtualKey: 'bedrock-prod' }],
  ] as const)(
    'preserves the managed model %s and withholds upstream credentials (%j)',
    async (name, config) => {
      const p = await loadApiProvider('portkey:' + name, {
        options: { config: { portkeyApiKey: 'gateway-key', ...config } },
      });
      await p.callApi('Hi');
      const { headers } = sent();
      expect((await sent().json()).model).toBe(name);
      expect(headers.get('x-portkey-api-key')).toBe('gateway-key');
      expect(headers.has('authorization')).toBe(false);
    },
  );

  it('blocks masked credentials and sends neither if authentication is optional', async () => {
    const env = { PORTKEY_API_KEY: '', OPENAI_API_KEY: '' };
    const required = new PortkeyChatCompletionProvider(model, { env });
    await expect(required.callApi('Hi')).rejects.toThrow('PORTKEY_API_KEY');
    expect(http).not.toHaveBeenCalled();
    const optional = new PortkeyChatCompletionProvider(model, {
      env,
      config: { apiKeyRequired: false },
    });
    expect((await optional.callApi('Hi')).output).toBe('ok');
    expect(sent().headers.has('authorization')).toBe(false);
    expect(sent().headers.has('x-portkey-api-key')).toBe(false);
  });
});
