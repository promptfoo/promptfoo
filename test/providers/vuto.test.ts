import { aroundEach, beforeEach, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { createVutoProvider } from '../../src/providers/vuto';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const send = mockHttp('VUTO_');
const model = 'vuto-2';
const base = 'https://vuto.ai/v2';
const answer = {
  choices: [
    {
      message: { content: 'CWE-89', reasoning_content: 'Internal reasoning' },
      finish_reason: 'stop',
    },
  ],
  usage: { total_tokens: 50, prompt_tokens: 20, completion_tokens: 30 },
};

aroundEach(withCompletedCache);
beforeEach(() => {
  send.mockImplementation(async () => Response.json(answer));
  return mockProcessEnv({
    VUTO_API_KEY: 'ambient-vuto-key',
    OPENAI_API_KEY: 'unrelated-openai-key',
    OPENAI_BASE_URL: 'https://unrelated-openai.invalid/v1',
    OPENAI_ORGANIZATION: 'unrelated-org',
  });
});

function sent() {
  return send.mock.lastCall![0];
}

it('sends requests to vuto.ai/v2 with VUTO_API_KEY, rendered reasoning_effort, and no OpenAI org header', async () => {
  const provider = await loadApiProvider(`vuto:${model}`, {
    options: { config: { reasoning_effort: 'high', max_tokens: 4096, temperature: 0.2 } },
  });
  const question = 'Identify the CWE for SQL injection.';
  const result = await provider.callApi(question, {
    vars: { effort: 'low' },
    prompt: { raw: question, label: 'quick', config: { reasoning_effort: '{{effort}}' } },
  });

  expect(result).toMatchObject({
    output: 'CWE-89',
    tokenUsage: { total: 50, prompt: 20, completion: 30, numRequests: 1 },
  });

  const req = sent();
  expect(req.url).toBe(`${base}/chat/completions`);
  expect(req.headers.get('authorization')).toBe('Bearer ambient-vuto-key');
  expect(req.headers.get('openai-organization')).toBeNull();

  const body = await req.json();
  expect(body).toMatchObject({
    model,
    reasoning_effort: 'low',
    max_tokens: 4096,
    temperature: 0.2,
  });

  await provider.callApi(question);
  expect(await sent().json()).toMatchObject({ reasoning_effort: 'high' });
});

it('supports vuto:chat:<model> syntax and masks apiKey in toJSON', async () => {
  const provider = await loadApiProvider(`vuto:chat:${model}`, {
    options: { config: { apiKey: 'explicit-secret' } },
  });
  expect(provider.id()).toBe(`vuto:${model}`);
  expect(provider.toString()).toBe(`[Vuto Provider ${model}]`);
  const json = (provider as { toJSON: () => Record<string, unknown> }).toJSON();
  expect(json.provider).toBe('vuto');
  expect(json.model).toBe(model);
  expect((json.config as Record<string, unknown>).apiKey).toBeUndefined();
});

it('does not fall back to OPENAI_API_KEY when VUTO_API_KEY is unset', async () => {
  const restore = mockProcessEnv({
    VUTO_API_KEY: undefined,
    OPENAI_API_KEY: 'openai-only-key',
  });
  try {
    const provider = createVutoProvider(`vuto:${model}`);
    await expect(provider.callApi('hello')).rejects.toThrow(/VUTO_API_KEY/);
  } finally {
    restore();
  }
});

it('preserves explicit empty VUTO_API_KEY override over inherited host credential', async () => {
  const providerFromTopEnv = await loadApiProvider(`vuto:${model}`, {
    env: { VUTO_API_KEY: '' },
  });
  await expect(providerFromTopEnv.callApi('hello')).rejects.toThrow(/VUTO_API_KEY/);
  expect(send).not.toHaveBeenCalled();

  const providerFromOptionEnv = await loadApiProvider(`vuto:${model}`, {
    options: { env: { VUTO_API_KEY: '' } },
  });
  await expect(providerFromOptionEnv.callApi('hello')).rejects.toThrow(/VUTO_API_KEY/);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  [401, 'Unauthorized', { error: { message: 'Invalid API key.' } }, 'Invalid API key.'],
  [
    503,
    'Service Unavailable',
    { error: { message: 'Service temporarily unavailable' } },
    'Service temporarily unavailable',
  ],
])(
  'returns normalized API error metadata for HTTP %i %s responses',
  async (status, statusText, payload, expectedDetail) => {
    send.mockResolvedValueOnce(Response.json(payload, { status, statusText }));
    const provider = await loadApiProvider(`vuto:${model}`, {
      options: { config: { maxRetries: 0 } },
    });
    const result = await provider.callApi('ping');

    expect(result.error).toContain(`API error: ${status} ${statusText}`);
    expect(result.error).toContain(expectedDetail);
    expect(result.metadata).toMatchObject({
      http: {
        status,
        statusText,
      },
    });
  },
);

it('returns structured rate-limit metadata when HTTP 429 exhausts retries', async () => {
  send.mockResolvedValueOnce(
    Response.json(
      { error: { message: 'Rate limit exceeded' } },
      { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after-ms': '0' } },
    ),
  );
  const provider = await loadApiProvider(`vuto:${model}`, {
    options: { config: { maxRetries: 0 } },
  });
  const result = await provider.callApi('ping');

  expect(result.error).toMatch(/rate limit/i);
  expect(result.metadata).toMatchObject({
    rateLimitKind: expect.any(String),
    http: {
      status: 429,
      statusText: 'Too Many Requests',
      headers: expect.objectContaining({ 'retry-after-ms': '0' }),
    },
  });
});

it('retries HTTP 429 responses and succeeds on the subsequent attempt', async () => {
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    send
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'Rate limit exceeded' } },
          { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after-ms': '0' } },
        ),
      )
      .mockResolvedValueOnce(Response.json(answer));

    const onResponseHeaders = vi.fn();
    const provider = await loadApiProvider(`vuto:${model}`, {
      options: { config: { maxRetries: 1 } },
    });
    const result = await provider.callApi('ping', undefined, { onResponseHeaders });

    expect(send).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      output: 'CWE-89',
      tokenUsage: { total: 50, prompt: 20, completion: 30, numRequests: 1 },
    });
    expect(onResponseHeaders).toHaveBeenCalledWith(
      expect.objectContaining({ 'retry-after-ms': '0' }),
      expect.objectContaining({ status: 429 }),
    );
  } finally {
    randomSpy.mockRestore();
  }
});

