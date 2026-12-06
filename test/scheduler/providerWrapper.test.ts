import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProviderRateLimitOptions,
  getOriginalProvider,
  isRateLimitWrapped,
  wrapProvidersWithRateLimiting,
  wrapProviderWithRateLimiting,
} from '../../src/scheduler/providerWrapper';
import { createMockProvider } from '../factories/provider';

import type { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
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

    it('retains the original provider for identity checks while scheduling calls once', async () => {
      mockExecute.mockImplementation(async (_provider, callFn) => callFn());
      const wrappedProvider = wrapProviderWithRateLimiting(mockProvider, mockRegistry);
      const wrappedAgain = wrapProviderWithRateLimiting(wrappedProvider, mockRegistry);

      expect(getOriginalProvider(mockProvider)).toBe(mockProvider);
      expect(getOriginalProvider(wrappedProvider)).toBe(mockProvider);
      expect(getOriginalProvider(wrappedAgain)).toBe(mockProvider);
      expect(wrappedAgain).toBe(wrappedProvider);
      // Spreading public provider properties must not leak the private original reference.
      const copy = { ...wrappedProvider };
      expect(getOriginalProvider(copy)).toBe(copy);
      expect(Reflect.get(copy, Symbol.for('promptfoo.rateLimitWrapped'))).toBe(true);
      expect(wrapProviderWithRateLimiting(copy, mockRegistry)).toBe(copy);

      expect(await wrappedAgain.callApi('image rubric')).toEqual({ output: 'test output' });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockProvider.callApi).toHaveBeenCalledExactlyOnceWith(
        'image rubric',
        undefined,
        undefined,
      );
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

    it('preserves wrappers created by module copies using the legacy boolean marker', () => {
      Object.defineProperty(mockProvider, Symbol.for('promptfoo.rateLimitWrapped'), {
        value: true,
      });

      expect(isRateLimitWrapped(mockProvider)).toBe(true);
      expect(getOriginalProvider(mockProvider)).toBe(mockProvider);
      expect(wrapProviderWithRateLimiting(mockProvider, mockRegistry)).toBe(mockProvider);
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
