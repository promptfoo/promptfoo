import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkProviderSetup } from '../../src/evaluator/providerSetup';
import {
  createProviderRateLimitOptions,
  isRateLimitWrapped,
  wrapProvidersWithRateLimiting,
  wrapProviderWithRateLimiting,
} from '../../src/scheduler/providerWrapper';
import { createMockProvider } from '../factories/provider';

import type { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../src/types/providers';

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
    it('preserves class setup failures with the original instance, context, and cancellation signal', async () => {
      class LocalProvider implements ApiProvider {
        checkSetupOnEval = true;
        message = 'Local prerequisite missing';
        callApi = vi.fn().mockResolvedValue({ output: 'Workload must not start' });
        id() {
          return 'local-provider';
        }
        async checkSetup(
          _context?: CallApiContextParams,
          options?: Pick<CallApiOptionsParams, 'abortSignal'>,
        ) {
          options?.abortSignal?.throwIfAborted();
          return { success: false, message: this.message };
        }
      }
      const provider = new LocalProvider();
      const originalCheck = vi.spyOn(LocalProvider.prototype, 'checkSetup');
      const wrapped = wrapProviderWithRateLimiting(provider, mockRegistry);
      const wrappedCheck = vi.spyOn(wrapped, 'checkSetup');
      const context = { vars: { local: true }, prompt: { raw: 'Read', label: 'Read' } };
      const failure = await checkProviderSetup(wrapped, context, {
        abortSignal: new AbortController().signal,
      });
      expect(failure).toMatchObject({
        error: provider.message,
        incurredCost: 0,
        tokenUsage: { numRequests: 0 },
        metadata: { providerSetup: { workloadStarted: false } },
      });
      expect(wrappedCheck).toHaveBeenCalledExactlyOnceWith(context, {
        abortSignal: expect.any(AbortSignal),
      });
      expect(originalCheck.mock.calls[0]).toEqual(wrappedCheck.mock.calls[0]);
      expect(originalCheck.mock.contexts[0]).toBe(provider);
      expect(provider.callApi).not.toHaveBeenCalled();
      expect(mockExecute).not.toHaveBeenCalled();
    });
    it('delegates per-call exemption from class prototypes with the original context and instance', async () => {
      class LocalProvider implements ApiProvider {
        config = { local: true };
        id() {
          return 'local-provider';
        }
        callApi = vi.fn().mockResolvedValue({ output: 'Local result' });
        isHistoricalReplay(context?: { vars: Record<string, unknown> }) {
          return this.config.local && context?.vars.local === true;
        }
      }
      const provider = new LocalProvider();
      const context = { vars: { local: true }, prompt: { raw: 'Read', label: 'Read' } };
      const classify = vi.spyOn(LocalProvider.prototype, 'isHistoricalReplay');
      mockExecute.mockImplementation(async (_provider, callFn) => callFn());
      const wrapped = wrapProviderWithRateLimiting(provider, mockRegistry);
      expect(wrapped.isHistoricalReplay?.(context)).toBe(true);
      await wrapped.callApi('Read', context);
      expect(classify).toHaveBeenCalledWith(context);
      expect(classify.mock.contexts.every((instance) => instance === provider)).toBe(true);
      expect(mockExecute).toHaveBeenLastCalledWith(
        provider,
        expect.any(Function),
        expect.objectContaining({ skipRateLimit: true }),
      );
      await wrapped.callApi('Read', { ...context, vars: { local: false } });
      expect(mockExecute).toHaveBeenLastCalledWith(
        provider,
        expect.any(Function),
        expect.objectContaining({ skipRateLimit: false }),
      );
    });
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
    it('does not apply historical retry headers or delays to an opted-out response', () => {
      const options = createProviderRateLimitOptions();
      const response: ProviderResponse = {
        error: 'Recorded 429 rate limit',
        retryable: false,
        metadata: {
          rateLimitKind: 'rate_limit',
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: {
              'retry-after': '3600',
              'x-ratelimit-remaining-requests': '0',
              'x-ratelimit-reset-requests': '3600s',
            },
          },
        },
      };

      expect(options.shouldRecoverConcurrency?.(response)).toBe(false);
      expect(options.isRateLimited?.(response)).toBe(false);
      expect(options.getHeaders?.(response)).toBeUndefined();
      expect(options.getRetryAfter?.(response, new Error('retry after 3600'))).toBeUndefined();
    });

    it.each([undefined, true])(
      'retains live and cached recovery when retryable is %s',
      (retryable) => {
        const options = createProviderRateLimitOptions();
        expect(options.shouldRecoverConcurrency?.({ output: 'Live result', retryable })).toBe(true);
        expect(
          options.shouldRecoverConcurrency?.({ output: 'Cached result', cached: true, retryable }),
        ).toBe(true);
      },
    );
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