it('honors VUTO_API_BASE_URL env override and config apiBaseUrl', async () => {
  const envProvider = await loadApiProvider(`vuto:${model}`, {
    env: { VUTO_API_BASE_URL: 'https://custom.vuto.example/v2' },
  });
  await envProvider.callApi('ping');
  expect(sent().url).toBe('https://custom.vuto.example/v2/chat/completions');

  const cfgProvider = await loadApiProvider(`vuto:${model}`, {
    options: { config: { apiBaseUrl: 'https://override.vuto.example/v2' } },
    env: { VUTO_API_BASE_URL: 'https://custom.vuto.example/v2' },
  });
  await cfgProvider.callApi('ping');
  expect(sent().url).toBe('https://override.vuto.example/v2/chat/completions');

  const hostProvider = await loadApiProvider(`vuto:${model}`, {
    options: { config: { apiHost: 'gateway.vuto.example' } },
  });
  await hostProvider.callApi('ping');
  expect(sent().url).toBe('https://gateway.vuto.example/v1/chat/completions');
});

it('renders reasoning_effort templates when callApi is invoked without context', async () => {
  const provider = await loadApiProvider(`vuto:${model}`, {
    options: { config: { reasoning_effort: '{{ effort | default("low") }}' } },
  });
  await provider.callApi('ping');
  expect(await sent().json()).toMatchObject({ reasoning_effort: 'low' });
});

it.each(['vuto:', 'vuto:chat', 'vuto:chat:'])('rejects missing model name for %s', (path) => {
  expect(() => createVutoProvider(path)).toThrow(/Vuto provider requires a model name/);
});
