import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { createTheRouterProvider, TheRouterProvider } from '../../src/providers/therouter';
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
const baseUrl = 'https://api.therouter.ai/v1';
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
      config: { temperature: 0.7, apiBaseUrl: baseUrl },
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
    expect(request().url).toBe('https://hk-api.therouter.ai/v1/chat/completions');

    mockProcessEnv({ THEROUTER_API_BASE_URL: 'https://custom-env.therouter.ai/v1' });
    await provider({ apiKeyEnvar: 'THEROUTER_API_KEY' }).callApi('Hi');
    expect(request().url).toBe('https://custom-env.therouter.ai/v1/chat/completions');
  });

  it('never reroutes a proxy credential when the endpoint is cleared', async () => {
    const p = provider({
      apiBaseUrl: 'https://old.example.com/v1',
      apiKey: 'proxy-secret',
    });
    p.config.apiBaseUrl = undefined;
    await expect(p.callApi('Hi')).rejects.toThrow(/change its endpoint/);
    expect(fetch).not.toHaveBeenCalled();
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
    await expect(loadApiProvider('therouter::bad')).rejects.toThrow(
      'Invalid therouter provider path',
    );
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

    for (const target of ['deepseek/deepseek-reasoner', opusDeprecated, 'openai/o3']) {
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

  it.each([
    ['none', undefined],
    ['high', 'none'],
  ])('keeps GPT-6 sampling when effective effort is none (%s, %s)', async (effort, override) => {
    const p = provider(
      { reasoning_effort: effort, temperature: 0.25, top_p: 0.8 },
      'openai/gpt-6-sol',
    );
    const config = override ? { passthrough: { reasoning_effort: override } } : {};
    await p.callApi('Hi', { vars: {}, prompt: { raw: 'Hi', label: 'Hi', config } });
    expect(await request().json()).toMatchObject({
      reasoning_effort: 'none',
      temperature: 0.25,
      top_p: 0.8,
    });
  });

  it('does not restore GPT-6 effort or sampling after a prompt clears effort', async () => {
    const p = provider({
      reasoning_effort: 'high',
      temperature: 0.25,
      top_p: 0.8,
      passthrough: { model: 'openai/gpt-6-sol' },
    });
    await p.callApi('Hi', {
      vars: {},
      prompt: { raw: 'Hi', label: 'Hi', config: { reasoning_effort: null } },
    });
    const body = await request().json();
    expect(body.model).toBe('openai/gpt-6-sol');
    for (const key of ['reasoning_effort', 'temperature', 'top_p']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  const astra = 'openai/gpt-6.2-astra';
  const sol = 'openai/gpt-6-sol';
  it.each([
    [model, astra],
    [astra, model],
  ])('omits default temperature for %s with fallback %s', async (primary, fallback) => {
    await provider({ models: [fallback] }, primary).callApi('Hi');
    const body = await request().json();
    expect(body).toMatchObject({ model: primary, models: [fallback] });
    expect(body).not.toHaveProperty('temperature');
  });

  it.each([
    [model, sol],
    [sol, model],
  ])('applies effective GPT-6 sampling to %s with fallback %s', async (primary, fallback) => {
    const sampling = { temperature: 0.4, top_p: 0.8, logprobs: true, top_logprobs: 2 };
    const p = provider(
      {
        models: ['{{ fallback }}'],
        reasoning_effort: '{{ effort }}',
        passthrough: sampling,
      },
      primary,
    );
    for (const effort of ['high', 'none']) {
      await p.callApi('Hi', { vars: { fallback, effort }, prompt: { raw: 'Hi', label: 'Hi' } });
      const body = await request().json();
      expect(body).toMatchObject({ model: primary, models: [fallback], reasoning_effort: effort });
      if (effort === 'none') {
        expect(body).toMatchObject(sampling);
      } else {
        for (const key of Object.keys(sampling)) {
          expect(body).not.toHaveProperty(key);
        }
      }
    }
  });

  it('resolves prompt routing and passthrough effort before checking GPT-6 fallbacks', async () => {
    const p = provider({ models: [astra], reasoning_effort: 'high', temperature: 0.4 });
    await p.callApi('Hi', {
      vars: { fallback: sol, effort: 'none' },
      prompt: {
        raw: 'Hi',
        label: 'Hi',
        config: { models: ['{{ fallback }}'], passthrough: { reasoning_effort: '{{ effort }}' } },
      },
    });
    expect(await request().json()).toMatchObject({
      models: [sol],
      reasoning_effort: 'none',
      temperature: 0.4,
    });
  });

  it.each([
    [model, sol],
    [sol, model],
    [model, 'openai/gpt-4o'],
  ])('renders provider effort once for %s with fallback %s', async (primary, fallback) => {
    const effort = vi.fn().mockReturnValueOnce('high').mockReturnValue('none');
    const p = provider({ models: [fallback], reasoning_effort: effort, temperature: 0.4 }, primary);
    await p.callApi('Hi');
    const body = await request().json();
    expect(effort).toHaveBeenCalledOnce();
    expect(body.reasoning_effort).toBe('high');
    expect(body.temperature).toBe(fallback === 'openai/gpt-4o' ? 0.4 : undefined);
  });

  it('resolves prompt effort once and skips shadowed callbacks for rendered GPT-6 fallbacks', async () => {
    const shadowed = vi.fn(() => 'none');
    const selected = vi
      .fn()
      .mockReturnValueOnce('high')
      .mockImplementation(() => {
        throw new Error('effort rendered twice');
      });
    const target = vi.fn(() => sol);
    const p = provider({ models: [target], reasoning_effort: shadowed, temperature: 0.4 });
    await p.callApi('Hi', {
      vars: {},
      prompt: { raw: 'Hi', label: 'Hi', config: { reasoning_effort: selected } },
    });
    expect(target).toHaveBeenCalledOnce();
    expect(selected).toHaveBeenCalledOnce();
    expect(shadowed).not.toHaveBeenCalled();
    const body = await request().json();
    expect(body.reasoning_effort).toBe('high');
    expect(body).not.toHaveProperty('temperature');
  });

  it('renders each candidate once when an undefined prompt effort falls through', async () => {
    const omit = vi.fn(() => undefined);
    const selected = vi.fn(() => 'none');
    const p = provider({ models: [sol], reasoning_effort: selected, temperature: 0.4 });
    await p.callApi('Hi', {
      vars: {},
      prompt: { raw: 'Hi', label: 'Hi', config: { reasoning_effort: omit } },
    });
    expect(omit).toHaveBeenCalledOnce();
    expect(selected).toHaveBeenCalledOnce();
    expect(await request().json()).toMatchObject({ reasoning_effort: 'none', temperature: 0.4 });
  });

  it.each([null, '', undefined])('does not retry a cleared effort callback (%j)', async (value) => {
    const effort = vi.fn(() => value);
    const p = provider({ models: [sol], reasoning_effort: effort, temperature: 0.4 });
    await p.callApi('Hi');
    expect(effort).toHaveBeenCalledOnce();
    const body = await request().json();
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('temperature');
  });

  it('skips the provider callback for a reasoning primary with prompt passthrough effort', async () => {
    const shadowed = vi.fn(() => 'none');
    const selected = vi.fn(() => 'high');
    const p = provider({ models: [sol], reasoning_effort: shadowed }, 'openai/o3');
    await p.callApi('Hi', {
      vars: {},
      prompt: { raw: 'Hi', label: 'Hi', config: { passthrough: { reasoning_effort: selected } } },
    });
    expect(shadowed).not.toHaveBeenCalled();
    expect(selected).toHaveBeenCalledOnce();
    expect((await request().json()).reasoning_effort).toBe('high');
  });

  it('honors a rendered DeepSeek fallback without stripping sampling from opaque aliases', async () => {
    const p = provider(
      { temperature: 0.4, models: ['{{ candidate }}'] },
      'anthropic/claude-opus-4.7-alias',
    );
    for (const candidate of ['deepseek/deepseek-r1', 'deepseek/deepseek-chat']) {
      await p.callApi('Hi', { vars: { candidate }, prompt: { raw: 'Hi', label: 'test' } });
      const body = await request().json();
      expect(body.models).toEqual([candidate]);
      expect(body.temperature).toBe(candidate.endsWith('-r1') ? undefined : 0.4);
    }
  });

  it.each(['THEROUTER_API_KEY', 'CUSTOM_TR_KEY'])('keeps the scoped mask for %s', async (key) => {
    mockProcessEnv({ [key]: 'masked-host-key' });
    const p = await loadApiProvider('therouter:' + model, {
      options: {
        config:
          key === 'THEROUTER_API_KEY'
            ? {}
            : { apiKeyEnvar: key, apiBaseUrl: 'https://proxy.test/v1' },
        env: { [key]: '' },
      },
    });
    await expect(p.callApi('Hi')).rejects.toThrow(key);
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('never sends an implicit credential to a custom endpoint', async () => {
  const id = 'therouter:vendor/model:latest';
  const apiBaseUrl = 'https://proxy.test/v1';
  for (const config of [
    { apiBaseUrl },
    { apiBaseUrl: 'http://api.therouter.ai/v1' },
    { apiBaseUrl: 'https://user:secret@api.therouter.ai/v1', apiKey: 'explicit' },
    { apiHost: 'proxy.test' },
  ]) {
    await expect(loadApiProvider(id, { options: { config } })).rejects.toThrow('apiKeyEnvar');
  }
  expect(fetch).not.toHaveBeenCalled();
  const p = await loadApiProvider(id, {
    options: { config: { apiBaseUrl, apiKeyRequired: false } },
  });
  await p.callApi('Hi');
  expect(request().headers.has('authorization')).toBe(false);
  expect((await request().json()).model).toBe('vendor/model:latest');
});

it('keeps environment, inline and header credentials out of provider JSON', async () => {
  const p = await loadApiProvider('therouter:vendor/model', {
    options: {
      env: { THEROUTER_API_KEY: 'scoped-secret', OPENAI_API_KEY: 'unrelated-secret' },
      config: { apiKey: 'inline-secret', headers: { 'X-API-Key': 'header-secret' } },
    },
  });
  expect(JSON.stringify(p)).not.toContain('-secret');
  await p.callApi('Hi');
  expect(request().headers.get('authorization')).toBe('Bearer inline-secret');
  expect(request().headers.get('x-api-key')).toBe('header-secret');
});

it('refuses to reroute a loaded key by changing the live provider config', async () => {
  const p = await loadApiProvider('therouter:vendor/model');
  p.config.apiBaseUrl = 'https://unexpected.test/v1';
  await expect(p.callApi('Hi')).rejects.toThrow(/change its endpoint/);
  expect(fetch).not.toHaveBeenCalled();
});

describe('TheRouter fallback pricing', () => {
  const primary = 'openai/gpt-4o';
  const mini = 'openai/gpt-4o-mini';
  const usage = { prompt_tokens: 1000, completion_tokens: 250, total_tokens: 1250 };
  function reply(model: unknown, tokens: object = usage) {
    fetch.mockResolvedValueOnce(
      Response.json({ model, usage: tokens, choices: [{ message: { content: 'ok' } }] }),
    );
  }

  it.each([
    [primary, mini, 0.005, 0.0003],
    [mini, primary, 0.0003, 0.005],
  ] as const)(
    'prices %s with fallback %s by the returned model',
    async (first, fallback, primaryCost, fallbackCost) => {
      const p = await loadApiProvider(`therouter:${first}`, {
        options: { config: { models: [fallback] } },
      });
      for (const [model, cost] of [
        [fallback, fallbackCost],
        [first, primaryCost],
      ] as const) {
        reply(model);
        const result = await p.callApi('Hi');
        expect(await request().json()).toMatchObject({ model: first, models: [fallback] });
        expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 250, total: 1250 });
        expect(result.cost).toBeCloseTo(cost, 10);
      }
    },
  );

  it('honors a prompt input rate and prices output without rerunning the routing callback', async () => {
    reply('gpt-4o-mini-2024-07-18');
    const models = vi.fn(({ vars }) => [vars.fallback]);
    const p = provider({ passthrough: { model: primary } });
    const result = await p.callApi('Hi', {
      vars: { fallback: mini },
      prompt: { raw: 'Hi', label: 'Hi', config: { models, inputCost: 0 } },
    });
    expect(models).toHaveBeenCalledOnce();
    expect(await request().json()).toMatchObject({ model: primary, models: [mini] });
    expect(result.cost).toBeCloseTo(0.00015, 10);
  });

  it.each([
    [mini, 0],
    ['vendor/unknown', 0.000001],
  ] as const)('respects explicit rates for %s', async (fallback, cost) => {
    reply(fallback);
    const result = await provider({ models: [fallback], cost }, primary).callApi('Hi');
    expect(result.cost).toBeCloseTo(1250 * cost, 10);
  });

  it.each([
    undefined,
    'vendor/unknown',
    'openai/constructor',
    'openai/gpt-4o-search-preview-fictional',
  ])('skips a catalog estimate for an unpriced response model (%s)', async (model) => {
    reply(model);
    const p = provider({ passthrough: { models: ['vendor/unknown'] } }, primary);
    const result = await p.callApi('Hi');
    expect(result.output).toBe('ok');
    expect(result.cost).toBeUndefined();
  });

  it('does not infer a billable split from a total alone', async () => {
    reply(mini, { total_tokens: 1250 });
    const result = await provider({ models: [mini] }, primary).callApi('Hi');
    expect(result.tokenUsage?.total).toBe(1250);
    expect(result.cost).toBeUndefined();
  });

  it('retains single-model pricing when no fallbacks are configured', async () => {
    reply(undefined);
    const result = await provider({ models: [] }, primary).callApi('Hi');
    expect(result.cost).toBeCloseTo(0.005, 10);
  });
});
