import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { createMartLLMProvider, MartLLMProvider } from '../../src/providers/martllm';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

const fetch = mockHttp('MARTLLM_');
const request = () => fetch.mock.lastCall![0];
const model = 'deepseek/deepseek-v4.1-flash';
const baseUrl = 'https://api.martllm.com/v1';

function provider(config: Record<string, unknown> = {}, name = model) {
  return new MartLLMProvider(name, { config });
}

beforeEach(() => {
  fetch.mockImplementation(async () =>
    Response.json({ choices: [{ message: { content: 'ok' } }] }),
  );
  return mockProcessEnv({
    MARTLLM_API_KEY: 'martllm-test-key',
    OPENAI_API_KEY: 'openai-test-key',
    OPENAI_API_HOST: 'openai.example.com',
  });
});
afterEach(() => vi.restoreAllMocks());

describe('MartLLM requests', () => {
  it('uses its own host and key without falling back to OpenAI settings', async () => {
    const p = provider();
    await p.callApi('Hi');
    const { url, headers } = request();
    expect(url).toBe(baseUrl + '/chat/completions');
    expect(headers.get('authorization')).toBe('Bearer martllm-test-key');
    expect(headers.get('http-referer')).toBe('https://promptfoo.dev/');
    expect(headers.get('x-title')).toBe('promptfoo');
    expect(p.id()).toBe(`martllm:${model}`);
  });

  it('loads through the provider factory', async () => {
    const p = await loadApiProvider(`martllm:${model}`);
    expect(p.id()).toBe(`martllm:${model}`);
    await p.callApi('Hi');
    expect(request().url).toBe(baseUrl + '/chat/completions');
  });

  it('requires its own credential', async () => {
    mockProcessEnv({ MARTLLM_API_KEY: undefined });
    await expect(provider().callApi('Hi')).rejects.toThrow('MARTLLM_API_KEY');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the configured key out of serialized output', () => {
    const p = createMartLLMProvider(`martllm:${model}`, {
      config: { apiKey: 'inline-test-key' },
    });
    const saved = JSON.stringify(p);
    expect(saved).not.toContain('inline-test-key');
    expect(JSON.parse(saved)).toMatchObject({ provider: 'martllm', model });
  });
});
