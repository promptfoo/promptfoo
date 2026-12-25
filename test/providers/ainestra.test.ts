import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AINESTRA_DEFAULT_BASE_URL,
  AinestraChatProvider,
  AinestraImageProvider,
  createAinestraProvider,
  resolveAinestraApiUrl,
} from '../../src/providers/ainestra';
import { loadApiProvider } from '../../src/providers/index';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

const fetch = mockHttp('AINESTRA_');
const request = () => fetch.mock.lastCall![0];
const defaultModel = 'deepseek-v4-pro';

function chatProvider(config: Record<string, unknown> = {}, name = defaultModel) {
  return new AinestraChatProvider(name, { config });
}

aroundEach(withoutCache);
beforeEach(() => {
  fetch.mockImplementation(async () =>
    Response.json({ choices: [{ message: { content: 'ok' } }] }),
  );
  return mockProcessEnv({
    AINESTRA_API_KEY: 'ainestra-test-token',
    OPENAI_API_KEY: 'openai-other-token',
    OPENAI_API_HOST: 'openai.example.com',
    OPENAI_API_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_ORGANIZATION: 'org-private',
  });
});
afterEach(() => vi.restoreAllMocks());

describe('Ainestra Cloud provider', () => {
  it('stores inline apiKey for outbound auth only and redacts it in toJSON()', async () => {
    const p = chatProvider({ temperature: 0.4, apiKey: 'inline-secret-token' });
    expect(p.toString()).toBe(`[Ainestra Cloud Provider ${defaultModel}]`);
    expect(p.getApiUrlDefault()).toBe(AINESTRA_DEFAULT_BASE_URL);

    await p.callApi('Hi');
    expect(request().headers.get('authorization')).toBe('Bearer inline-secret-token');

    const saved = JSON.stringify(p);
    expect(saved).not.toContain('inline-secret-token');
    expect(JSON.parse(saved)).toMatchObject({
      provider: 'ainestra',
      model: defaultModel,
      config: {
        temperature: 0.4,
        apiKeyEnvar: 'AINESTRA_API_KEY',
        apiBaseUrl: AINESTRA_DEFAULT_BASE_URL,
      },
    });
  });

  it('isolates host, credential, OpenAI-Organization header, and tracing identity from OPENAI_*', async () => {
    const spans = installTracerSpy();
    const p = await loadApiProvider('ainestra:claude-fable-5', {
      options: { config: { apiBaseUrl: '', apiKeyEnvar: '' } },
    });
    expect(p.id()).toBe('ainestra:claude-fable-5');

    const result = await p.callApi('Hello');
    expect(result.output).toBe('ok');

    const { url, headers } = request();
    expect(url).toBe(`${AINESTRA_DEFAULT_BASE_URL}/chat/completions`);
    expect(await request().json()).toMatchObject({ model: 'claude-fable-5' });
    expect(headers.get('authorization')).toBe('Bearer ainestra-test-token');
    expect(headers.has('openai-organization')).toBe(false);
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('ainestra');
  });

  it('preserves explicit apiHost overrides over apiBaseUrl and default URL for chat and image', async () => {
    expect(resolveAinestraApiUrl({ apiHost: 'proxy.example.com' })).toBe(
      'https://proxy.example.com/v1',
    );
    expect(
      resolveAinestraApiUrl({
        apiHost: 'proxy.example.com',
        apiBaseUrl: 'https://ignored.example.com/v1',
      }),
    ).toBe('https://proxy.example.com/v1');

    const chat = chatProvider({ apiHost: 'chat-proxy.example.com' });
    expect(chat.config.apiBaseUrl).toBeUndefined();
    expect(chat.getApiUrl()).toBe('https://chat-proxy.example.com/v1');
    await chat.callApi('Hi');
    expect(request().url).toBe('https://chat-proxy.example.com/v1/chat/completions');

    const img = new AinestraImageProvider('gpt-image-2.6', {
      config: { apiHost: 'img-proxy.example.com', apiKey: 'img-inline-token' },
    });
    expect(img.config.apiBaseUrl).toBeUndefined();
    expect(img.getApiUrl()).toBe('https://img-proxy.example.com/v1');
    expect(img.getApiUrlDefault()).toBe(AINESTRA_DEFAULT_BASE_URL);
    expect(img.getApiKey()).toBe('img-inline-token');
    const serialized = JSON.stringify(img);
    expect(serialized).not.toContain('img-inline-token');
    expect(JSON.parse(serialized)).toMatchObject({
      provider: 'ainestra',
      model: 'gpt-image-2.6',
    });
  });

  it('supports explicit ainestra:chat:<model> and ainestra:image:<model> paths', async () => {
    const chat = await loadApiProvider('ainestra:chat:gpt-5.6-sol');
    expect(chat).toBeInstanceOf(AinestraChatProvider);
    expect(chat.id()).toBe('ainestra:gpt-5.6-sol');

    const img = await loadApiProvider('ainestra:image:gpt-image-2.6');
    expect(img).toBeInstanceOf(AinestraImageProvider);
    expect(img.id()).toBe('ainestra:image:gpt-image-2.6');
    expect(img.toString()).toBe('[Ainestra Cloud Image Provider gpt-image-2.6]');
    expect((img as AinestraImageProvider).getApiUrl()).toBe(AINESTRA_DEFAULT_BASE_URL);
    expect((img as AinestraImageProvider).getApiKey()).toBe('ainestra-test-token');
  });

  it('falls back to AINESTRA_DEFAULT_BASE_URL when apiBaseUrl is cleared and honors custom proxy/envar', async () => {
    const p = chatProvider({ apiBaseUrl: 'https://old.example.com/v1' });
    p.config.apiBaseUrl = undefined;
    await p.callApi('Hi');
    expect(request().url).toBe(`${AINESTRA_DEFAULT_BASE_URL}/chat/completions`);

    mockProcessEnv({ CUSTOM_AINESTRA_TOKEN: 'custom-token-val' });
    await chatProvider({
      apiBaseUrl: 'https://proxy.example.com/v1',
      apiKeyEnvar: 'CUSTOM_AINESTRA_TOKEN',
    }).callApi('Hi');
    expect(request().url).toBe('https://proxy.example.com/v1/chat/completions');
    expect(request().headers.get('authorization')).toBe('Bearer custom-token-val');
  });

  it('requires AINESTRA_API_KEY and does not fall back to OPENAI_API_KEY', async () => {
    mockProcessEnv({ AINESTRA_API_KEY: undefined });
    await expect(chatProvider().callApi('Hi')).rejects.toThrow('AINESTRA_API_KEY');
    expect(fetch).not.toHaveBeenCalled();

    const img = new AinestraImageProvider('gpt-image-2.6');
    expect(img.getApiKey()).toBeUndefined();

    await chatProvider({ apiKeyRequired: false }).callApi('Hi');
    expect(request().headers.has('authorization')).toBe(false);
  });

  it('respects scoped env and explicit id overrides in createAinestraProvider', async () => {
    const p = createAinestraProvider('ainestra:kimi-k3', {
      id: 'ainestra-custom',
      env: { AINESTRA_API_KEY: 'scoped-token' },
    });
    expect(p.id()).toBe('ainestra-custom');
    await p.callApi('Hi');
    expect(request().headers.get('authorization')).toBe('Bearer scoped-token');
  });

  it.each([
    ['ainestra:embedding:text-embedding-3-small', 'Unsupported Ainestra Cloud provider subtype'],
    ['ainestra:embeddings:text-embedding-3-small', 'Unsupported Ainestra Cloud provider subtype'],
    ['ainestra:completion:deepseek-v4-pro', 'Unsupported Ainestra Cloud provider subtype'],
    ['ainestra:responses:gpt-5.6-sol', 'Unsupported Ainestra Cloud provider subtype'],
    ['ainestra:moderation:omni-moderation', 'Unsupported Ainestra Cloud provider subtype'],
    ['ainestra:', 'Model name is required'],
    ['ainestra:chat', 'Model name is required'],
    ['ainestra:chat:', 'Model name is required'],
    ['ainestra:image', 'Model name is required'],
    ['ainestra:image:', 'Model name is required'],
  ])('fails fast for invalid or unsupported route %s', (route, expectedError) => {
    expect(() => createAinestraProvider(route)).toThrow(expectedError);
  });
});
