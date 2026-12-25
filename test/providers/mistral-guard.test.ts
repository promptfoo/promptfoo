import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache, getCache, isCacheEnabled } from '../../src/cache';
import { MistralChatCompletionProvider } from '../../src/providers/mistral';
import { withPrivateRangeGuard } from '../../src/util/fetch/guardContext';
import { createMockChatResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async () => ({
  ...(await vi.importActual('../../src/cache')),
  fetchWithCache: vi.fn(),
  getCache: vi.fn(),
  isCacheEnabled: vi.fn(),
}));

vi.mock('../../src/util', async () => ({
  ...(await vi.importActual('../../src/util')),
  maybeLoadToolsFromExternalFile: vi.fn(),
}));

describe('Mistral guarded in-flight dedupe partition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWithCache).mockReset();
    vi.mocked(isCacheEnabled).mockReturnValue(false);
    vi.mocked(getCache).mockReturnValue({
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn(),
      wrap: vi.fn(),
      del: vi.fn(),
      clear: vi.fn(),
      stores: [
        {
          get: vi.fn(),
          set: vi.fn(),
        },
      ] as any,
      mget: vi.fn(),
      mset: vi.fn(),
      mdel: vi.fn(),
      reset: vi.fn(),
      ttl: vi.fn(),
      on: vi.fn(),
      removeAllListeners: vi.fn(),
    } as any);
  });

  it('does not let a guarded call join an unguarded in-flight request', async () => {
    const provider = new MistralChatCompletionProvider('mistral-tiny');
    vi.spyOn(provider, 'getApiKey').mockReturnValue('fake-api-key');

    // The unguarded call stays in flight while the guarded one starts. If
    // the dedupe key had no guard-context component, the guarded call
    // would join it and receive its response without ever executing the
    // guarded transport, so a public URL that redirects into private
    // space would go unvalidated for the guarded caller.
    let release!: (value: Awaited<ReturnType<typeof fetchWithCache>>) => void;
    const gate = new Promise<Awaited<ReturnType<typeof fetchWithCache>>>((resolve) => {
      release = resolve;
    });
    vi.mocked(fetchWithCache).mockImplementationOnce(() => gate);
    vi.mocked(fetchWithCache).mockResolvedValueOnce(createMockChatResponse('guarded answer'));

    const unguarded = provider.callApi('Hello');
    await vi.waitFor(() => expect(vi.mocked(fetchWithCache)).toHaveBeenCalledTimes(1));
    const guarded = withPrivateRangeGuard(() => provider.callApi('Hello'));
    await vi.waitFor(() => expect(vi.mocked(fetchWithCache)).toHaveBeenCalledTimes(2));
    release(createMockChatResponse('unguarded answer'));

    const [unguardedResult, guardedResult] = await Promise.all([unguarded, guarded]);
    expect(unguardedResult.output).toBe('unguarded answer');
    expect(guardedResult.output).toBe('guarded answer');
  });

  it('still dedupes two guarded calls with each other', async () => {
    const provider = new MistralChatCompletionProvider('mistral-tiny');
    vi.spyOn(provider, 'getApiKey').mockReturnValue('fake-api-key');

    let release!: (value: Awaited<ReturnType<typeof fetchWithCache>>) => void;
    const gate = new Promise<Awaited<ReturnType<typeof fetchWithCache>>>((resolve) => {
      release = resolve;
    });
    vi.mocked(fetchWithCache).mockImplementationOnce(() => gate);

    const first = withPrivateRangeGuard(() => provider.callApi('Hello'));
    await vi.waitFor(() => expect(vi.mocked(fetchWithCache)).toHaveBeenCalledTimes(1));
    const second = withPrivateRangeGuard(() => provider.callApi('Hello'));
    release(createMockChatResponse('shared answer'));

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(vi.mocked(fetchWithCache)).toHaveBeenCalledTimes(1);
    expect(firstResult.output).toBe('shared answer');
    expect(secondResult.output).toBe('shared answer');
  });
});
