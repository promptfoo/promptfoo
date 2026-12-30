import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createCache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { AwsBedrockConverseProvider } from '../../../src/providers/bedrock/converse';
import { AwsBedrockCompletionProvider } from '../../../src/providers/bedrock/index';

vi.mock('../../../src/cache');

const rates = { inputCost: 0.01, outputCost: 0.02 };
const config = {
  ...rates,
  region: 'us-east-1',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
};
const send = vi.fn<NodeHttpHandler['handle']>();
function reply(payload: unknown) {
  send.mockResolvedValueOnce({
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload)),
    },
  });
}
const usage = {
  inputTokens: 10,
  outputTokens: 20,
  cacheReadInputTokens: 20,
  cacheWriteInputTokens: 5,
};
const model = 'us.anthropic.claude-sonnet-4-6';

beforeEach(() => {
  vi.mocked(isCacheEnabled).mockReturnValue(false);
  vi.mocked(getCache).mockReturnValue(createCache());
  send.mockReset().mockRejectedValue(new Error('Unexpected Bedrock call'));
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('Bedrock cost override integration', () => {
  it('prices uncached and cached InvokeModel tokens without double counting displayed input', async () => {
    const provider = new AwsBedrockCompletionProvider(model, { config });
    reply({
      content: [{ type: 'text', text: 'Hello' }],
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 5,
      },
    });
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    vi.mocked(isCacheEnabled).mockReturnValue(true);
    const result = await provider.callApi('Say hello', {
      bustCache: true,
      vars: {},
      prompt: { raw: 'Say hello', label: 'test' },
    });
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('Hello');
    expect(result.cost).toBeCloseTo(0.5825);
    expect(result.tokenUsage?.prompt).toBe(35);
  });

  it.each([
    ['amazon.nova-pro-v1:0', undefined],
    ['amazon.nova-2-lite-v1:0', undefined],
    ['arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/profile-id', 'nova'],
    ['arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/profile-id', 'nova2'],
  ] as const)(
    'reports all Nova input tokens and prices cache counters separately for %s',
    async (modelName, inferenceModelType) => {
      const provider = await loadApiProvider('bedrock:' + modelName, {
        options: { config: { ...config, inferenceModelType } },
      });
      reply({
        output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
        usage: {
          inputTokens: 10,
          outputTokens: 20,
          totalTokens: 55,
          cacheReadInputTokenCount: 20,
          cacheWriteInputTokenCount: 5,
        },
      });
      const result = await provider.callApi('Say hello');
      expect(result.error).toBeUndefined();
      expect(result.output).toBe('Hello');
      expect(result.cost).toBeCloseTo(0.55);
      expect(result.tokenUsage).toMatchObject({ prompt: 35, completion: 20, total: 55 });
      expect(result.tokenUsage?.completionDetails).toEqual({
        cacheReadInputTokens: 20,
        cacheCreationInputTokens: 5,
      });
    },
  );

  it.each(['InvokeModel', 'Converse'])(
    'counts response-cache hits as cached usage in %s',
    async (api) => {
      const invoke = api === 'InvokeModel';
      const provider = invoke
        ? new AwsBedrockCompletionProvider(model, { config })
        : new AwsBedrockConverseProvider(model, { config });
      const response = invoke
        ? {
            content: [{ type: 'text', text: 'Hello' }],
            usage: { input_tokens: 10, output_tokens: 20 },
          }
        : {
            output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          };
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      reply(response);
      const first = await provider.callApi('Say hello');
      expect(first).toMatchObject({ cost: 0.5, output: 'Hello', tokenUsage: { numRequests: 1 } });
      expect(send).toHaveBeenCalledOnce();
      send.mockClear();
      const result = await provider.callApi('Say hello');
      expect(result).toMatchObject({ cached: true, cost: 0.5, output: 'Hello' });
      expect(result.tokenUsage).toMatchObject({
        total: 30,
        prompt: 10,
        completion: 20,
        cached: 30,
        numRequests: 0,
      });
      expect(result.tokenUsage?.incurredTokenUsage).toEqual({});
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('applies rates to Converse streaming=%s', async (streaming) => {
    const provider = new AwsBedrockConverseProvider(model, { config: { ...rates, streaming } });
    const send = vi.fn().mockResolvedValue(
      streaming
        ? {
            stream: (async function* () {
              yield { contentBlockDelta: { delta: { text: 'Hello' } } };
              yield { metadata: { usage } };
            })(),
          }
        : {
            output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
            usage,
          },
    );
    vi.spyOn(provider, 'getBedrockInstance').mockResolvedValue({ send } as never);
    const result = streaming
      ? await provider.callApiStreaming('Say hello')
      : await provider.callApi('Say hello');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('Hello');
    expect(result.cost).toBeCloseTo(0.5825);
  });
});
