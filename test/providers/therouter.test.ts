import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import {
  createTheRouterProvider,
  THEROUTER_APAC_API_BASE_URL,
  THEROUTER_GLOBAL_API_BASE_URL,
  TheRouterProvider,
} from '../../src/providers/therouter';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

const fetch = mockHttp('THEROUTER_');
const request = () => fetch.mock.lastCall![0];
const model = 'deepseek/deepseek-v4-flash';
const sonnet = 'anthropic/claude-sonnet-4.5';
const opusSupported = 'anthropic/claude-opus-4.6';
const opusDeprecated = 'anthropic/claude-opus-4.7';
const baseUrl = THEROUTER_GLOBAL_API_BASE_URL;
const template = {
  models: ['{{ primaryFallback }}', '{{ secondary }}'],
  provider: { order: ['{{ preferredProvider }}'], allow_fallbacks: true },
};
const vars = {
  primaryFallback: sonnet,
  secondary: opusDeprecated,
  preferredProvider: 'anthropic',
  effort: 'high',
};
const routed = {
  models: [sonnet, opusDeprecated],
  provider: { order: ['anthropic'], allow_fallbacks: true },
};

function provider(config: Record<string, unknown> = {}, name = model) {
  return new TheRouterProvider(name, { config });
}

aroundEach(withoutCache);
beforeEach(() => {
  fetch.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  );
  return mockProcessEnv({
    THEROUTER_API_KEY: 'therouter-test-key',
    OPENAI_API_KEY: 'openai-key',
    OPENAI_API_HOST: 'openai.example.com',
    OPENAI_API_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_ORGANIZATION: 'org-private',
  });
});
afterEach(() => vi.restoreAllMocks());

