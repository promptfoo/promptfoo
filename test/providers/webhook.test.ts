import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { WebhookProvider } from '../../src/providers/webhook';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache');

describe('WebhookProvider', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('constructor', () => {
    it('should create instance with url', () => {
      const provider = new WebhookProvider('http://test.com');
      expect(provider.webhookUrl).toBe('http://test.com');
    });

    it('should create instance with url and options', () => {
      const provider = new WebhookProvider('http://test.com', {
        id: 'test-id',
        config: { foo: 'bar' },
      });
      expect(provider.webhookUrl).toBe('http://test.com');
      expect(provider.config).toEqual({ foo: 'bar' });
      expect(provider.id()).toBe('test-id');
    });
  });

  describe('id', () => {
    it('should return webhook url id', () => {
      const provider = new WebhookProvider('http://test.com');
      expect(provider.id()).toBe('webhook:http://test.com');
    });
  });

  describe('toString', () => {
    it('should return string representation', () => {
      const provider = new WebhookProvider('http://test.com');
      expect(provider.toString()).toBe('[Webhook Provider http://test.com]');
    });
  });

  describe('callApi', () => {
    it.each(['before', 'during', 'late'])('rejects cancellation %s transport', async (stage) => {
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('stop webhook'));
        if (stage === 'during') {
          throw controller.signal.reason;
        }
        return createMockFetchResponse({ output: 'late response' });
      });
      if (stage === 'before') {
        controller.abort(new Error('stop webhook'));
      }
      const provider = new WebhookProvider('http://fixture.test');
      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'stop webhook' });
      expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
    });

    it('retains an unrelated transport failure when cancellation happens concurrently', async () => {
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockImplementation(async () => {
        controller.abort(new Error('pause'));
        throw new SyntaxError('independent JSON parse failure');
      });
      const provider = new WebhookProvider('http://fixture.test');
      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).resolves.toMatchObject({
        error: expect.stringContaining('independent JSON parse failure'),
      });
    });

    it('should call webhook and return output', async () => {
      const mockFetchResponse = createMockFetchResponse({
        output: 'test response',
      });

      vi.mocked(fetchWithCache).mockResolvedValue(mockFetchResponse);

      const provider = new WebhookProvider('http://test.com');
      const result = await provider.callApi('test prompt');

      expect(fetchWithCache).toHaveBeenCalledWith(
        'http://test.com',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompt: 'test prompt',
          }),
        },
        300000,
        'json',
      );

      expect(result).toEqual({
        output: 'test response',
        cached: false,
        latencyMs: undefined,
      });
    });

    it('should include config in request if provided', async () => {
      const mockFetchResponse = createMockFetchResponse({
        output: 'test response',
      });

      vi.mocked(fetchWithCache).mockResolvedValue(mockFetchResponse);

      const provider = new WebhookProvider('http://test.com', {
        config: { foo: 'bar' },
      });

      await provider.callApi('test prompt');

      expect(fetchWithCache).toHaveBeenCalledWith(
        'http://test.com',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompt: 'test prompt',
            config: { foo: 'bar' },
          }),
        },
        300000,
        'json',
      );
    });

    it('should handle fetch errors', async () => {
      vi.mocked(fetchWithCache).mockRejectedValue(new Error('Network error'));

      const provider = new WebhookProvider('http://test.com');
      const result = await provider.callApi('test prompt');

      expect(result).toEqual({
        error: 'Webhook call error: Error: Network error',
      });
    });

    it('should handle invalid response format', async () => {
      const mockFetchResponse = createMockFetchResponse({
        foo: 'bar',
      });

      vi.mocked(fetchWithCache).mockResolvedValue(mockFetchResponse);

      const provider = new WebhookProvider('http://test.com');
      const result = await provider.callApi('test prompt');

      expect(result).toEqual({
        error: 'Webhook response error: Unexpected response format: {"foo":"bar"}',
      });
    });
  });
});
