import { getEventListeners } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EchoProvider } from '../../src/providers/echo';

describe('EchoProvider', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with default options', () => {
      const provider = new EchoProvider();
      expect(provider['options']).toEqual({});
      expect(provider.label).toBeUndefined();
      expect(provider.config).toBeUndefined();
      expect(provider.delay).toBeUndefined();
    });

    it('should initialize with provided options', () => {
      const options = {
        config: { test: 'value' },
        label: 'Test Echo',
        delay: 100,
        transform: 'return { output: input.toUpperCase() };',
      };
      const provider = new EchoProvider(options);
      expect(provider).toEqual(
        expect.objectContaining({
          options,
          label: 'Test Echo',
          config: { test: 'value' },
          delay: 100,
        }),
      );
    });

    it('should initialize with id function if id is provided', () => {
      const options = { id: 'custom-echo' };
      const provider = new EchoProvider(options);
      expect(provider.id()).toBe('custom-echo');
    });
  });

  describe('id', () => {
    it('should return the default id string', () => {
      const provider = new EchoProvider();
      expect(provider.id()).toBe('echo');
    });
  });

  describe('toString', () => {
    it('should return the correct string representation', () => {
      const provider = new EchoProvider();
      expect(provider.toString()).toBe('[Echo Provider]');
    });
  });

  describe('callApi', () => {
    it('should return input as output', async () => {
      const input = 'Test input';
      const provider = new EchoProvider();
      const result = await provider.callApi(input);

      expect(result.output).toBe(input);
      expect(result.raw).toBe(input);
    });

    it('should include tokenUsage data in response', async () => {
      const input = 'Test input';
      const provider = new EchoProvider();
      const result = await provider.callApi(input);

      expect(result.tokenUsage).toEqual({
        total: 0,
        prompt: 0,
        completion: 0,
        numRequests: 1,
      });
    });

    it('should set cost to 0', async () => {
      const input = 'Test input';
      const provider = new EchoProvider();
      const result = await provider.callApi(input);

      expect(result.cost).toBe(0);
    });

    it('should set cached to false', async () => {
      const input = 'Test input';
      const provider = new EchoProvider();
      const result = await provider.callApi(input);

      expect(result.cached).toBe(false);
    });

    it('should set isRefusal to false', async () => {
      const input = 'Test input';
      const provider = new EchoProvider();
      const result = await provider.callApi(input);

      expect(result.isRefusal).toBe(false);
    });

    it('prefers context metadata and falls back to legacy metadata', async () => {
      const provider = new EchoProvider();
      const context = { metadata: { source: 'context' } };
      const legacy = { metadata: { source: 'legacy' } };

      expect((await provider.callApi('input', context, legacy)).metadata).toEqual(context.metadata);
      expect((await provider.callApi('input', {}, legacy)).metadata).toEqual(legacy.metadata);
      expect((await provider.callApi('input')).metadata).toEqual({});
    });

    it('should respect the configured delay', async () => {
      const input = 'Test input';
      const provider = new EchoProvider({ delay: 100 });

      vi.useFakeTimers();
      const startTime = Date.now();
      const responsePromise = provider.callApi(input);

      await vi.runAllTimersAsync();
      await responsePromise;

      expect(Date.now() - startTime).toBe(100);
    });

    it('rejects an already cancelled call even without a delay', async () => {
      const reason = new Error('stop echo');
      await expect(
        new EchoProvider().callApi('input', undefined, {
          abortSignal: AbortSignal.abort(reason),
        }),
      ).rejects.toBe(reason);
    });

    it('releases the pending delay when the caller aborts', async () => {
      const controller = new AbortController();
      const reason = new Error('pause echo');
      const pending = new EchoProvider({ delay: 60000 }).callApi('input', undefined, {
        abortSignal: controller.signal,
      });
      controller.abort(reason);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('should handle empty input', async () => {
      const input = '';
      const provider = new EchoProvider();
      const result = await provider.callApi(input);

      expect(result.output).toBe('');
      expect(result.raw).toBe('');
    });
  });
});
