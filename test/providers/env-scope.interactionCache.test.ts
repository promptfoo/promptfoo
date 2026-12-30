import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import * as googleUtil from '../../src/providers/google/util';
import { loadApiProvider } from '../../src/providers/index';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cache')>()),
  fetchWithCache: vi.fn(),
}));

vi.mock('../../src/providers/google/util', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/google/util')>()),
  getGoogleClient: vi.fn(),
}));

// Read key selection without dispatching an authenticated request, including providers
// whose key getter is protected/private because it is normally used by callApi.

describe('provider environment scopes', () => {
  let restoreEnv: () => void;
  beforeEach(() => {
    restoreEnv = mockProcessEnv({}, { clear: true });
    vi.mocked(fetchWithCache).mockReset();
    vi.mocked(googleUtil.getGoogleClient).mockReset();
  });
  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it.each(
    ['google', 'palm'].flatMap((prefix) =>
      [
        'gemini-omni-flash-preview',
        'gemini-omni-1.1-flash',
        'gemini-robotics-er-2-preview',
      ].flatMap((model) => [`${prefix}:${model}`, `${prefix}:interactions:${model}`]),
    ),
  )('the %s loader preserves the provider legacy alias', async (route) => {
    vi.mocked(fetchWithCache).mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
      status: 200,
      statusText: 'OK',
    });
    const provider = await loadApiProvider(route, {
      env: { GOOGLE_API_KEY: 'suite-key' },
      options: { env: { GOOGLE_GENERATIVE_AI_API_KEY: 'provider-key' } },
    });
    await provider.callApi('hello');
    expect(fetchWithCache).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-goog-api-key': 'provider-key' }),
      }),
      expect.any(Number),
      'json',
      // Video requests bypass the cache; text requests use a credential-free key.
      route.includes('gemini-omni')
        ? { bust: true, sanitizeResponse: expect.any(Function) }
        : {
            sanitizeResponse: expect.any(Function),
            canCacheResponse: expect.any(Function),
            cacheKey: expect.stringMatching(/^google:interactions:v2:[0-9a-f]{64}$/),
          },
    );
  });
});
