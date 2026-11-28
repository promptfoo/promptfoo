import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { fetchHuggingFaceMetadata } from '../../src/util/huggingfaceMetadata';
import { mockProcessEnv } from './utils';

vi.mock('../../src/cache', () => ({ fetchWithCache: vi.fn() }));
let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({ HF_TOKEN: undefined });
});
afterEach(() => {
  restoreEnv();
  vi.resetAllMocks();
});

it('authenticates private model metadata requests with HF_TOKEN', async () => {
  mockProcessEnv({ HF_TOKEN: 'fixture-hub-token' });
  vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
    const authorized =
      new Headers(options?.headers).get('Authorization') === 'Bearer fixture-hub-token';
    return {
      data: authorized ? { sha: 'private-revision' } : {},
      status: authorized ? 200 : 401,
      statusText: authorized ? 'OK' : 'Unauthorized',
      cached: false,
    };
  });
  expect((await fetchHuggingFaceMetadata('owner/private-model')).sha).toBe('private-revision');
});

it('keeps public metadata requests anonymous when no token is configured', async () => {
  vi.mocked(fetchWithCache).mockResolvedValue({
    data: { sha: 'public-revision' },
    status: 200,
    statusText: 'OK',
    cached: false,
  });
  await fetchHuggingFaceMetadata('owner/public-model');
  expect(
    new Headers(vi.mocked(fetchWithCache).mock.calls[0][1]?.headers).has('Authorization'),
  ).toBe(false);
});

it('surfaces rejected credentials without including the token', async () => {
  mockProcessEnv({ HF_TOKEN: 'fixture-rejected-token' });
  vi.mocked(fetchWithCache).mockResolvedValue({
    data: {},
    status: 401,
    statusText: 'Unauthorized',
    cached: false,
  });
  const request = fetchHuggingFaceMetadata('owner/private-model');
  await expect(request).rejects.toThrow('status 401: Unauthorized');
  await expect(request).rejects.not.toThrow('fixture-rejected-token');
});
