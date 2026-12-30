import { aroundEach, beforeEach, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { createGenMagicProvider } from '../../src/providers/genmagic';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const http = mockHttp('GENMAGIC_');
aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({
    OPENAI_API_KEY: 'unrelated',
    OPENAI_ORGANIZATION: 'unrelated',
    OPENAI_API_HOST: 'unrelated',
    OPENAI_API_BASE_URL: 'unrelated',
    OPENAI_BASE_URL: 'unrelated',
    CUSTOM_GENMAGIC_KEY: 'proxy-key',
  }),
);

const reply = {
  choices: [{ message: { content: 'genmagic reply' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
};
const model = 'google/gemma-4-31b-it:free';
const base = 'https://genmagic.co/api/v1';

async function sent(path: string) {
  expect(http).toHaveBeenCalledOnce();
  const [request] = http.mock.calls[0];
  expect(request.url).toBe(base + path);
  expect(request.headers.get('authorization')).toBe('Bearer gm-test-key');
  expect(request.headers.has('openai-organization')).toBe(false);
  expect(JSON.stringify(Object.fromEntries(request.headers))).not.toContain('unrelated');
  return request.json();
}

it.each(['chat', 'image'])('isolates %s credentials and respects the configured proxy', (type) => {
  const provider = createGenMagicProvider(`genmagic:${type}:model`, {
    providerOptions: {
      config: { apiHost: 'proxy.example', apiKey: 'private-credential' },
      env: { GENMAGIC_API_KEY: 'scoped-credential' },
    },
  });
  expect(provider.getApiUrl()).toBe('https://proxy.example/v1');
  expect(provider.getApiKey()).toBe('private-credential');
  expect(JSON.stringify(provider)).not.toContain('credential');
});

it.each(['chat', 'image'])('keeps ambient OpenAI endpoints off the %s route', (type) => {
  const provider = createGenMagicProvider(`genmagic:${type}:model`, {
    providerOptions: {
      config: { apiBaseUrl: '', apiKey: '' },
      env: { GENMAGIC_API_KEY: 'scoped' },
    },
  });
  expect(provider.getApiUrl()).toBe(base);
  expect(provider.getApiKey()).toBe('');
});

it.each([
  ['', 'genmagic:chat:google/gemma-4-31b-it:free'],
  ['chat:', 'genmagic:chat:google/gemma-4-31b-it:free'],
])('loads genmagic:%s with :free model suffix preserved', async (prefix, id) => {
  const provider = await loadApiProvider('genmagic:' + prefix + model);
  expect(provider.id()).toBe(id);
  await expect(provider.callApi('Hello')).rejects.toThrow('GenMagic API key is not set');
  expect(http).not.toHaveBeenCalled();

  mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
  http.mockResolvedValueOnce(Response.json(reply, { headers: { 'X-Cost-Cents': '0' } }));
  expect(await provider.callApi('Hello')).toMatchObject({
    output: 'genmagic reply',
    cost: 0,
    tokenUsage: { prompt: 5, completion: 4, total: 9 },
    metadata: { genmagic: { costCents: 0 } },
  });
  expect(await sent('/chat/completions')).toMatchObject({ model });
});

it('reports reconciled USD cost from X-Cost-Cents response header', async () => {
  const provider = await loadApiProvider('genmagic:anthropic/claude-sonnet-5.5');
  mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
  http.mockResolvedValueOnce(Response.json(reply, { headers: { 'X-Cost-Cents': '1.25' } }));
  const result = await provider.callApi('Summarize this');
  expect(result.output).toBe('genmagic reply');
  expect(result.cost).toBeCloseTo(0.0125, 6);
  expect(result.metadata?.genmagic).toEqual({ costCents: 1.25 });
});

it('loads genmagic:image:<model> with the GenMagic image endpoint', async () => {
  const provider = await loadApiProvider('genmagic:image:google/gemini-nano-banana-3');
  expect(provider.id()).toBe('genmagic:image:google/gemini-nano-banana-3');
  mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
  http.mockResolvedValueOnce(
    Response.json(
      { data: [{ url: 'https://genmagic.co/media/example.png' }] },
      { headers: { 'X-Cost-Cents': '2.25', 'x-private': 'omit' } },
    ),
  );
  const result = await provider.callApi('A minimalist ceramic mug on oak');
  expect(result.output).toContain('https://genmagic.co/media/example.png');
  expect(result.cost).toBeCloseTo(0.0225);
  expect(result.metadata?.genmagic).toEqual({ costCents: 2.25 });
  expect(JSON.stringify(result)).not.toContain('x-private');
  expect(await sent('/images/generations')).toMatchObject({
    model: 'google/gemini-nano-banana-3',
  });
});

it('supports custom apiBaseUrl and apiKeyEnvar overrides', async () => {
  const provider = createGenMagicProvider('genmagic:anthropic/claude-sonnet-5.5', {
    config: {
      id: 'custom-genmagic',
      config: {
        apiBaseUrl: 'https://proxy.invalid/v1',
        apiKeyEnvar: 'CUSTOM_GENMAGIC_KEY',
      },
    },
  });
  http.mockResolvedValueOnce(Response.json(reply));
  await provider.callApi('Hello');
  const [request] = http.mock.calls[0];
  expect(request.url).toBe('https://proxy.invalid/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer proxy-key');
});

it.each([
  [402, 'Payment Required', 'insufficient_credits', 'API error: 402 Payment Required'],
  [
    429,
    'Too Many Requests',
    'rate_limit_exceeded',
    'Rate limit exceeded: HTTP 429 Too Many Requests',
  ],
  [500, 'Internal Server Error', 'internal_error', 'API error: 500 Internal Server Error'],
] as const)(
  'returns structured error for chat HTTP %i without retrying when retries are disabled',
  async (status, statusText, code, expectedSubstring) => {
    const provider = await loadApiProvider('genmagic:anthropic/claude-sonnet-5.5', {
      options: { config: { maxRetries: 0 } },
    });
    mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Request rejected', code } },
        { status, statusText, headers: { 'retry-after-ms': '1' } },
      ),
    );
    const result = await provider.callApi('Hello');
    expect(result.error).toContain(expectedSubstring);
    expect(http).toHaveBeenCalledOnce();
  },
);

it('retries a transient chat HTTP 429 and returns the recovered response', async () => {
  vi.useFakeTimers();
  try {
    const provider = await loadApiProvider('genmagic:anthropic/claude-sonnet-5.5', {
      options: { config: { maxRetries: 1 } },
    });
    mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
    http
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'Temporarily rate limited', code: 'rate_limit_exceeded' } },
          { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after-ms': '1' } },
        ),
      )
      .mockResolvedValueOnce(Response.json(reply, { headers: { 'X-Cost-Cents': '0.5' } }));
    const pending = provider.callApi('Hello');
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('genmagic reply');
    expect(result.cost).toBeCloseTo(0.005, 6);
    expect(http).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [
    402,
    'Payment Required',
    { error: { message: 'Insufficient credits' } },
    'API error: 402 Payment Required',
  ],
  [
    500,
    'Internal Server Error',
    { error: { message: 'Image backend error' } },
    'API error: 500 Internal Server Error',
  ],
] as const)(
  'returns structured error for image HTTP %i failure',
  async (status, statusText, body, expectedSubstring) => {
    const provider = await loadApiProvider('genmagic:image:google/gemini-nano-banana-3');
    mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
    http.mockResolvedValueOnce(Response.json(body, { status, statusText }));
    const result = await provider.callApi('A minimalist ceramic mug');
    expect(result.error).toContain(expectedSubstring);
    expect(http).toHaveBeenCalledOnce();
  },
);

