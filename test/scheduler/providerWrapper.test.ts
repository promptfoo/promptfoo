import { beforeEach, describe, expect, it, vi } from 'vitest';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import {
  createProviderRateLimitOptions,
  isRateLimitWrapped,
  wrapProvidersWithRateLimiting,
  wrapProviderWithRateLimiting,
} from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { ApiProvider, ProviderResponse } from '../../src/types/providers';

describe('providerWrapper', () => {
  let mockProvider: ApiProvider;
  let mockRegistry: RateLimitRegistry;
  let mockExecute: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockExecute = vi.fn();

    mockProvider = createMockProvider({
      response: { output: 'test output' },
      config: { apiKey: 'test-key' },
    });

    // Create a mock registry with the execute method
    mockRegistry = {
      execute: mockExecute,
    } as unknown as RateLimitRegistry;
  });

  describe('wrapProviderWithRateLimiting', () => {
    it.each([
      ['callEmbeddingApi', ['text']],
      ['callClassificationApi', ['text']],
      ['callSimilarityApi', ['expected', 'actual']],
      ['callModerationApi', ['prompt', 'response']],
    ] as const)(
      'rate limits %s and forwards its receiver and arguments',
      async (method, inputs) => {
        const context = { prompt: { raw: 'text', label: 'text' }, vars: {} };
        const options = { abortSignal: new AbortController().signal };
        const response = { tokenUsage: { total: 2 } };
        const operation = vi.fn().mockResolvedValue(response);
        Object.defineProperty(mockProvider, method, { value: operation });
        if (method === 'callEmbeddingApi') {
          mockProvider.supportsEmbeddingCancellation = true;
        }
        mockExecute.mockImplementation(async (_provider, callFn) => callFn());

        const wrapped = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
        const args = [...inputs, ...(method === 'callClassificationApi' ? [] : [context]), options];
        const result = await Reflect.apply(wrapped[method]!, wrapped, args);

        expect(result).toBe(response);
        expect(mockExecute).toHaveBeenCalledOnce();
        expect(mockExecute).toHaveBeenCalledWith(
          mockProvider,
          expect.any(Function),
          expect.objectContaining({
            abortSignal: options.abortSignal,
            getHeaders: expect.any(Function),
            isRateLimited: expect.any(Function),
            getRetryAfter: expect.any(Function),
          }),
        );
        expect(operation).toHaveBeenCalledWith(...args);
        expect(operation.mock.contexts[0]).toBe(mockProvider);
      },
    );

    it('ignores non-callable inherited operations', () => {
      const provider = Object.assign(
        Object.create({ callSimilarityApi: 'unsupported' }),
        mockProvider,
      );
      expect(
        wrapProviderWithRateLimiting(provider, mockRegistry).callSimilarityApi,
      ).toBeUndefined();
    });

    it('removes a cancelled legacy embedding call from the registry queue', async () => {
      const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
      const controller = new AbortController();
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const callEmbeddingApi = vi.fn(async () => {
        started.resolve();
        await release.promise;
        return { embedding: [1] };
      });
      const wrapped = wrapProviderWithRateLimiting({ ...mockProvider, callEmbeddingApi }, registry);

      try {
        const active = wrapped.callEmbeddingApi!('active');
        await started.promise;
        const queued = withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
          wrapped.callEmbeddingApi!('queued'),
        );
        const settled = Promise.allSettled([active, queued]);
        controller.abort();
        release.resolve();

        expect((await settled)[1]).toEqual({
          status: 'rejected',
          reason: controller.signal.reason,
        });
        expect(callEmbeddingApi).toHaveBeenCalledExactlyOnceWith('active');
      } finally {
        release.resolve();
        registry.dispose();
      }
    });

    it('does not access excluded operation getters when wrapping', () => {
      const provider = {
        ...mockProvider,
        promptfooCapabilities: ['callApi'] as const,
        get callEmbeddingApi(): never {
          throw new Error('unsupported');
        },
      };
      expect(wrapProviderWithRateLimiting(provider, mockRegistry).callEmbeddingApi).toBeUndefined();
    });
    it.each(['callApi', 'callEmbeddingApi'] as const)(
      'defers cleanup until a cancelled %s settles',
      async (method) => {
        const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
        const controller = new AbortController();
        const started = createDeferred<void>();
        const release = createDeferred<void>();
        const cleaned = createDeferred<void>();
        const cleanup = vi.fn(() => cleaned.resolve());
        const wrapped = wrapProviderWithRateLimiting(
          {
            ...mockProvider,
            cleanup,
            async [method]() {
              started.resolve();
              await release.promise;
              return { output: 'ok', embedding: [1] };
            },
          },
          registry,
        );

        try {
          await providerRegistry.withEvaluation(async () => {
            await providerRegistry.cleanupWhenIdle([wrapped]);
            const invocation = withProviderCallExecutionContext(
              { abortSignal: controller.signal },
              () => providerRegistry.withProvider(wrapped, () => wrapped[method]!('active')),
            );
            await started.promise;
            controller.abort();
            await expect(invocation).rejects.toBe(controller.signal.reason);
          });
          expect(cleanup).not.toHaveBeenCalled();
        } finally {
          release.resolve();
          registry.dispose();
        }
        await cleaned.promise;
        expect(cleanup).toHaveBeenCalledOnce();
      },
    );

    it('should wrap provider callApi with registry.execute', async () => {
      mockExecute.mockImplementation(async (_provider, callFn) => callFn());

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test prompt');

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute).toHaveBeenCalledWith(
        mockProvider,
        expect.any(Function),
        expect.objectContaining({
          getHeaders: expect.any(Function),
          isRateLimited: expect.any(Function),
          getRetryAfter: expect.any(Function),
        }),
      );
    });

    it('should preserve other provider properties', () => {
      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);

      expect(wrappedProvider.id()).toBe('test-provider');
      expect(wrappedProvider.config).toEqual({ apiKey: 'test-key' });
    });

    it('should preserve id() method from class prototype', () => {
      // This tests the specific bug where spread operator doesn't copy prototype methods.
      // When a provider is a class instance, id() is on the prototype, not an own property.
      class TestProvider implements ApiProvider {
        callApi = vi.fn().mockResolvedValue({ output: 'test' });

        id(): string {
          return 'class-based-provider';
        }
      }

      const classProvider = new TestProvider();
      const wrappedProvider = wrapProviderWithRateLimiting(classProvider, mockRegistry);

      // Verify that id() works on the wrapped provider
      expect(wrappedProvider.id()).toBe('class-based-provider');
    });

    it('should not double-wrap already wrapped providers', () => {
      const wrappedOnce = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      const wrappedTwice = wrapProviderWithRateLimiting(wrappedOnce, mockRegistry);

      expect(wrappedOnce).toBe(wrappedTwice);
    });

    it('should mark wrapped provider with symbol', () => {
      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);

      expect(isRateLimitWrapped(wrappedProvider)).toBe(true);
      expect(isRateLimitWrapped(mockProvider)).toBe(false);
    });
  });

  describe('wrapProvidersWithRateLimiting', () => {
    it('should wrap multiple providers', () => {
      const provider1 = createMockProvider({ id: 'provider-1' });
      const provider2 = createMockProvider({ id: 'provider-2' });

      const wrappedProviders = wrapProvidersWithRateLimiting([provider1, provider2], mockRegistry);

      expect(wrappedProviders).toHaveLength(2);
      expect(isRateLimitWrapped(wrappedProviders[0])).toBe(true);
      expect(isRateLimitWrapped(wrappedProviders[1])).toBe(true);
    });
  });

  describe('rate limit detection callbacks', () => {
    it('detects transient result-level availability failures', () => {
      const options = createProviderRateLimitOptions();

      expect(
        options.isRetryableResult?.({
          error: 'temporary failure',
          metadata: {
            retryableErrorKind: 'transient_availability',
            http: { status: 503, statusText: 'Service Unavailable' },
          },
        }),
      ).toBe(true);
      expect(
        options.isRetryableResult?.({
          error: 'ordinary HTTP failure',
          metadata: { http: { status: 503, statusText: 'Service Unavailable' } },
        }),
      ).toBe(false);
    });

    it('combines safe retry accounting into the terminal result', () => {
      const options = createProviderRateLimitOptions();
      const retryResult: ProviderResponse = {
        error: 'temporary failure',
        tokenUsage: {
          total: 5,
          prompt: 3,
          completion: 2,
          numRequests: 1,
          completionDetails: { reasoning: 1 },
        },
        cost: 0.007,
      };

      const result = options.finalizeResult?.(
        {
          output: 'Recovered',
          tokenUsage: {
            total: 10,
            prompt: 7,
            completion: 3,
            numRequests: 1,
            completionDetails: { reasoning: 2 },
          },
          cost: 0.013,
        },
        [retryResult],
      );

      expect(result).toEqual({
        output: 'Recovered',
        tokenUsage: {
          total: 15,
          prompt: 10,
          completion: 5,
          numRequests: 2,
          completionDetails: { reasoning: 3 },
        },
        cost: 0.02,
      });
    });

    it('drops unsafe retry accounting fields', () => {
      const options = createProviderRateLimitOptions();
      const retryResult: ProviderResponse = {
        error: 'temporary failure',
        tokenUsage: {
          total: Number.POSITIVE_INFINITY,
          prompt: -1,
          completion: 2,
          numRequests: Number.NaN,
        },
        cost: Number.POSITIVE_INFINITY,
      };

      const result = options.finalizeResult?.({ output: 'Recovered' }, [retryResult]);

      expect(result).toEqual({
        output: 'Recovered',
        tokenUsage: { completion: 2, numRequests: 2 },
      });
    });

    it('does not retain an unsafe terminal cost', () => {
      const options = createProviderRateLimitOptions();

      const result = options.finalizeResult?.(
        { output: 'Recovered', cost: Number.POSITIVE_INFINITY },
        [{ error: 'temporary failure', cost: 0.01 }],
      );

      expect(result).toEqual({
        output: 'Recovered',
        tokenUsage: { numRequests: 2 },
        cost: 0.01,
      });
    });

    it('should detect rate limit from HTTP 429 status', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const result: ProviderResponse = {
        output: 'test',
        metadata: { http: { status: 429, statusText: 'Too Many Requests', headers: {} } },
      };
      expect(capturedOptions.isRateLimited(result, undefined)).toBe(true);
    });

    it('should detect explicit transient rate limit metadata without error text parsing', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const result: ProviderResponse = {
        error: 'SDK throttle',
        metadata: { rateLimitKind: 'rate_limit' },
      };
      expect(capturedOptions.isRateLimited(result, undefined)).toBe(true);
    });

    it('should detect rate limit from error message', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const error = new Error('Error 429: rate limit exceeded');
      expect(capturedOptions.isRateLimited(undefined, error)).toBe(true);
    });

    it('should extract headers from metadata.http.headers', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const result: ProviderResponse = {
        output: 'test',
        metadata: {
          http: {
            status: 200,
            statusText: 'OK',
            headers: { 'retry-after': '60' },
          },
        },
      };

      const headers = capturedOptions.getHeaders(result);
      expect(headers).toEqual({ 'retry-after': '60' });
    });

    it('should keep hard-quota headers out of the rate-limit state', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const headers = {
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '3600s',
      };
      const quota: ProviderResponse = {
        error: 'Quota exceeded: HTTP 429 Too Many Requests (code: credit_balance_exhausted)',
        metadata: {
          rateLimitKind: 'quota',
          http: { status: 429, statusText: 'Too Many Requests', headers },
        },
      };
      expect(capturedOptions.getHeaders(quota)).toBeUndefined();
      expect(capturedOptions.isRateLimited(quota, undefined)).toBe(false);

      const throttle: ProviderResponse = {
        error: 'Rate limit exceeded: HTTP 429 Too Many Requests',
        metadata: {
          rateLimitKind: 'rate_limit',
          http: { status: 429, statusText: 'Too Many Requests', headers },
        },
      };
      expect(capturedOptions.getHeaders(throttle)).toEqual(headers);
    });

    it('should parse retry-after header', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const result: ProviderResponse = {
        output: 'test',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'Retry-After': '30' },
          },
        },
      };

      // Headers are normalized to lowercase in getRetryAfter
      const retryAfter = capturedOptions.getRetryAfter(result, undefined);
      expect(retryAfter).toBe(30000); // 30 seconds in ms
    });

    it('should ignore non-finite retry-after-ms and fall back to retry-after', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const result: ProviderResponse = {
        output: 'test',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '9'.repeat(400), 'retry-after': '30' },
          },
        },
      };

      expect(capturedOptions.getRetryAfter(result, undefined)).toBe(30000);
    });

    it('should ignore a non-finite retry-after parsed from the error message', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const overflowingRetryAfter = `retry after ${'9'.repeat(400)}`;
      const error = new Error(overflowingRetryAfter);
      expect(capturedOptions.getRetryAfter(undefined, error)).toBeUndefined();
    });

    it('should read a finite retryAfterMs value from an error', async () => {
      let capturedOptions: any;
      mockExecute.mockImplementation(async (_provider, callFn, options) => {
        capturedOptions = options;
        return callFn();
      });

      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      await wrappedProvider.callApi('test');

      const error = Object.assign(new Error('service restart'), { retryAfterMs: 15000 });
      expect(capturedOptions.getRetryAfter(undefined, error)).toBe(15000);
    });
  });
});
