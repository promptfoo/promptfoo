import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { createOrcaRouterProvider, OrcaRouterProvider } from '../../src/providers/orcarouter';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

const fetch = mockHttp('ORCAROUTER_');
const request = () => fetch.mock.lastCall![0];
const model = 'openai/gpt-5.5';
const opus = 'anthropic/claude-opus-4.7';
const baseUrl = 'https://api.orcarouter.ai/v1';
const template = { route: '{{ mode }}', models: ['openai/gpt-4o', '{{ secondary }}'] };
const vars = { mode: 'fallback', secondary: opus, effort: 'high' };
const routed = { route: 'fallback', models: ['openai/gpt-4o', opus] };

function provider(config: Record<string, unknown> = {}, name = model) {
  return new OrcaRouterProvider(name, { config });
}

aroundEach(withoutCache);
beforeEach(() => {
  fetch.mockImplementation(async () =>
    Response.json({ choices: [{ message: { content: 'ok' } }] }),
  );
  return mockProcessEnv({
    ORCAROUTER_API_KEY: 'orca-key',
    OPENAI_API_KEY: 'openai-key',
    OPENAI_API_HOST: 'openai.example.com',
    OPENAI_API_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_ORGANIZATION: 'org-private',
  });
});
afterEach(() => vi.restoreAllMocks());

