import { aroundEach, beforeEach, expect, it } from 'vitest';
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

it.each([
  ['', 'genmagic:chat:google/gemma-4-31b-it:free'],
  ['chat:', 'genmagic:chat:google/gemma-4-31b-it:free'],
])('loads genmagic:%s with :free model suffix preserved', async (prefix, id) => {
  const provider = await loadApiProvider('genmagic:' + prefix + model);
  expect(provider.id()).toBe(id);
  await expect(provider.callApi('Hello')).rejects.toThrow('GenMagic API key is not set');
  expect(http).not.toHaveBeenCalled();

  mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
  http.mockResolvedValueOnce(Response.json(reply));
  expect(await provider.callApi('Hello')).toMatchObject({
    output: 'genmagic reply',
    tokenUsage: { prompt: 5, completion: 4, total: 9 },
  });
  expect(await sent('/chat/completions')).toMatchObject({ model });
});

it('loads genmagic:image:<model> with the GenMagic image endpoint', async () => {
  const provider = await loadApiProvider('genmagic:image:google/gemini-nano-banana-3');
  expect(provider.id()).toBe('genmagic:image:google/gemini-nano-banana-3');
  mockProcessEnv({ GENMAGIC_API_KEY: 'gm-test-key' });
  http.mockResolvedValueOnce(
    Response.json({
      data: [{ url: 'https://genmagic.co/media/example.png' }],
    }),
  );
  const result = await provider.callApi('A minimalist ceramic mug on oak');
  expect(result.output).toContain('https://genmagic.co/media/example.png');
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
  ['genmagic:unknown:foo', 'Unknown GenMagic provider sub-type "unknown"'],
  ['genmagic:chat:', 'GenMagic model name is required'],
  ['genmagic:', 'GenMagic model name is required'],
])('rejects invalid provider path %s', (path, expectedError) => {
  expect(() => createGenMagicProvider(path)).toThrow(expectedError);
});
