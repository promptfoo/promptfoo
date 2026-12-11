import { aroundEach, beforeEach, expect, it } from 'vitest';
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
});

it.each(['vuto:', 'vuto:chat', 'vuto:chat:'])('rejects missing model name for %s', (path) => {
  expect(() => createVutoProvider(path)).toThrow(/Vuto provider requires a model name/);
});