describe('TheRouter requests', () => {
  it('stores an inline credential only for outbound authentication', async () => {
    const p = provider({ temperature: 0.7, apiKey: 'private-key' });
    const res = await p.callApi('Hi');
    expect(res.tokenUsage).toMatchObject({ prompt: 10, completion: 5, total: 15 });
    expect(request().headers.get('authorization')).toBe('Bearer private-key');
    const saved = JSON.stringify(p);
    expect(saved).not.toContain('private-key');
    expect(JSON.parse(saved)).toMatchObject({
      provider: 'therouter',
      model,
      config: { temperature: 0.7, apiKeyEnvar: 'THEROUTER_API_KEY', apiBaseUrl: baseUrl },
    });
  });

  it('uses its own host, key, attribution and tracing identity alongside OpenAI settings', async () => {
    const spans = installTracerSpy();
    const p = await loadApiProvider(`therouter:${model}`, {
      options: { config: { apiBaseUrl: '', apiKeyEnvar: '' } },
    });
    expect(p.id()).toBe(`therouter:${model}`);
    await p.callApi('Hi');

    const { url, headers } = request();
    expect(url).toBe(`${baseUrl}/chat/completions`);
    expect(await request().json()).toMatchObject({ model });
    expect(headers.get('authorization')).toBe('Bearer therouter-test-key');
    expect(headers.get('http-referer')).toBe('https://promptfoo.dev/');
    expect(headers.get('x-title')).toBe('promptfoo');
    expect(headers.has('openai-organization')).toBe(false);
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('therouter');
  });

  it('routes APAC edge requests to hk-api.therouter.ai and honors THEROUTER_API_BASE_URL', async () => {
    await provider({ region: 'apac' }).callApi('Hi');
    expect(request().url).toBe(`${THEROUTER_APAC_API_BASE_URL}/chat/completions`);

    mockProcessEnv({ THEROUTER_API_BASE_URL: 'https://custom-env.therouter.ai/v1' });
    await provider().callApi('Hi');
    expect(request().url).toBe('https://custom-env.therouter.ai/v1/chat/completions');
  });

  it('falls back to global endpoint when config.apiBaseUrl is cleared', async () => {
    const p = provider({ apiBaseUrl: 'https://old.example.com/v1' });
    p.config.apiBaseUrl = undefined;
    await p.callApi('Hi');
    expect(request().url).toBe(`${baseUrl}/chat/completions`);
  });

  it('handles 429 throttles, 5xx errors, and network timeouts', async () => {
    mockProcessEnv({ CUSTOM_TR_KEY: 'custom-key' });
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'busy' } },
        { status: 429, headers: { 'retry-after-ms': '0' } },
      ),
    );
    const throttled = await provider({
      apiKeyEnvar: 'CUSTOM_TR_KEY',
      apiBaseUrl: 'https://proxy.example.com/v1',
      maxRetries: 0,
      headers: { 'x-title': 'my-app', 'X-Tenant': 'acme' },
    }).callApi('Hi');
    const { url, headers } = request();
    expect(url).toBe('https://proxy.example.com/v1/chat/completions');
    expect(headers.get('authorization')).toBe('Bearer custom-key');
    expect(headers.get('http-referer')).toBe('https://promptfoo.dev/');
    expect(headers.get('x-title')).toBe('my-app');
    expect(headers.get('x-tenant')).toBe('acme');
    expect(throttled.metadata).toMatchObject({
      rateLimitKind: 'rate_limit',
      http: { status: 429 },
    });

    fetch.mockResolvedValueOnce(
      Response.json({ error: { message: 'upstream unavailable' } }, { status: 503 }),
    );
    const unavailable = await provider({ maxRetries: 0 }).callApi('Hi');
    expect(unavailable.error).toContain('503');

    fetch.mockRejectedValueOnce(new Error('Request timed out'));
    const timedOut = await provider({ maxRetries: 0 }).callApi('Hi');
    expect(timedOut.error).toContain('Request timed out');
  });

  it('requires its own credential unless authentication is disabled', async () => {
    mockProcessEnv({ THEROUTER_API_KEY: undefined });
    await expect(provider().callApi('Hi')).rejects.toThrow('THEROUTER_API_KEY');
    expect(fetch).not.toHaveBeenCalled();
    await provider({ apiKeyRequired: false }).callApi('Hi');
    expect(request().headers.has('authorization')).toBe(false);
  });

  it('rejects empty model paths', async () => {
    await expect(loadApiProvider('therouter:')).rejects.toThrow('Invalid therouter provider path');
    await expect(loadApiProvider('therouter:   ')).rejects.toThrow(
      'Invalid therouter provider path',
    );
  });

  const outer = {
    id: 'custom',
    env: { THEROUTER_API_KEY: 'scoped-key', CUSTOM_OUTER_KEY: 'outer-key' },
  };
  const inner = {
    id: 'configured',
    env: { THEROUTER_API_KEY: 'configured-key' },
  };
  it.each([
    [outer, 'custom', 'scoped-key'],
    [{ env: outer.env, config: inner }, 'configured', 'configured-key'],
    [{ ...outer, config: inner }, 'custom', 'configured-key'],
  ] as const)('resolves the effective ID and scoped key (%j)', async (options, id, key) => {
    const p = createTheRouterProvider(`therouter:${model}`, options);
    expect(p.id()).toBe(id);
    await p.callApi('Hi');
    expect(request().headers.get('authorization')).toBe(`Bearer ${key}`);
  });

  it('preserves outer env keys when config.env omits them', async () => {
    const p = createTheRouterProvider(`therouter:${model}`, {
      ...outer,
      config: {
        config: { apiKeyEnvar: 'CUSTOM_OUTER_KEY' },
        env: { THEROUTER_API_KEY: 'configured-key' },
      },
    });
    await p.callApi('Hi');
    expect(request().headers.get('authorization')).toBe('Bearer outer-key');
  });

  it.each(['openai/gpt-5.5', opusDeprecated])(
    'renders fallback models, provider selection, and reasoning effort for %s',
    async (name) => {
      await provider({ ...template, reasoning_effort: '{{ effort }}' }, name).callApi('Hi', {
        vars,
        prompt: { raw: 'Hi', label: 'Hi' },
      });
      expect(await request().json()).toMatchObject({ ...routed, reasoning_effort: 'high' });
    },
  );

  it('prefers rendered prompt routing over provider defaults', async () => {
    await provider({ models: ['ignored-model'], provider: { order: ['ignored'] } }).callApi('Hi', {
      vars,
      prompt: { raw: 'Hi', label: 'Hi', config: template },
    });
    expect(await request().json()).toMatchObject(routed);
  });

  it('removes passthrough temperature when a rendered fallback or passthrough.model rejects it', async () => {
    await provider({ passthrough: { ...template, temperature: 0.7 } }, 'openai/gpt-4o').callApi(
      'Hi',
      { vars, prompt: { raw: 'Hi', label: 'Hi' } },
    );
    const body = await request().json();
    expect(body).toMatchObject(routed);
    expect(body).not.toHaveProperty('temperature');

    for (const target of ['deepseek/deepseek-reasoner', opusDeprecated]) {
      await provider({ passthrough: { model: target, temperature: 0.7 } }, 'openai/gpt-4o').callApi(
        'Hi',
      );
      const overriddenBody = await request().json();
      expect(overriddenBody.model).toBe(target);
      expect(overriddenBody).not.toHaveProperty('temperature');
    }
  });

  it.each([opusDeprecated, 'deepseek/deepseek-reasoner', 'deepseek/deepseek-r1'])(
    'omits passthrough temperature for %s while preserving max_tokens',
    async (name) => {
      await provider({ max_tokens: 48, passthrough: { temperature: 0.7 } }, name).callApi('Hi');
      const body = await request().json();
      expect(body).not.toHaveProperty('temperature');
      expect(body.max_tokens).toBe(48);
    },
  );

  it.each([model, opusSupported])(
    'preserves explicit temperature for %s including passthrough.model override',
    async (name) => {
      await provider({ temperature: 0.7 }, name).callApi('Hi');
      expect((await request().json()).temperature).toBe(0.7);

      await provider({ passthrough: { model: name, temperature: 0.6 } }, 'openai/gpt-4o').callApi(
        'Hi',
      );
      const overridden = await request().json();
      expect(overridden.model).toBe(name);
      expect(overridden.temperature).toBe(0.6);

      await provider({ passthrough: { model: name, temperature: 0.6 } }, opusDeprecated).callApi(
        'Hi',
      );
      const reverseOverridden = await request().json();
      expect(reverseOverridden.model).toBe(name);
      expect(reverseOverridden.temperature).toBe(0.6);
    },
  );
});
