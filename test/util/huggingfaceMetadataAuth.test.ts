import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import logger from '../../src/logger';
import { fetchHuggingFaceMetadata } from '../../src/util/huggingfaceMetadata';
import { mockProcessEnv } from './utils';

vi.mock('../../src/cache', () => ({ fetchWithCache: vi.fn() }));
let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({ HF_TOKEN: undefined, OPENAI_API_KEY: 'unrelated-fixture' });
});
afterEach(() => {
  restoreEnv();
  vi.resetAllMocks();
  vi.restoreAllMocks();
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
  const [url, options] = vi.mocked(fetchWithCache).mock.calls[0];
  expect(url).toBe('https://huggingface.co/api/models/owner/private-model');
  expect(options).toMatchObject({ requireSecureTransport: true, redirect: 'error' });
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-rejected-token');
  await expect(request).rejects.not.toThrow('fixture-rejected-token');
});

it.each(['\nfixture-secret', 'fixture\nsecret', 'fixture\rsecret', 'fixture\u0100secret'])(
  'rejects malformed bearer credentials without exposing their value',
  async (token) => {
    mockProcessEnv({ HF_TOKEN: token });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const request = fetchHuggingFaceMetadata('owner/private-model');
    await expect(request).rejects.toThrow('HF_TOKEN is not a valid bearer token');
    await expect(request).rejects.not.toThrow('fixture');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture');
    expect(fetchWithCache).not.toHaveBeenCalled();
  },
);

it('redacts a valid token reflected in a transport exception', async () => {
  const token = 'fixture-reflected-token';
  mockProcessEnv({ HF_TOKEN: token });
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.mocked(fetchWithCache).mockRejectedValue(new Error(`Invalid Authorization: Bearer ${token}`));
  const request = fetchHuggingFaceMetadata('owner/private-model');
  await expect(request).rejects.toThrow('[REDACTED]');
  await expect(request).rejects.not.toThrow(token);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
});

it.each(['../other', 'owner/.', 'owner/%2e%2e', 'owner/model?override'])(
  'rejects invalid model path %s before sending credentials',
  async (id) => {
    mockProcessEnv({ HF_TOKEN: 'fixture' });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await expect(fetchHuggingFaceMetadata(id)).rejects.toThrow('Invalid HuggingFace model ID');
    expect(warn).not.toHaveBeenCalled();
    expect(fetchWithCache).not.toHaveBeenCalled();
  },
);