it('retries a transient image HTTP 429 and returns the generated image', async () => {
  vi.useFakeTimers();
  try {
    const provider = await loadApiProvider('genmagic:image:google/gemini-nano-banana-3');
    mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
    http
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'Rate limit exceeded' } },
          { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after-ms': '1' } },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [{ url: 'https://genmagic.co/media/retried.png' }],
        }),
      );
    const pending = provider.callApi('A minimalist ceramic mug');
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('https://genmagic.co/media/retried.png');
    expect(http).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('preserves reported header cost on cached replay and honors prompt-level cost overrides', async () => {
  const provider = await loadApiProvider('genmagic:anthropic/claude-sonnet-5.5');
  mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
  http.mockResolvedValueOnce(Response.json(reply, { headers: { 'X-Cost-Cents': '1.25' } }));
  const first = await provider.callApi('Cache me');
  const cached = await provider.callApi('Cache me');
  expect(first.cost).toBeCloseTo(0.0125, 6);
  expect(cached.cached).toBe(true);
  expect(cached.cost).toBeCloseTo(0.0125, 6);
  expect(http).toHaveBeenCalledOnce();

  http.mockResolvedValueOnce(Response.json(reply, { headers: { 'X-Cost-Cents': '1.25' } }));
  const overridden = await provider.callApi('Override cost', {
    prompt: { raw: 'Override cost', label: 'override', config: { cost: 0.002 } },
    vars: {},
  });
  expect(overridden.cost).toBeCloseTo(0.002 * 9, 6);
  expect(overridden.metadata?.genmagic).toEqual({ costCents: 1.25 });
});

it.each([
  ['genmagic:unknown:foo', 'Unknown GenMagic provider sub-type "unknown"'],
  ['genmagic:chat:', 'GenMagic model name is required'],
  ['genmagic:image:   ', 'GenMagic model name is required'],
  ['genmagic:', 'GenMagic model name is required'],
])('rejects invalid provider path %s', (path, expectedError) => {
  expect(() => createGenMagicProvider(path)).toThrow(expectedError);
});
