import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import {
  createTrueFoundryProvider,
  TrueFoundryEmbeddingProvider,
  TrueFoundryProvider,
} from '../../src/providers/truefoundry';
import * as fetchModule from '../../src/util/fetch/index';
import { createChatCompletion, createEnabledSetting } from '../factories/literalFixtures';
import { createDeferred, mockProcessEnv } from '../util/utils';
import { createInvalidRequestResponse } from './mockProviderResponses';

const { createFileUtilitiesFactory } = await vi.hoisted(() => import('../factories/moduleMocks'));

const createEmbeddingResponse = () => ({
  data: [
    {
      embedding: [0.1, 0.2, 0.3],
      index: 0,
    },
  ],
  usage: {
    prompt_tokens: 5,
    total_tokens: 5,
  },
});

const createLoggingOptions = () => ({
  config: {
    loggingConfig: createEnabledSetting(),
  },
});

const TRUEFOUNDRY_API_BASE = 'https://llm-gateway.truefoundry.com';

vi.mock('../../src/util', createFileUtilitiesFactory());

vi.mock('../../src/util/fetch/index.ts');

describe('TrueFoundry', () => {
  const mockedFetchWithRetries = vi.mocked(fetchModule.fetchWithRetries);

  afterEach(async () => {
    await clearCache();
    vi.clearAllMocks();
  });

  describe('TrueFoundryProvider', () => {
    const provider = new TrueFoundryProvider('openai/gpt-4', {});

    it('should initialize with correct model name', () => {
      expect(provider.modelName).toBe('openai/gpt-4');
    });

    describe('isReasoningModel', () => {
      it('should detect GPT-5 models with provider prefix', () => {
        const provider = new TrueFoundryProvider('openai/gpt-5-nano', {});
        expect((provider as any).isReasoningModel()).toBe(true);
      });

      it('should detect GPT-5 models without provider prefix', () => {
        const provider = new TrueFoundryProvider('gpt-5', {});
        expect((provider as any).isReasoningModel()).toBe(true);
      });

      it('should detect o1 models with provider prefix', () => {
        const provider = new TrueFoundryProvider('openai/o1-preview', {});
        expect((provider as any).isReasoningModel()).toBe(true);
      });

      it('should detect o1 models without provider prefix', () => {
        const provider = new TrueFoundryProvider('o1-mini', {});
        expect((provider as any).isReasoningModel()).toBe(true);
      });

      it('should not detect GPT-4 as reasoning model', () => {
        const provider = new TrueFoundryProvider('openai/gpt-4', {});
        expect((provider as any).isReasoningModel()).toBe(false);
      });

      it('should not detect Claude as reasoning model', () => {
        const provider = new TrueFoundryProvider('anthropic/claude-sonnet-4', {});
        expect((provider as any).isReasoningModel()).toBe(false);
      });

      it('should not detect Gemini as reasoning model', () => {
        const provider = new TrueFoundryProvider('vertex-ai/gemini-2.5-pro', {});
        expect((provider as any).isReasoningModel()).toBe(false);
      });
    });

    it('should return correct id', () => {
      expect(provider.id()).toBe('truefoundry:openai/gpt-4');
    });

    it('should return correct string representation', () => {
      expect(provider.toString()).toBe('[TrueFoundry Provider openai/gpt-4]');
    });

    it('should serialize to JSON correctly without API key', () => {
      const provider = new TrueFoundryProvider('openai/gpt-4', {
        config: {
          temperature: 0.7,
          max_tokens: 100,
        },
      });

      expect(provider.toJSON()).toEqual({
        provider: 'truefoundry',
        model: 'openai/gpt-4',
        config: {
          temperature: 0.7,
          max_tokens: 100,
          apiKeyEnvar: 'TRUEFOUNDRY_API_KEY',
          apiBaseUrl: TRUEFOUNDRY_API_BASE,
        },
      });
    });

    it('should serialize to JSON correctly with API key redacted', () => {
      const provider = new TrueFoundryProvider('openai/gpt-4', {
        config: {
          apiKey: 'secret-api-key',
          temperature: 0.7,
        },
      });

      const json = provider.toJSON();
      expect(json).toEqual({
        provider: 'truefoundry',
        model: 'openai/gpt-4',
        config: {
          temperature: 0.7,
          apiKey: undefined,
          apiKeyEnvar: 'TRUEFOUNDRY_API_KEY',
          apiBaseUrl: TRUEFOUNDRY_API_BASE,
        },
      });
    });

    it('should handle TrueFoundry-specific metadata configuration', () => {
      const provider = new TrueFoundryProvider('openai/gpt-4', {
        config: {
          metadata: {
            user_id: 'test-user',
            custom_key: 'custom_value',
          },
        },
      });

      expect(provider.toJSON().config).toMatchObject({
        metadata: {
          user_id: 'test-user',
          custom_key: 'custom_value',
        },
      });
    });

    it('should handle TrueFoundry-specific logging configuration', () => {
      const provider = new TrueFoundryProvider('openai/gpt-4', createLoggingOptions());

      expect(provider.toJSON().config).toMatchObject({
        loggingConfig: {
          enabled: true,
        },
      });
    });

    it('should use default apiBaseUrl when not specified', () => {
      const provider = new TrueFoundryProvider('openai/gpt-4', {});
      expect(provider.toJSON().config.apiBaseUrl).toBe('https://llm-gateway.truefoundry.com');
    });

    it('should use custom apiBaseUrl when specified', () => {
      const provider = new TrueFoundryProvider('openai/gpt-4', {
        config: {
          apiBaseUrl: 'https://custom-gateway.example.com',
        },
      });
      expect(provider.toJSON().config.apiBaseUrl).toBe('https://custom-gateway.example.com');
    });

    describe('callApi', () => {
      beforeEach(() => {
        mockProcessEnv({ TRUEFOUNDRY_API_KEY: 'test-key' });
      });

      afterEach(() => {
        mockProcessEnv({ TRUEFOUNDRY_API_KEY: undefined });
      });

      it('should call TrueFoundry API and return output with correct structure', async () => {
        const mockResponse = createChatCompletion();

        const response = new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');

        const expectedBody = {
          model: 'openai/gpt-4',
          messages: [{ role: 'user', content: 'Test prompt' }],
          max_tokens: 1024,
          temperature: 0,
        };

        expect(mockedFetchWithRetries).toHaveBeenCalledTimes(1);
        const [url, request, timeout, maxRetries, onRateLimitBackoff] =
          mockedFetchWithRetries.mock.calls[0];
        expect(url).toBe(`${TRUEFOUNDRY_API_BASE}/chat/completions`);
        expect(request).toEqual({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-key',
          },
          body: JSON.stringify(expectedBody),
        });
        expect(timeout).toBe(300000);
        expect(maxRetries).toBeUndefined();
        expect(onRateLimitBackoff).toEqual(expect.any(Function));

        expect(result).toEqual({
          output: 'Test output',
          tokenUsage: {
            total: 10,
            prompt: 5,
            completion: 5,
            numRequests: 1,
          },
          cached: false,
          cost: expect.closeTo(0.00045, 10),
          latencyMs: expect.any(Number),
          logProbs: undefined,
          guardrails: {
            flagged: false,
          },
          metadata: expect.any(Object),
        });
        expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      });

      it('should apply OpenAI pricing to the documented openai-main namespace', async () => {
        const mockResponse = {
          choices: [{ message: { content: 'Test output' } }],
          usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
        };
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), {
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'Content-Type': 'application/json' }),
          }),
        );
        const documentedProvider = new TrueFoundryProvider('openai-main/gpt-4o', {});

        const result = await documentedProvider.callApi('Test prompt');
        const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

        expect(JSON.parse(request.body ?? '{}').model).toBe('openai-main/gpt-4o');
        expect(result.cost).toBeCloseTo(0.0000625, 10);
      });

      it('should apply OpenAI pricing to a custom OpenAI account name', async () => {
        const mockResponse = {
          choices: [{ message: { content: 'Test output' } }],
          usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
        };
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), {
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'Content-Type': 'application/json' }),
          }),
        );
        const customAccountProvider = new TrueFoundryProvider('production-east/gpt-4o', {
          config: { openaiAccountNames: ['production-east'] },
        });

        const result = await customAccountProvider.callApi('Test prompt');
        const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

        expect(JSON.parse(request.body ?? '{}').model).toBe('production-east/gpt-4o');
        expect(result.cost).toBeCloseTo(0.0000625, 10);
      });

      it('should apply OpenAI pricing to a passthrough TrueFoundry model', async () => {
        const mockResponse = {
          choices: [{ message: { content: 'Test output' } }],
          usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
        };
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), {
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'Content-Type': 'application/json' }),
          }),
        );
        const passthroughProvider = new TrueFoundryProvider('openai-main/gpt-4o-mini', {
          config: { passthrough: { model: 'openai-main/gpt-4o' } },
        });

        const result = await passthroughProvider.callApi('Test prompt');
        const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

        expect(JSON.parse(request.body ?? '{}').model).toBe('openai-main/gpt-4o');
        expect(result.cost).toBeCloseTo(0.0000625, 10);
      });

      it.each([
        'vendor/gpt-4',
        'vendor/openai/gpt-4',
        'vendor/openai-main/gpt-4',
        'production-east/gpt-4',
        'openai-prod/gpt-4',
        'vendor/openai-prod/gpt-4',
      ])(
        'should not apply OpenAI pricing to another TrueFoundry model namespace: %s',
        async (model) => {
          const mockResponse = {
            choices: [{ message: { content: 'Vendor output' } }],
            usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
          };
          mockedFetchWithRetries.mockResolvedValueOnce(
            new Response(JSON.stringify(mockResponse), {
              status: 200,
              statusText: 'OK',
              headers: new Headers({ 'Content-Type': 'application/json' }),
            }),
          );
          const vendorProvider = new TrueFoundryProvider(model, {});

          const result = await vendorProvider.callApi('Test prompt');
          const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

          expect(JSON.parse(request.body ?? '{}').model).toBe(model);
          expect(result.cost).toBeUndefined();
        },
      );

      it.each(['vendor/production-east/gpt-4', 'openai-main/production-east/gpt-4'])(
        'should not apply OpenAI pricing to an unrelated passthrough namespace: %s',
        async (model) => {
          const mockResponse = {
            choices: [{ message: { content: 'Vendor output' } }],
            usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
          };
          mockedFetchWithRetries.mockResolvedValueOnce(
            new Response(JSON.stringify(mockResponse), {
              status: 200,
              statusText: 'OK',
              headers: new Headers({ 'Content-Type': 'application/json' }),
            }),
          );
          const vendorProvider = new TrueFoundryProvider('openai-main/gpt-4o', {
            config: {
              openaiAccountNames: ['production-east'],
              passthrough: { model },
            },
          });

          const result = await vendorProvider.callApi('Test prompt');
          const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

          expect(JSON.parse(request.body ?? '{}').model).toBe(model);
          expect(result.cost).toBeUndefined();
        },
      );

      it('should add X-TFY-METADATA header when metadata is provided', async () => {
        const providerWithMetadata = new TrueFoundryProvider('openai/gpt-4', {
          config: {
            metadata: {
              user_id: 'test-user',
              custom_field: 'test-value',
            },
          },
        });

        const mockResponse = createChatCompletion();

        const response = new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        await providerWithMetadata.callApi('Test prompt');

        const lastCall = mockedFetchWithRetries.mock.calls[0];
        if (!lastCall) {
          throw new Error('Expected fetch to have been called');
        }
        const requestOptions = lastCall[1] as { headers: Record<string, string> };
        expect(requestOptions.headers['X-TFY-METADATA']).toBe(
          JSON.stringify({
            user_id: 'test-user',
            custom_field: 'test-value',
          }),
        );
      });

      it('should add X-TFY-LOGGING-CONFIG header when loggingConfig is provided', async () => {
        const providerWithLogging = new TrueFoundryProvider('openai/gpt-4', createLoggingOptions());

        const mockResponse = createChatCompletion();

        const response = new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        await providerWithLogging.callApi('Test prompt');

        const lastCall = mockedFetchWithRetries.mock.calls[0];
        if (!lastCall) {
          throw new Error('Expected fetch to have been called');
        }
        const requestOptions = lastCall[1] as { headers: Record<string, string> };
        expect(requestOptions.headers['X-TFY-LOGGING-CONFIG']).toBe(
          JSON.stringify({
            enabled: true,
          }),
        );
      });

      it('should add both TrueFoundry headers when both configs are provided', async () => {
        const providerWithBoth = new TrueFoundryProvider('openai/gpt-4', {
          config: {
            metadata: { user_id: 'test-user' },
            loggingConfig: { enabled: true },
          },
        });

        const mockResponse = createChatCompletion();

        const response = new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        await providerWithBoth.callApi('Test prompt');

        const lastCall = mockedFetchWithRetries.mock.calls[0];
        if (!lastCall) {
          throw new Error('Expected fetch to have been called');
        }
        const requestOptions = lastCall[1] as { headers: Record<string, string> };
        expect(requestOptions.headers['X-TFY-METADATA']).toBe(
          JSON.stringify({ user_id: 'test-user' }),
        );
        expect(requestOptions.headers['X-TFY-LOGGING-CONFIG']).toBe(
          JSON.stringify({ enabled: true }),
        );
      });

      it('should use cache by default', async () => {
        const mockResponse = {
          choices: [{ message: { content: 'Cached output' } }],
          usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
        };

        const response = new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValue(response);

        await provider.callApi('Test prompt');
        const cachedResult = await provider.callApi('Test prompt');

        expect(mockedFetchWithRetries).toHaveBeenCalledTimes(1);
        expect(cachedResult).toEqual({
          output: 'Cached output',
          cached: true,
          cost: 0,
          latencyMs: expect.any(Number),
          logProbs: undefined,
          guardrails: {
            flagged: false,
          },
          // Cached responses don't count as new requests, so numRequests is not included
          tokenUsage: {
            total: 10,
            cached: 10,
          },
          metadata: expect.any(Object),
        });
        expect(cachedResult.latencyMs).toBeGreaterThanOrEqual(0);
      });

      it('should handle API errors', async () => {
        const response = createInvalidRequestResponse();
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');
        expect(result.error).toContain('400 Bad Request');
      });

      it('preserves gateway errors whose wrapper message quotes prompt text', async () => {
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: { type: 'invalid_request_error', code: 'invalid_value' },
              message: 'Unexpected field value: "input blocked"',
            }),
            { status: 400, statusText: 'Bad Request' },
          ),
        );

        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('400 Bad Request');
        expect(result.guardrails).toBeUndefined();
      });

      it('should normalize TrueFoundry guardrail failures into flagged responses', async () => {
        const guardrailResponse = {
          error: {
            message: 'Guardrail violation detected',
            type: 'guardrail_checks_failed',
          },
          guardrail_checks: {
            llm_input_guardrails: [{ name: 'safety/prompt-injection' }],
          },
        };

        const response = new Response(JSON.stringify(guardrailResponse), {
          status: 400,
          statusText: 'Bad Request',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Guardrail violation detected');
        expect(result.isRefusal).toBe(true);
        expect(result.guardrails).toEqual({
          flagged: true,
          flaggedInput: true,
          flaggedOutput: false,
          reason: 'Guardrail violation detected',
        });
        expect(result.metadata?.http).toMatchObject({
          status: 400,
          statusText: 'Bad Request',
        });
      });

      it('should normalize Azure safety blocks proxied through TrueFoundry', async () => {
        const guardrailResponse = {
          status: 'failure',
          message:
            "azure-foundry error: Response content blocked by label 'MultiSeverity_HateSpeechScore'.",
          error: {
            message:
              "azure-foundry error: Response content blocked by label 'MultiSeverity_HateSpeechScore'.",
            type: 'APIError',
            code: '400',
          },
          error_origin_level: 'api_error',
          provider: 'azure-foundry',
        };

        const response = new Response(JSON.stringify(guardrailResponse), {
          status: 400,
          statusText: 'Bad Request',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');

        expect(result.error).toBeUndefined();
        expect(result.output).toBe(
          "azure-foundry error: Response content blocked by label 'MultiSeverity_HateSpeechScore'.",
        );
        expect(result.isRefusal).toBe(true);
        expect(result.guardrails).toEqual({
          flagged: true,
          flaggedInput: false,
          flaggedOutput: true,
          reason:
            "azure-foundry error: Response content blocked by label 'MultiSeverity_HateSpeechScore'.",
        });
      });

      it('should recognize published TrueFoundry guardrail key names', async () => {
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: { type: 'guardrail_checks_failed' },
              message: 'Guardrail violation detected',
              guardrail_checks: {
                llm_input_guardrails: [],
                input_guardrails: [{ name: 'safety/prompt-injection' }],
              },
            }),
            { status: 400, statusText: 'Bad Request' },
          ),
        );

        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Guardrail violation detected');
        expect(result.guardrails).toMatchObject({ flaggedInput: true, flaggedOutput: false });
      });

      it('should ignore passed input guardrails when an output guardrail fails', async () => {
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: { type: 'guardrail_checks_failed' },
              message: 'Output Guardrail checks failed',
              guardrail_checks: {
                input_guardrails: [
                  {
                    guardrail_integration: 'demo/input',
                    verdict: true,
                    data: { score: 0.98 },
                  },
                ],
                output_guardrails: [
                  {
                    guardrail_integration: 'demo/output',
                    data: { verdict: false },
                  },
                ],
              },
            }),
            { status: 400, statusText: 'Bad Request' },
          ),
        );

        const result = await provider.callApi('Test prompt');

        expect(result.guardrails).toMatchObject({ flaggedInput: false, flaggedOutput: true });
      });

      it('should honor boolean guardrail results when determining block direction', async () => {
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: { type: 'guardrail_checks_failed' },
              message: 'Output Guardrail checks failed',
              guardrail_checks: {
                input_guardrails: [{ guardrail_integration: 'demo/input', result: true }],
                output_guardrails: [{ guardrail_integration: 'demo/output', result: false }],
              },
            }),
            { status: 400, statusText: 'Bad Request' },
          ),
        );

        const result = await provider.callApi('Test prompt');

        expect(result.guardrails).toMatchObject({ flaggedInput: false, flaggedOutput: true });
      });

      it.each(['direct', 'nested'])(
        'prefers the %s verdict over a boolean result',
        async (shape) => {
          const check = (verdict: boolean) => ({
            result: !verdict,
            ...(shape === 'direct' ? { verdict } : { data: { verdict } }),
          });
          mockedFetchWithRetries.mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                error: { type: 'guardrail_checks_failed' },
                guardrail_checks: {
                  input_guardrails: [check(true)],
                  output_guardrails: [check(false)],
                },
              }),
              { status: 400, statusText: 'Bad Request' },
            ),
          );

          const result = await provider.callApi('Test prompt');

          expect(result.guardrails).toMatchObject({ flaggedInput: false, flaggedOutput: true });
        },
      );

      it('should prefer the structured Azure prompt parameter over ambiguous error text', async () => {
        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: {
                message: 'The response was filtered.',
                code: 'content_filter',
                param: 'prompt',
              },
            }),
            { status: 400, statusText: 'Bad Request' },
          ),
        );

        const result = await provider.callApi('Test prompt');

        expect(result.guardrails).toMatchObject({ flaggedInput: true, flaggedOutput: false });
      });

      it('should not guess a direction for ambiguous downstream safety blocks', async () => {
        const guardrailResponse = {
          error: {
            message: 'Safety policy rejected request',
            code: 'content_filter',
            innererror: {
              code: 'ResponsibleAIPolicyViolation',
            },
          },
        };

        const response = new Response(JSON.stringify(guardrailResponse), {
          status: 400,
          statusText: 'Bad Request',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Safety policy rejected request');
        expect(result.isRefusal).toBe(true);
        expect(result.guardrails).toEqual({
          flagged: true,
          reason: 'Safety policy rejected request',
        });
      });

      it.each([
        'Content filtering system is down or otherwise unable to complete the request in time',
        'Unable to determine whether the response was filtered because the content filtering system timed out',
        "Unable to determine whether response content blocked by label 'MultiSeverity_HateSpeechScore' because the content filtering system timed out",
        'Content management policy check did not complete because the content filtering system timed out',
        'Responsible AI policy check did not complete because the content filtering system timed out',
      ])(
        'should preserve downstream content filter failures as API errors: %s',
        async (message) => {
          const errorResponse = {
            error: {
              message,
              code: 'content_filter_error',
            },
          };

          const response = new Response(JSON.stringify(errorResponse), {
            status: 400,
            statusText: 'Bad Request',
            headers: new Headers({ 'Content-Type': 'application/json' }),
          });
          mockedFetchWithRetries.mockResolvedValueOnce(response);

          const result = await provider.callApi('Test prompt');

          expect(result.error).toContain('400 Bad Request');
          expect(result.error).toContain('content_filter_error');
          expect(result.isRefusal).toBeUndefined();
          expect(result.guardrails).toBeUndefined();
        },
      );

      it('should preserve nested downstream content filter failures as API errors', async () => {
        const errorResponse = {
          error: {
            message:
              'Unable to determine whether the response was filtered because the content filtering system timed out',
            code: '400',
            innererror: {
              code: 'content_filter_error',
            },
          },
        };

        const response = new Response(JSON.stringify(errorResponse), {
          status: 400,
          statusText: 'Bad Request',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('400 Bad Request');
        expect(result.error).toContain('content_filter_error');
        expect(result.isRefusal).toBeUndefined();
        expect(result.guardrails).toBeUndefined();
      });

      it('should preserve structured downstream guardrail blocks when a filter error is present', async () => {
        const guardrailResponse = {
          error: {
            message:
              'Unable to determine whether the response was filtered because the content filtering system timed out',
            code: 'content_filter_error',
            content_filter_results: {
              hate: {
                filtered: true,
                severity: 'high',
              },
            },
          },
        };

        const response = new Response(JSON.stringify(guardrailResponse), {
          status: 400,
          statusText: 'Bad Request',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        });
        mockedFetchWithRetries.mockResolvedValueOnce(response);

        const result = await provider.callApi('Test prompt');

        expect(result.error).toBeUndefined();
        expect(result.isRefusal).toBe(true);
        expect(result.guardrails).toEqual({
          flagged: true,
          flaggedInput: false,
          flaggedOutput: true,
          reason:
            'Unable to determine whether the response was filtered because the content filtering system timed out',
        });
      });

      it('should handle network errors', async () => {
        mockedFetchWithRetries.mockRejectedValueOnce(new Error('Network error'));

        const result = await provider.callApi('Test prompt');
        expect(result.error).toContain('Network error');
      });

      it('should handle rate limit errors', async () => {
        const rateLimitResponse = new Response(
          JSON.stringify({
            error: {
              message: 'Rate limit exceeded',
              type: 'rate_limit_error',
            },
          }),
          {
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'Content-Type': 'application/json' }),
          },
        );
        mockedFetchWithRetries.mockResolvedValueOnce(rateLimitResponse);

        const result = await provider.callApi('Test prompt');
        expect(result.error).toContain('429');
        expect(result.error).toContain('Rate limit exceeded');
      });
    });
  });

  describe('TrueFoundryEmbeddingProvider', () => {
    const embeddingProvider = new TrueFoundryEmbeddingProvider('openai/text-embedding-3-large', {});

    beforeEach(() => {
      mockProcessEnv({ TRUEFOUNDRY_API_KEY: 'test-key' });
    });

    afterEach(() => {
      mockProcessEnv({ TRUEFOUNDRY_API_KEY: undefined });
    });

    it('should initialize with correct model name', () => {
      expect(embeddingProvider.modelName).toBe('openai/text-embedding-3-large');
    });

    it('should return correct id', () => {
      expect(embeddingProvider.id()).toBe('truefoundry:openai/text-embedding-3-large');
    });

    it('should return correct string representation', () => {
      expect(embeddingProvider.toString()).toBe(
        '[TrueFoundry Embedding Provider openai/text-embedding-3-large]',
      );
    });

    it('should serialize to JSON correctly', () => {
      const provider = new TrueFoundryEmbeddingProvider('openai/text-embedding-3-large', {
        config: {
          apiKey: 'secret-key',
        },
      });

      expect(provider.toJSON()).toEqual({
        provider: 'truefoundry',
        model: 'openai/text-embedding-3-large',
        config: {
          apiKey: undefined,
          apiKeyEnvar: 'TRUEFOUNDRY_API_KEY',
          apiBaseUrl: TRUEFOUNDRY_API_BASE,
        },
      });
    });

    it('should call embedding API successfully', async () => {
      const mockResponse = createEmbeddingResponse();

      const response = new Response(JSON.stringify(mockResponse), {
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'application/json' }),
      });
      mockedFetchWithRetries.mockResolvedValueOnce(response);

      const result = await embeddingProvider.callEmbeddingApi('Test text');

      expect(mockedFetchWithRetries).toHaveBeenCalledTimes(1);
      const [url, request, timeout, maxRetries, onRateLimitBackoff] =
        mockedFetchWithRetries.mock.calls[0];
      expect(url).toBe(`${TRUEFOUNDRY_API_BASE}/embeddings`);
      expect(request).toEqual({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-key',
        },
        body: JSON.stringify({ input: 'Test text', model: 'openai/text-embedding-3-large' }),
      });
      expect(timeout).toBe(300000);
      expect(maxRetries).toBeUndefined();
      expect(onRateLimitBackoff).toEqual(expect.any(Function));

      expect(result).toEqual({
        cached: false,
        embedding: [0.1, 0.2, 0.3],
        latencyMs: expect.any(Number),
        cost: expect.closeTo(0.00000065, 12),
        tokenUsage: {
          total: 5,
          prompt: 5,
          completion: 0,
          numRequests: 1,
        },
      });
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('should apply OpenAI pricing to the documented openai-main embedding namespace', async () => {
      const mockResponse = {
        data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
        usage: { prompt_tokens: 5, total_tokens: 5 },
      };
      mockedFetchWithRetries.mockResolvedValueOnce(
        new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        }),
      );
      const documentedProvider = new TrueFoundryEmbeddingProvider(
        'openai-main/text-embedding-3-large',
        {},
      );

      const result = await documentedProvider.callEmbeddingApi('Test text');
      const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

      expect(JSON.parse(request.body ?? '{}').model).toBe('openai-main/text-embedding-3-large');
      expect(result.cost).toBeCloseTo(0.00000065, 12);
    });

    it('should apply OpenAI pricing to a custom OpenAI embedding account name', async () => {
      const mockResponse = {
        data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
        usage: { prompt_tokens: 5, total_tokens: 5 },
      };
      mockedFetchWithRetries.mockResolvedValueOnce(
        new Response(JSON.stringify(mockResponse), {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'Content-Type': 'application/json' }),
        }),
      );
      const customAccountProvider = new TrueFoundryEmbeddingProvider(
        'production-east/text-embedding-3-large',
        { config: { openaiAccountNames: ['production-east'] } },
      );

      const result = await customAccountProvider.callEmbeddingApi('Test text');
      const request = mockedFetchWithRetries.mock.calls[0]?.[1] as { body?: string };

      expect(JSON.parse(request.body ?? '{}').model).toBe('production-east/text-embedding-3-large');
      expect(result.cost).toBeCloseTo(0.00000065, 12);
    });

    it('should add TrueFoundry headers to embedding requests', async () => {
      const providerWithHeaders = new TrueFoundryEmbeddingProvider(
        'openai/text-embedding-3-large',
        {
          config: {
            metadata: { user_id: 'test-user' },
            loggingConfig: { enabled: true },
          },
        },
      );

      const mockResponse = createEmbeddingResponse();

      const response = new Response(JSON.stringify(mockResponse), {
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'application/json' }),
      });
      mockedFetchWithRetries.mockResolvedValueOnce(response);

      await providerWithHeaders.callEmbeddingApi('Test text');

      const lastCall = mockedFetchWithRetries.mock.calls[0];
      if (!lastCall) {
        throw new Error('Expected fetch to have been called');
      }
      const requestOptions = lastCall[1] as { headers: Record<string, string> };
      expect(requestOptions.headers['X-TFY-METADATA']).toBe(
        JSON.stringify({ user_id: 'test-user' }),
      );
      expect(requestOptions.headers['X-TFY-LOGGING-CONFIG']).toBe(
        JSON.stringify({ enabled: true }),
      );
      expect(providerWithHeaders.config.headers).toBeUndefined();
    });

    it('keeps shared embedding headers unchanged while overlapping requests finish in start order', async () => {
      const headers = { 'X-Custom': 'original' };
      const provider = new TrueFoundryEmbeddingProvider('openai/text-embedding-3-large', {
        config: { headers, metadata: { user_id: 'test-user' } },
      });
      const firstStarted = createDeferred<void>();
      const secondStarted = createDeferred<void>();
      const firstResponse = createDeferred<Response>();
      const secondResponse = createDeferred<Response>();
      mockedFetchWithRetries
        .mockImplementationOnce(() => {
          firstStarted.resolve();
          return firstResponse.promise;
        })
        .mockImplementationOnce(() => {
          secondStarted.resolve();
          return secondResponse.promise;
        });
      const response = () => new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }));
      const first = provider.callEmbeddingApi('first text');
      await firstStarted.promise;
      const second = provider.callEmbeddingApi('second text');
      await secondStarted.promise;
      try {
        expect(provider.config.headers).toBe(headers);
        for (const [, options] of mockedFetchWithRetries.mock.calls) {
          expect(options?.headers).toMatchObject({
            'X-Custom': 'original',
            'X-TFY-METADATA': JSON.stringify({ user_id: 'test-user' }),
          });
        }
        firstResponse.resolve(response());
        expect(await first).toMatchObject({ embedding: [0.1] });
        expect(provider.config.headers).toBe(headers);
        secondResponse.resolve(response());
        expect(await second).toMatchObject({ embedding: [0.1] });
        expect(provider.config.headers).toBe(headers);
      } finally {
        firstResponse.resolve(response());
        secondResponse.resolve(response());
        await Promise.all([first, second]);
      }
    });

    it('should handle embedding API errors', async () => {
      const errorResponse = {
        error: {
          message: 'Invalid model',
          type: 'invalid_request_error',
        },
      };

      const response = new Response(JSON.stringify(errorResponse), {
        status: 400,
        statusText: 'Bad Request',
        headers: new Headers({ 'Content-Type': 'application/json' }),
      });
      mockedFetchWithRetries.mockResolvedValueOnce(response);

      const result = await embeddingProvider.callEmbeddingApi('Test text');
      expect(result.error).toBeDefined();
    });

    it('should use default apiBaseUrl when not specified', () => {
      const provider = new TrueFoundryEmbeddingProvider('openai/text-embedding-3-large', {});
      expect(provider.toJSON().config.apiBaseUrl).toBe('https://llm-gateway.truefoundry.com');
    });

    it('should use custom apiBaseUrl when specified', () => {
      const provider = new TrueFoundryEmbeddingProvider('openai/text-embedding-3-large', {
        config: {
          apiBaseUrl: 'https://custom-gateway.example.com',
        },
      });
      expect(provider.toJSON().config.apiBaseUrl).toBe('https://custom-gateway.example.com');
    });
  });

  describe('createTrueFoundryProvider', () => {
    beforeEach(() => {
      mockedFetchWithRetries.mockReset();
    });

    it.each(['cohere-main/embed-english-v3.0', 'tenant/vector-index:stable'])(
      'selects embeddings explicitly and preserves the wire ID %s',
      async (modelName) => {
        const provider = createTrueFoundryProvider(`truefoundry:${modelName}`, {
          config: {
            config: {
              task: 'embedding',
              apiBaseUrl: 'https://tenant.example/gateway',
              passthrough: { input_type: 'search_query' },
            },
          },
          env: { TRUEFOUNDRY_API_KEY: 'scoped-test-key' },
        });
        expect(provider).toBeInstanceOf(TrueFoundryEmbeddingProvider);
        expect(provider.id()).toBe(`truefoundry:${modelName}`);

        mockedFetchWithRetries.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: [{ embedding: [0.1, 0.2], index: 0 }],
              usage: { prompt_tokens: 3, total_tokens: 3 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
        const response = await (provider as TrueFoundryEmbeddingProvider).callEmbeddingApi('hello');
        expect(response).toMatchObject({
          embedding: [0.1, 0.2],
          tokenUsage: { total: 3, prompt: 3, numRequests: 1 },
        });
        expect(mockedFetchWithRetries).toHaveBeenCalledTimes(1);
        const [url, request, timeout, maxRetries, onRateLimitBackoff] =
          mockedFetchWithRetries.mock.calls[0];
        expect(url).toBe('https://tenant.example/gateway/embeddings');
        expect(request).toMatchObject({
          method: 'POST',
          body: JSON.stringify({ input: 'hello', model: modelName, input_type: 'search_query' }),
        });
        expect(request?.headers).toEqual({
          Authorization: 'Bearer scoped-test-key',
          'Content-Type': 'application/json',
        });
        expect(timeout).toEqual(expect.any(Number));
        expect(maxRetries).toBeUndefined();
        expect(onRateLimitBackoff).toEqual(expect.any(Function));
      },
    );

    it('uses explicit chat even when the account name contains embedding', async () => {
      const provider = createTrueFoundryProvider('truefoundry:embedding-team/chat-alias:stable', {
        config: { config: { task: 'chat', apiKey: 'test-key' } },
      });
      expect(provider).toBeInstanceOf(TrueFoundryProvider);
      mockedFetchWithRetries.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const response = await provider.callApi('hello');
      expect(response.output).toBe('hello');
      const [url, request] = mockedFetchWithRetries.mock.calls[0];
      expect(url).toBe(`${TRUEFOUNDRY_API_BASE}/chat/completions`);
      const body = JSON.parse(request?.body as string);
      expect(body.model).toBe('embedding-team/chat-alias:stable');
      expect(body).not.toHaveProperty('task');
    });

    it('returns embedding API errors for explicitly selected tenant aliases', async () => {
      const provider = createTrueFoundryProvider('truefoundry:tenant/vector-index', {
        config: { config: { task: 'embedding', apiKey: 'test-key' } },
      }) as TrueFoundryEmbeddingProvider;
      mockedFetchWithRetries.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Unknown deployment' } }), {
          status: 400,
          statusText: 'Bad Request',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const response = await provider.callEmbeddingApi('hello');
      expect(response.error).toContain('400 Bad Request');
      expect(response.error).toContain('Unknown deployment');
      expect(response).not.toHaveProperty('embedding');
    });

    it.each(['', 'embeddings', 'image', null, false])('rejects unsupported task %j', (task) => {
      expect(() =>
        createTrueFoundryProvider('truefoundry:tenant/model', {
          config: { config: { task } },
        }),
      ).toThrow('TrueFoundry config.task must be "chat" or "embedding"');
      expect(mockedFetchWithRetries).not.toHaveBeenCalled();
    });

    it('should create chat provider for non-embedding models', () => {
      const provider = createTrueFoundryProvider('truefoundry:openai/gpt-4', {
        config: {
          config: { temperature: 0.5 },
        },
      });
      expect(provider).toBeInstanceOf(TrueFoundryProvider);
      expect((provider as TrueFoundryProvider).modelName).toBe('openai/gpt-4');
    });

    it('should create embedding provider for embedding models', () => {
      const provider = createTrueFoundryProvider('truefoundry:openai/text-embedding-3-large', {
        config: {
          config: { temperature: 0.5 },
        },
      });
      expect(provider).toBeInstanceOf(TrueFoundryEmbeddingProvider);
      expect((provider as TrueFoundryEmbeddingProvider).modelName).toBe(
        'openai/text-embedding-3-large',
      );
    });

    it('should pass config options correctly to provider', () => {
      const provider = createTrueFoundryProvider('truefoundry:openai/gpt-4', {
        config: {
          config: {
            temperature: 0.8,
            apiBaseUrl: 'https://custom.example.com',
          },
        },
        env: { CUSTOM_VAR: 'test' },
      });

      const json = (provider as TrueFoundryProvider).toJSON();
      expect(json.config.temperature).toBe(0.8);
      expect(json.config.apiBaseUrl).toBe('https://custom.example.com');
    });

    it('should handle model names with colons', () => {
      const provider = createTrueFoundryProvider('truefoundry:provider:model:version', {});
      expect((provider as TrueFoundryProvider).modelName).toBe('provider:model:version');
    });
  });
});
