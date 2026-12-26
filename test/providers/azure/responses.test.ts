import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { AzureCliCredential } from '@azure/identity';
import {
  afterEach,
  aroundEach,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { AzureResponsesProvider } from '../../../src/providers/azure/responses';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { createDeferred, createTempDir, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache, withoutCache } from '../openai/shared';

import type { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import type { AzureResponsesOptions } from '../../../src/providers/azure/types';
import type { CallApiContextParams } from '../../../src/types/index';

const http = mockHttp('AZURE_');
aroundEach(withoutCache);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function provider(
  deployment = 'writer',
  config: AzureResponsesOptions & { max_output_tokens?: number } = {},
) {
  return new AzureResponsesProvider(deployment, {
    config: { apiHost: 'models.example', apiKey: 'key', ...config },
  });
}
const answer = {
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '4' }] }],
  usage: {
    input_tokens: 2000,
    input_tokens_details: { cached_tokens: 500 },
    output_tokens: 1000,
    total_tokens: 3000,
  },
};
function sentBody() {
  return http.mock.lastCall![0].json();
}
async function request(p: AzureResponsesProvider, context?: CallApiContextParams) {
  http.mockResolvedValueOnce(Response.json(answer));
  expect((await p.callApi('2+2', context)).output).toBe('4');
  return sentBody();
}

