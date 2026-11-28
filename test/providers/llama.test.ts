import { beforeEach, describe, expect, it, vi } from 'vitest';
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

    it.each([
      ['eos', 'stop'],
      ['word', 'stop'],
      ['limit', 'length'],
    ])('reports native stop type %s as %s', async (stopType, finishReason) => {
      vi.mocked(fetchWithCache).mockResolvedValue(
        createMockFetchResponse({
          content: 'answer',
          stop_type: stopType,
          tokens_evaluated: 12,
          tokens_predicted: 4,
        }),
      );
      const result = await new LlamaProvider(modelName).callApi(prompt);
      expect(result).toMatchObject({
        finishReason,
        tokenUsage: { prompt: 12, completion: 4, total: 16 },
      });
    });

    it('retains reported usage while marking cache replays', async () => {
      vi.mocked(fetchWithCache).mockResolvedValue({
        ...createMockFetchResponse({
          content: 'answer',
          tokens_evaluated: 12,
          tokens_predicted: 0,
        }),
        cached: true,
      });
      const result = await new LlamaProvider(modelName).callApi(prompt);
      expect(result.tokenUsage).toMatchObject({
        prompt: 12,
        completion: 0,
        total: 12,
        cached: 12,
        numRequests: 0,
      });
    });

    it('does not invent usage or a final reason for absent metadata', async () => {
      vi.mocked(fetchWithCache).mockResolvedValue(
        createMockFetchResponse({ content: 'answer', stop_type: 'none' }),
      );
      const result = await new LlamaProvider(modelName).callApi(prompt);
      expect(result.finishReason).toBeUndefined();
      expect(result.tokenUsage).toBeUndefined();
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
