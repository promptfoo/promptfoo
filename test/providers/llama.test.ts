import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { LlamaProvider } from '../../src/providers/llama';
import { getRequestTimeoutMs } from '../../src/providers/shared';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    fetchWithCache: vi.fn(),
  };
});

afterEach(() => vi.restoreAllMocks());

describe('LlamaProvider', () => {
  const modelName = 'testModel';
  const config = {
    temperature: 0.7,
  };

  describe('constructor', () => {
    it('should initialize with modelName and config', () => {
      const provider = new LlamaProvider(modelName, { config });
      expect(provider.modelName).toBe(modelName);
      expect(provider.config).toEqual(config);
    });

    it('should initialize with id function if id is provided', () => {
      const id = 'testId';
      const provider = new LlamaProvider(modelName, { config, id });
      expect(provider.id()).toBe(id);
    });
  });

  describe('id', () => {
    it('should return the correct id string', () => {
      const provider = new LlamaProvider(modelName);
      expect(provider.id()).toBe(`llama:${modelName}`);
    });
  });

  describe('toString', () => {
    it('should return the correct string representation', () => {
      const provider = new LlamaProvider(modelName);
      expect(provider.toString()).toBe(`[Llama Provider ${modelName}]`);
    });
  });

  describe('callApi', () => {
    const prompt = 'test prompt';
    const response = { data: { content: 'test response' } };

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it.each(['before', 'during', 'late'])('propagates cancellation %s transport', async (stage) => {
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('stopped'));
        if (stage === 'during') {
          throw controller.signal.reason;
        }
        return createMockFetchResponse({ content: 'late result' });
      });
      if (stage === 'before') {
        controller.abort(new Error('stopped'));
      }
      await expect(
        new LlamaProvider(modelName).callApi(prompt, undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'stopped' });
      expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
    });

    it('retains an unrelated transport failure when cancellation happens concurrently', async () => {
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockImplementation(async () => {
        controller.abort(new Error('pause'));
        throw new SyntaxError('independent JSON parse failure');
      });
      const provider = new LlamaProvider('fixture');
      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).resolves.toMatchObject({
        error: expect.stringContaining('independent JSON parse failure'),
      });
    });

    it.each([
      [{ bustCache: true }, true],
      [{ debug: true }, true],
      [{ bustCache: false, debug: true }, false],
      [{}, false],
    ])('honors per-call cache policy %j', async (flags, expected) => {
      vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse({ content: 'ok' }));
      await new LlamaProvider(modelName).callApi(prompt, {
        vars: {},
        prompt: { raw: prompt, label: prompt },
        ...flags,
      });
      expect(vi.mocked(fetchWithCache).mock.calls[0][4]).toBe(expected);
    });

    it('should call fetchWithCache with correct parameters', async () => {
      vi.mocked(fetchWithCache).mockResolvedValue({
        ...response,
        cached: false,
        status: 200,
        statusText: 'OK',
      });

      const provider = new LlamaProvider(modelName, { config });
      await provider.callApi(prompt);
      expect(fetchWithCache).toHaveBeenCalledWith(
        `${process.env.LLAMA_BASE_URL || 'http://localhost:8080'}/completion`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompt,
            n_predict: 512,
            temperature: config.temperature,
            top_k: undefined,
            top_p: undefined,
            n_keep: undefined,
            stop: undefined,
            repeat_penalty: undefined,
            repeat_last_n: undefined,
            penalize_nl: undefined,
            presence_penalty: undefined,
            frequency_penalty: undefined,
            mirostat: undefined,
            mirostat_tau: undefined,
            mirostat_eta: undefined,
            seed: undefined,
            ignore_eos: undefined,
            logit_bias: undefined,
          }),
        },
        getRequestTimeoutMs(),
        'json',
        false,
      );
    });
    it.each([0, -1, 128])(
      'preserves an explicit n_predict=%s in the native request',
      async (nPredict) => {
        vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse({ content: '' }));
        const provider = new LlamaProvider(modelName, { config: { n_predict: nPredict } });
        const result = await provider.callApi('Hello');
        const request = vi.mocked(fetchWithCache).mock.calls[0][1];
        expect(JSON.parse(request?.body as string).n_predict).toBe(nPredict);
        expect(result).toMatchObject({ output: '', cached: false });
      },
    );

    it('forwards native Mirostat modes and token-bias pairs', async () => {
      vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse({ content: 'ok' }));
      const provider = new LlamaProvider(modelName, {
        config: {
          mirostat: 2,
          logit_bias: [
            [15043, false],
            ['hello', -0.5],
          ],
        },
      });

      await provider.callApi(prompt);

      const request = vi.mocked(fetchWithCache).mock.calls[0][1];
      expect(JSON.parse(request?.body as string)).toMatchObject({
        mirostat: 2,
        logit_bias: [
          [15043, false],
          ['hello', -0.5],
        ],
      });
    });

    it('should return the correct response on success', async () => {
      vi.mocked(fetchWithCache).mockResolvedValue(
        createMockFetchResponse({ content: 'test response' }),
      );

      const provider = new LlamaProvider(modelName, { config });
      const result = await provider.callApi(prompt);
      expect(result).toEqual({
        output: response.data.content,
        cached: false,
        latencyMs: undefined,
      });
    });

    it('should return an error if fetchWithCache throws an error', async () => {
      const error = new Error('API call error');
      vi.mocked(fetchWithCache).mockRejectedValue(error);

      const provider = new LlamaProvider(modelName, { config });
      const result = await provider.callApi(prompt);

      expect(result).toEqual({ error: `API call error: ${String(error)}` });
    });

    it('should return an error if response data is malformed', async () => {
      const malformedResponse = createMockFetchResponse(null);
      vi.mocked(fetchWithCache).mockResolvedValue(malformedResponse);

      const provider = new LlamaProvider(modelName, { config });
      const result = await provider.callApi(prompt);
      expect(result).toEqual({
        error: `API response error: TypeError: Cannot read properties of null (reading 'content'): null`,
      });
    });
  });
});