describe('OrcaRouter requests', () => {
  it('stores an inline credential only for outbound authentication', async () => {
    const p = provider({ temperature: 0.7, apiKey: 'private-key' });
    await p.callApi('Hi');
    expect(request().headers.get('authorization')).toBe('Bearer private-key');
    const saved = JSON.stringify(p);
    expect(saved).not.toContain('private-key');
    expect(JSON.parse(saved)).toMatchObject({
      provider: 'orcarouter',
      model,
      config: { temperature: 0.7, apiKeyEnvar: 'ORCAROUTER_API_KEY', apiBaseUrl: baseUrl },
    });
  });

  it('uses its own host, key, attribution and tracing identity alongside OpenAI settings', async () => {
    const spans = installTracerSpy();
    const p = await loadApiProvider('orcarouter:openai/gpt-4o:extended', {
      options: { config: { apiBaseUrl: '', apiKeyEnvar: '', showThinking: false } },
    });
    expect(p.id()).toBe('orcarouter:openai/gpt-4o:extended');
    fetch.mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: { content: 'hi!', reasoning_content: 'hidden' },
            logprobs: {
              content: [
                { token: 'hi', logprob: -0.5 },
                { token: '!', logprob: -1.25 },
              ],
            },
          },
        ],
      }),
    );
    expect(await p.callApi('Hi', undefined, { includeLogProbs: true })).toMatchObject({
      output: 'hi!',
      logProbs: [-0.5, -1.25],
    });
    const { url, headers } = request();
    expect(url).toBe(baseUrl + '/chat/completions');
    expect(await request().json()).toMatchObject({
      model: 'openai/gpt-4o:extended',
      logprobs: true,
    });
    expect(headers.get('authorization')).toBe('Bearer orca-key');
    expect(headers.get('http-referer')).toBe('https://promptfoo.dev/');
    expect(headers.get('x-title')).toBe('promptfoo');
    expect(headers.has('openai-organization')).toBe(false);
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('orcarouter');
  });

  it('routes to its own host when the configured URL is cleared', async () => {
    const p = provider({ apiBaseUrl: 'https://old.example.com' });
    p.config.apiBaseUrl = undefined;
    await p.callApi('Hi');
    expect(request().url).toBe(baseUrl + '/chat/completions');
  });

  it('makes one authenticated request to a throttled proxy with a zero retry budget', async () => {
    mockProcessEnv({ CUSTOM_ORCA_KEY: 'custom-key' });
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'busy' } },
        { status: 429, headers: { 'retry-after-ms': '0' } },
      ),
    );
    const result = await provider({
      apiKeyEnvar: 'CUSTOM_ORCA_KEY',
      apiBaseUrl: 'https://proxy.example.com/v1',
      maxRetries: 0,
      headers: { 'X-Title': 'my-app', 'X-Tenant': 'acme' },
    }).callApi('Hi');
    const { url, headers } = request();
    expect(url).toBe('https://proxy.example.com/v1/chat/completions');
    expect(headers.get('authorization')).toBe('Bearer custom-key');
    expect(headers.get('http-referer')).toBe('https://promptfoo.dev/');
    expect(headers.get('x-title')).toBe('my-app');
    expect(headers.get('x-tenant')).toBe('acme');
    expect(fetch).toHaveBeenCalledOnce();
    expect(result.metadata).toMatchObject({ rateLimitKind: 'rate_limit', http: { status: 429 } });
  });

  it('requires its own credential unless authentication is disabled', async () => {
    mockProcessEnv({ ORCAROUTER_API_KEY: undefined });
    await expect(provider().callApi('Hi')).rejects.toThrow('ORCAROUTER_API_KEY');
    expect(fetch).not.toHaveBeenCalled();
    await provider({ apiKeyRequired: false }).callApi('Hi');
    const { headers } = request();
    expect(headers.has('authorization')).toBe(false);
    expect(headers.get('x-title')).toBe('promptfoo');
    expect(headers.get('http-referer')).toBe('https://promptfoo.dev/');
  });

  const outer = { id: 'custom', env: { ORCAROUTER_API_KEY: 'scoped-key' } };
  const inner = { id: 'configured', env: { ORCAROUTER_API_KEY: 'configured-key' } };
  it.each([
    [outer, 'custom', 'scoped-key'],
    [{ ...outer, config: inner }, 'configured', 'configured-key'],
  ] as const)('resolves the effective ID and scoped key (%j)', async (options, id, key) => {
    const p = createOrcaRouterProvider('orcarouter:' + model, options);
    expect(p.id()).toBe(id);
    await p.callApi('Hi');
    expect(request().headers.get('authorization')).toBe('Bearer ' + key);
  });

  it.each([model, opus])('renders provider routing and reasoning effort for %s', async (name) => {
    await provider({ ...template, reasoning_effort: '{{ effort }}' }, name).callApi('Hi', {
      vars,
      prompt: { raw: 'Hi', label: 'Hi' },
    });
    expect(await request().json()).toMatchObject({ ...routed, reasoning_effort: 'high' });
  });

  it('prefers rendered prompt routing over provider defaults', async () => {
    await provider({ models: ['ignored-model'], route: 'auto' }).callApi('Hi', {
      vars,
      prompt: { raw: 'Hi', label: 'Hi', config: template },
    });
    expect(await request().json()).toMatchObject(routed);
  });

  it('removes passthrough temperature when a rendered fallback rejects it', async () => {
    await provider({ passthrough: { ...template, temperature: 0.7 } }, 'openai/gpt-4o').callApi(
      'Hi',
      { vars, prompt: { raw: 'Hi', label: 'Hi' } },
    );
    const body = await request().json();
    expect(body).toMatchObject(routed);
    expect(body).not.toHaveProperty('temperature');
  });

  it.each([opus, 'anthropic/claude-opus-25', 'deepseek/deepseek-reasoner', 'deepseek/deepseek-r3'])(
    'omits even a passthrough temperature for %s while preserving max_tokens',
    async (name) => {
      await provider({ max_tokens: 48, passthrough: { temperature: 0.7 } }, name).callApi('Hi');
      const body = await request().json();
      expect(body).not.toHaveProperty('temperature');
      expect(body.max_tokens).toBe(48);
    },
  );

  it('retains temperature for earlier Opus models', async () => {
    await provider({ temperature: 0.7 }, 'anthropic/claude-opus-3').callApi('Hi');
    expect((await request().json()).temperature).toBe(0.7);
  });
});

it('does not re-add reasoning_effort after an explicit false override', async () => {
  const p = new OrcaRouterProvider('openai/gpt-5.5', {
    config: {
      isReasoningModel: false,
      reasoning_effort: 'high',
      max_tokens: 33,
      temperature: 0.5,
    },
  });

  const { body } = await p.getOpenAiBody('Hi');

  expect(body).toMatchObject({ max_tokens: 33, temperature: 0.5 });
  expect(body.reasoning_effort).toBeUndefined();
});

it('keeps rendered effort ahead of passthrough without an override', async () => {
  await provider(
    { reasoning_effort: '{{ effort }}', passthrough: { reasoning_effort: 'none' } },
    'meta/llama',
  ).callApi('Hi', { vars, prompt: { raw: 'Hi', label: 'Hi' } });
  expect(await request().json()).toMatchObject({ reasoning_effort: 'high' });
});

it('preserves explicit null effort on a forced alias', async () => {
  await provider({ isReasoningModel: true, reasoning_effort: null }, 'meta/llama').callApi('Hi');
  expect(await request().json()).toHaveProperty('reasoning_effort', null);
});
