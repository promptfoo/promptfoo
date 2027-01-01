import { aroundEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { createAbliterationProvider } from '../../src/providers/abliteration';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const send = mockHttp('ABLIT_');
const large = 'abliterated-model-large-v2';
const base = 'https://api.abliteration.ai/v1';
const answer = {
  choices: [
    {
      message: { content: 'CWE-89', reasoning_content: 'Private reasoning' },
      finish_reason: 'stop',
    },
  ],
  usage: { total_tokens: 50, prompt_tokens: 20, completion_tokens: 30 },
};

aroundEach(withCompletedCache);
beforeEach(() => {
  send.mockImplementation(async () => Response.json(answer));
  return mockProcessEnv({
    ABLIT_KEY: 'ambient',
    OPENAI_API_KEY: 'unrelated',
    OPENAI_ORGANIZATION: 'unrelated',
  });
});

function sent() {
  return send.mock.lastCall![0];
}

function load(config: Record<string, unknown>) {
  return loadApiProvider('abliteration:' + large, { options: { config } });
}

it('sends rendered Large V2 effort and returns the final answer with token usage', async () => {
  const provider = await load({ reasoning_effort: 'max', max_tokens: 16384, temperature: 0.2 });
  const question = 'Identify the CWE for SQL injection.';
  const result = await provider.callApi(question, {
    vars: { effort: 'low' },
    prompt: { raw: question, label: 'quick', config: { reasoning_effort: '{{effort}}' } },
  });
  expect(result).toMatchObject({
    output: 'CWE-89',
    tokenUsage: { total: 50, prompt: 20, completion: 30, numRequests: 1 },
  });
  const body = await sent().json();
  expect(body).toMatchObject({
    model: large,
    reasoning_effort: 'low',
    max_tokens: 16384,
    temperature: 0.2,
  });
  expect(body).not.toHaveProperty('max_completion_tokens');

  await provider.callApi(question);
  expect(await sent().json()).toMatchObject({ reasoning_effort: 'max' });
});

it.each([
  ['abliterated-model', 'none'],
  ['abliterated-model-large', 'xhigh'],
  [large, 'high'],
])(
  'sends reasoning effort on %s without changing sampling or limit',
  async (model, reasoning_effort) => {
    const warn = vi.spyOn(logger, 'warn');
    onTestFinished(() => warn.mockRestore());
    const config = { reasoning_effort, temperature: 0.2, max_tokens: 16384 };
    const provider = await loadApiProvider('abliteration:' + model, { options: { config } });
    await provider.callApi('question');
    const body = await sent().json();
    expect(body).toMatchObject({ model, ...config });
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Ignoring reasoning_effort'),
      expect.anything(),
    );
    expect(body).not.toHaveProperty('max_completion_tokens');
  },
);

it.each([null, '{{missing}}'])('omits effort %s when it has no value', async (reasoning_effort) => {
  const provider = await load({ reasoning_effort });
  await provider.callApi('question', { vars: {}, prompt: { raw: 'question', label: 'example' } });
  expect(await sent().json()).not.toHaveProperty('reasoning_effort');
});

it.each(['low', null])('honors explicit passthrough effort %s', async (reasoning_effort) => {
  const passthrough = { reasoning_effort, include_reasoning: false };
  const provider = await load({ reasoning_effort: 'max', passthrough });
  await provider.callApi('question');
  expect(await sent().json()).toMatchObject(passthrough);
});

it('routes a colon-bearing chat model with its native key and exposes reasoning on request', async () => {
  mockProcessEnv({ ABLIT_API_BASE_URL: '' });
  const provider = await loadApiProvider('abliteration:chat:org:model:name', {
    options: { config: { showThinking: true } },
  });
  expect(provider.id()).toBe('abliteration:org:model:name');
  const messages = [{ role: 'user', content: 'Classify the weakness' }];
  const result = await provider.callApi(JSON.stringify(messages));
  expect(result.output).toBe('Thinking: Private reasoning\n\nCWE-89');
  expect(sent().url).toBe(base + '/chat/completions');
  expect(sent().method).toBe('POST');
  expect(sent().headers.get('authorization')).toBe('Bearer ambient');
  expect(sent().headers.get('content-type')).toBe('application/json');
  expect(sent().headers.has('openai-organization')).toBe(false);
  const body = await sent().json();
  expect(body).toMatchObject({ model: 'org:model:name', messages });
  expect(body).not.toHaveProperty('reasoning_effort');
});

const custom = { apiKey: 'explicit-secret', apiBaseUrl: 'https://config.test/v1' };
const env = { ABLIT_KEY: 'scoped', ABLIT_API_BASE_URL: 'https://scope.test/v1' };
it.each([
  [{ providerOptions: { config: custom, env }, config: { env } }, 'config', 'explicit-secret'],
  [{ config: { env } }, 'scope', 'scoped'],
  [{ providerOptions: { config: { apiBaseUrl: ' ' } } }, 'host', 'ambient'],
] as const)('uses the selected endpoint and key with %j', async (options, source, key) => {
  mockProcessEnv({ ABLIT_API_BASE_URL: 'https://host.test/v1' });
  const provider = createAbliterationProvider('abliteration:model', options);
  await provider.callApi('question');
  expect(sent().url).toBe('https://' + source + '.test/v1/chat/completions');
  expect(sent().headers.get('authorization')).toBe('Bearer ' + key);
  expect(JSON.parse(JSON.stringify(provider))).toMatchObject({
    provider: 'abliteration',
    model: 'model',
  });
  expect(JSON.stringify(provider)).not.toContain('explicit-secret');
});

it('requires an Abliteration credential even when OpenAI credentials are present', async () => {
  mockProcessEnv({ ABLIT_KEY: undefined });
  const provider = await load({});
  await expect(provider.callApi('question')).rejects.toThrow(/API key is not set.*ABLIT_KEY/);
  expect(send).not.toHaveBeenCalled();
});

it('returns the status and retry delay from a rejected request', async () => {
  send.mockImplementation(async () =>
    Response.json(
      { error: { message: 'throttled' } },
      {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'retry-after': '60' },
      },
    ),
  );
  const provider = await load({ maxRetries: 0 });
  const result = await provider.callApi('question');
  expect(result.error).toContain('429');
  expect(result.metadata?.http).toMatchObject({ status: 429, headers: { 'retry-after': '60' } });
});