describe('Azure Responses', () => {
  it('should type only Azure-supported request service tiers', () => {
    expectTypeOf<AzureResponsesOptions['service_tier']>().toEqualTypeOf<
      'auto' | 'default' | 'flex' | 'priority' | null | undefined
    >();
  });

  it('restricts flattened schemas to the Responses constructor', () => {
    type ChatConfig = NonNullable<
      NonNullable<ConstructorParameters<typeof AzureChatCompletionProvider>[1]>['config']
    >;
    type ResponsesConfig = NonNullable<
      NonNullable<ConstructorParameters<typeof AzureResponsesProvider>[1]>['config']
    >;
    type FlattenedSchemaConfig = {
      response_format: {
        type: 'json_schema';
        name: 'response_schema';
        schema: {
          type: 'object';
          properties: Record<string, unknown>;
          additionalProperties: false;
        };
      };
    };
    type FileConfig = { response_format: 'file://schema.json' };

    expectTypeOf<FlattenedSchemaConfig>().toExtend<ResponsesConfig>();
    expectTypeOf<FlattenedSchemaConfig>().not.toExtend<ChatConfig>();
    expectTypeOf<FileConfig>().toExtend<ResponsesConfig>();
    expectTypeOf<FileConfig>().toExtend<ChatConfig>();
  });

  it.each([
    ['', undefined, '?api-version=preview'],
    ['/openai/v1/', undefined, ''],
    ['/openai/v1', 'preview', '?api-version=preview'],
  ])('accepts Azure base path %s and version %s', async (path, apiVersion, query) => {
    const p = new AzureResponsesProvider('gpt-4.1-test', {
      config: {
        apiKey: 'test-key',
        apiBaseUrl: 'https://test.openai.azure.com' + path,
        apiVersion,
      },
    });
    await request(p);
    expect(http.mock.calls[0][0].url).toBe(
      'https://test.openai.azure.com/openai/v1/responses' + query,
    );
  });
  it.each([
    {
      scenario: 'filtered input',
      status: 400,
      data: { error: { code: 'content_filter', message: 'Filtered input' } },
      result: { output: 'Filtered input', finishReason: 'content_filter' },
      flaggedInput: true,
      flaggedOutput: false,
    },
    {
      scenario: 'filtered output',
      status: 200,
      data: {
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
      },
      result: { output: '', finishReason: 'content_filter' },
      flaggedInput: false,
      flaggedOutput: true,
    },
    {
      scenario: 'refusal',
      status: 200,
      data: {
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'refusal', refusal: 'Refused' }],
          },
        ],
      },
      result: { output: 'Refused', isRefusal: true },
      flaggedInput: false,
      flaggedOutput: false,
    },
  ])(
    'exposes guardrails on $scenario',
    async ({ status, data, flaggedInput, flaggedOutput, result }) => {
      http.mockResolvedValueOnce(Response.json(data, { status }));
      const response = await provider('gpt-4.1-test').callApi('Hello');
      expect(response.error).toBeUndefined();
      expect(response).toMatchObject({
        ...result,
        guardrails: { flagged: true, flaggedInput, flaggedOutput },
      });
    },
  );

  it('posts to the preview endpoint and returns the partial result on a length limit', async () => {
    const partial = {
      ...answer,
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    };
    http.mockResolvedValueOnce(Response.json(partial));
    const result = await provider().callApi('2+2');
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      output: '4',
      finishReason: 'length',
      metadata: { responseStatus: 'incomplete', incompleteReason: 'max_output_tokens' },
      tokenUsage: { prompt: 2000, completion: 1000, total: 3000, numRequests: 1 },
    });
    expect(result.raw).toEqual(partial);
    const [req] = http.mock.calls[0];
    expect(req.url).toBe('https://models.example/openai/v1/responses?api-version=preview');
    expect(req.method).toBe('POST');
    expect(Object.fromEntries(req.headers)).toMatchObject({
      'content-type': 'application/json',
      'api-key': 'key',
    });
    expect(await sentBody()).toMatchObject({
      model: 'writer',
      input: '2+2',
      text: { format: { type: 'text' } },
      temperature: 0,
      max_output_tokens: 1024,
    });
  });

  it.each([
    ['o1-preview', {}],
    ['o3-mini', {}],
    ['gpt-5', {}],
    ['writer', { isReasoningModel: true }],
    ['writer', { o1: true }],
  ] as const)('uses reasoning options for %s with %j', async (model, config) => {
    const body = await request(
      provider(model, { ...config, reasoning_effort: 'high', verbosity: 'low', temperature: 0.7 }),
    );
    expect(body).toMatchObject({
      model,
      reasoning: { effort: 'high' },
      text: { verbosity: 'low' },
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_output_tokens');
  });

  it('sends sampling options for a non-reasoning model', async () => {
    const body = await request(
      provider('gpt-4.1', { verbosity: 'high', reasoning_effort: 'high', temperature: 0.7 }),
    );
    expect(body.temperature).toBe(0.7);
    expect(body).not.toHaveProperty('text.verbosity');
    expect(body).not.toHaveProperty('reasoning');
  });

  it('suppresses a requested effort on a fixed-reasoning snapshot', async () => {
    const body = await request(
      provider('gpt-chat-latest-2026-06-24', {
        max_output_tokens: 2000,
        reasoning_effort: 'high',
        temperature: 0.7,
      }),
    );
    expect(body.max_output_tokens).toBe(2000);
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('temperature');
  });

  it('normalizes chat content without flattening native Responses messages', async () => {
    const previous = {
      id: 'msg_old',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: '4', annotations: [] }],
    };
    const image = { url: 'https://example.com/square.png', detail: 'low' };
    const prompt = JSON.stringify([
      previous,
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Color?' },
          { type: 'image_url', image_url: image },
        ],
      },
    ]);
    http.mockResolvedValueOnce(Response.json(answer));
    expect((await provider().callApi(prompt)).error).toBeUndefined();
    expect((await sentBody()).input).toEqual([
      previous,
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Color?' },
          { type: 'input_image', image_url: image.url, detail: 'low' },
        ],
      },
    ]);
  });

  it.each([
    ['gpt-4.1', 'gpt-5.6', true],
    ['gpt-5.6', 'gpt-4.1', false],
  ] as const)(
    'uses the passthrough model %s -> %s for capabilities',
    async (modelName, model, reasoning) => {
      const p = provider('writer', { modelName, passthrough: { model }, temperature: 0.4 });
      expect(p.isReasoningModel()).toBe(reasoning);
      expect(p.supportsTemperature()).toBe(!reasoning);
      const body = await request(p);
      expect(body.model).toBe(model);
      expect(body.temperature).toBe(reasoning ? undefined : 0.4);
    },
  );

  it('applies the fixed reasoning alias per prompt while preserving its summary', async () => {
    const passthrough = { reasoning: { effort: 'high', summary: 'auto' } };
    const body = await request(provider('writer', { modelName: 'gpt-4.1' }), {
      vars: {},
      prompt: { raw: '2+2', label: 'alias', config: { modelName: 'gpt-chat-latest', passthrough } },
    });
    expect(body.model).toBe('writer');
    expect(body.reasoning).toEqual({ summary: 'auto' });
    expect(body).not.toHaveProperty('temperature');
    expect(passthrough.reasoning.effort).toBe('high');
  });

  it('omits built-in defaults, honors environment defaults, and preserves explicit zero values', async () => {
    const p = provider('writer', { omitDefaults: true });
    const initial = await request(p);
    expect(initial).not.toHaveProperty('temperature');
    expect(initial).not.toHaveProperty('max_output_tokens');
    vi.stubEnv('OPENAI_TEMPERATURE', '0.5');
    vi.stubEnv('OPENAI_MAX_TOKENS', '300');
    expect(await request(p)).toMatchObject({ temperature: 0.5, max_output_tokens: 300 });
    expect(
      await request(provider('writer', { temperature: 0, max_output_tokens: 0 })),
    ).toMatchObject({ temperature: 0, max_output_tokens: 0 });
  });

  it.each([true, false])(
    'prefers the reasoning token limit with omitDefaults=%s',
    async (omitDefaults) => {
      const p = provider('o3-mini', { omitDefaults });
      expect(await request(p)).not.toHaveProperty('max_output_tokens');
      vi.stubEnv('OPENAI_MAX_TOKENS', '300');
      expect((await request(p)).max_output_tokens).toBe(300);
      vi.stubEnv('OPENAI_MAX_COMPLETION_TOKENS', '500');
      expect((await request(p)).max_output_tokens).toBe(500);
    },
  );

  const schema = {
    type: 'object',
    properties: { result: { type: 'string' } },
    additionalProperties: false,
  } as const;
  const format = { type: 'json_schema', name: 'answer', schema, strict: true } as const;
  const chatFormat = {
    type: 'json_schema',
    json_schema: { name: 'answer', schema, strict: true },
  } as const;
  it.each([format, chatFormat])(
    'sends the inline schema from %j as text.format',
    async (response_format) => {
      const body = await request(provider('writer', { response_format }));
      expect(body.text.format).toEqual(format);
    },
  );

  const context = {
    vars: { key: 'result', name: 'format' },
    prompt: { raw: '2+2', label: 'schema' },
  };

  it('loads an external format with a templated nested schema before dispatch', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const schemaPath = `file://${join(dir, '{{ key }}.json')}` as const;
    const p = provider('writer', { response_format: `file://${join(dir, '{{ name }}.json')}` });
    writeFileSync(join(dir, 'format.json'), JSON.stringify({ ...format, schema: schemaPath }));
    await expect(p.callApi('2+2', context)).rejects.toThrow('result.json');
    expect(http).not.toHaveBeenCalled();

    writeFileSync(join(dir, 'result.json'), JSON.stringify(schema));
    expect((await request(p, context)).text.format).toEqual(format);
    const inline = provider('writer', {
      response_format: {
        ...chatFormat,
        json_schema: { ...chatFormat.json_schema, schema: schemaPath },
      },
    });
    expect((await request(inline, context)).text.format).toEqual(format);
  });

  it('reports missing and malformed prompt-selected files before dispatch and loads the repaired format', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = join(dir, 'format.json');
    const response_format = `file://${join(dir, '{{ name }}.json')}`;
    const p = provider('writer', { response_format: { type: 'json_object' } });
    const prompt = { ...context.prompt, config: { response_format } };
    const ctx = { ...context, prompt };
    const message = 'Failed to load response_format file: ' + response_format;
    await expect(p.callApi('2+2', ctx)).rejects.toThrow(message);
    writeFileSync(file, '{invalid json');
    await expect(p.callApi('2+2', ctx)).rejects.toThrow(message);
    expect(http).not.toHaveBeenCalled();

    writeFileSync(file, JSON.stringify(format));
    expect((await request(p, ctx)).text.format).toEqual(format);
  });

  it('requires a host before dispatch', async () => {
    await expect(provider('writer', { apiHost: undefined }).callApi('2+2')).rejects.toThrow(
      /configuration missing.*AZURE_API_HOST/,
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('authenticates with the Microsoft Entra token', async () => {
    vi.spyOn(AzureCliCredential.prototype, 'getToken').mockResolvedValue({
      token: 'entra',
      expiresOnTimestamp: Date.now() + 3600000,
    });
    await request(provider('writer', { apiKey: undefined }));
    expect(http.mock.calls[0][0].headers.get('authorization')).toBe('Bearer entra');
  });

  it('includes status and service diagnostics for an unsuccessful request', async () => {
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Invalid key' } },
        { status: 401, statusText: 'Unauthorized' },
      ),
    );
    const result = await provider().callApi('2+2');
    expect(result.error).toContain('401 Unauthorized');
    expect(result.error).toContain('Invalid key');
  });

  it('allows ten minutes for a deep research response before aborting HTTP', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubEnv('REQUEST_TIMEOUT_MS', '100');
    vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', undefined);
    const started = createDeferred<AbortSignal>();
    const response = createDeferred<Response>();
    http.mockImplementationOnce((req) => {
      started.resolve(req.signal);
      return response.promise;
    });
    const pending = withFetchRetryContext(0, () => provider('o3-deep-research').callApi('2+2'));
    try {
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(599_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect((await pending).error).toMatch(/timed out/i);
    } finally {
      response.resolve(Response.json(answer));
    }
  });
});

describe('Azure Responses billing', () => {
  aroundEach(withCompletedCache);

  it.each([
    ['conv_1', false, 2],
    [undefined, false, 1],
    [undefined, true, 2],
  ] as const)(
    'selects the local cache for conversation %s and bustCache=%s',
    async (conversation, bustCache, count) => {
      const p = provider('gpt-4.1');
      const context = {
        vars: {},
        prompt: { raw: 'Hello', label: 'test', config: { passthrough: { conversation } } },
        bustCache,
      };
      http.mockImplementation(async () => Response.json(answer));
      for (let i = 0; i < 2; i++) {
        expect((await p.callApi('Hello', context)).output).toBe('4');
      }
      expect(http).toHaveBeenCalledTimes(count);
    },
  );
  it.each([
    ['gpt-5.6', {}, 'writer', 0.02],
    ['gpt-4.1', { modelName: 'gpt-5.6' }, 'writer', 0.02],
    ['gpt-5.6', { modelName: 'gpt-4.1' }, 'writer', 0.006],
    ['gpt-5.6', { passthrough: { model: 'gpt-4.1' } }, 'gpt-4.1', 0.006],
  ] as const)(
    'bills the model behind %s with prompt settings %j',
    async (modelName, config, wire, cost) => {
      http.mockResolvedValueOnce(
        Response.json({
          ...answer,
          usage: { input_tokens: 1000, output_tokens: 500 },
        }),
      );
      const result = await provider('writer', { modelName }).callApi('2+2', {
        vars: {},
        prompt: { raw: '2+2', label: 'alias', config },
      });
      expect(result.output).toBe('4');
      expect(result.cost).toBeCloseTo(cost, 12);
      const body = await sentBody();
      expect(body.model).toBe(wire);
      expect(body).not.toHaveProperty('modelName');
    },
  );

  it('separates discounted upstream reads from replayed usage', async () => {
    http.mockResolvedValueOnce(Response.json(answer));
    const p = provider('gpt-5.6');
    const fresh = await p.callApi('2+2');
    expect(fresh.tokenUsage).toMatchObject({
      prompt: 2000,
      completion: 1000,
      total: 3000,
      cached: 500,
    });
    expect(fresh.cost).toBeCloseTo(0.03775, 12);
    const replay = await p.callApi('2+2');
    expect(replay).toMatchObject({
      output: '4',
      cached: true,
      tokenUsage: { total: 3000, cached: 3000 },
    });
    expect(http).toHaveBeenCalledOnce();
  });

  // USD for 1,500 regular inputs ($5/M), 500 cached inputs ($0.50/M), and 1,000 outputs ($30/M).
  it.each([
    { tier: 'priority', override: undefined, wire: 'priority', served: undefined, usd: 0.0755 },
    { tier: 'default', override: 'priority', wire: 'priority', served: undefined, usd: 0.0755 },
    { tier: null, override: undefined, wire: undefined, served: undefined, usd: 0.03775 },
    { tier: null, override: 'priority', wire: 'priority', served: 'default', usd: 0.03775 },
    { tier: 'auto', override: undefined, wire: 'auto', served: 'priority', usd: 0.0755 },
  ] as const)(
    'prices a $tier request with override $override and served tier $served',
    async ({ tier, override, wire, served, usd }) => {
      http.mockResolvedValueOnce(Response.json({ ...answer, service_tier: served }));
      const passthrough = override
        ? { model: 'gpt-5.6-sol', service_tier: override }
        : { model: 'gpt-5.6-sol' };
      const result = await provider('writer', { service_tier: tier, passthrough }).callApi('2+2');
      const body = await sentBody();
      expect(body.service_tier).toBe(wire);
      expect(body.model).toBe('gpt-5.6-sol');
      expect(result.cost).toBeCloseTo(usd, 12);
    },
  );

  it('sends GPT-6.2 cache settings for an aliased deployment and keeps custom prices off the wire', async () => {
    const settings = {
      prompt_cache_key: 'policy',
      prompt_cache_options: { mode: 'implicit', ttl: '12h' },
    } as const;
    http.mockResolvedValueOnce(Response.json(answer));
    const p = provider('prod', {
      ...settings,
      modelName: 'gpt-6.2-sol',
      inputCost: 2e-6,
      outputCost: 10e-6,
    });
    const result = await p.callApi('Check the policy.');
    const body = await sentBody();
    expect(body).toMatchObject({ model: 'prod', ...settings });
    expect(body).not.toHaveProperty('modelName');
    expect(body).not.toHaveProperty('inputCost');
    expect(body).not.toHaveProperty('outputCost');
    expect(result.cost).toBeCloseTo(0.014, 10);
  });

  it.each(['gpt-6.2-astra', 'gpt-6.3-astra'])('omits %s hosted tool costs', async (model) => {
    http.mockResolvedValueOnce(
      Response.json({
        ...answer,
        tool_usage: { web_search: { num_requests: 1 } },
      }),
    );
    const result = await provider(model, { cost: 1e-5 }).callApi('Search the web.');
    expect(result.output).toBe('4');
    expect(result.cost).toBeUndefined();
  });

  it('grades only the root final answer of a GPT-6.2 multi-agent response', async () => {
    const message = (agent_name: string, phase: string, text: string) => ({
      type: 'message',
      role: 'assistant',
      agent: { agent_name },
      phase,
      content: [{ type: 'output_text', text }],
    });
    http.mockResolvedValueOnce(
      Response.json({
        output: [
          message('/root', 'commentary', 'Delegating.'),
          message('/root/worker', 'final_answer', 'Worker.'),
          message('/root', 'final_answer', 'Complete.'),
        ],
      }),
    );
    const options = { multi_agent: { enabled: true } };
    const p = provider('gpt-6.2-astra', { passthrough: options });
    expect((await p.callApi('Finish the task.')).output).toBe('Complete.');
    expect(await sentBody()).toMatchObject(options);
  });

  it('prices image tokens separately from text', async () => {
    http.mockResolvedValueOnce(
      Response.json({
        ...answer,
        usage: {
          input_tokens: 1000,
          input_tokens_details: { image_tokens: 400 },
          output_tokens: 0,
        },
      }),
    );
    expect((await provider('gpt-image-1').callApi('describe')).cost).toBeCloseTo(0.007, 12);
  });
});
