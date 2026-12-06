import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { XAIResponsesProvider } from '../../../src/providers/xai/responses';
import { createXAITextProvider } from '../../../src/providers/xai/text';
import { mockProcessEnv } from '../../util/utils';

const mockMaybeLoadToolsFromExternalFile = vi.hoisted(() => vi.fn());

const mockFetchWithCache = vi.hoisted(() => vi.fn());
const mockFetchWithProxy = vi.hoisted(() => vi.fn());

const DEFAULT_TEST_MODEL = 'grok-4.3';
const createMockResponseData = (model: string = DEFAULT_TEST_MODEL) => ({
  id: 'resp_123',
  model,
  output: [
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'hello' }],
    },
  ],
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
  },
});

class TestableXAIResponsesProvider extends XAIResponsesProvider {
  public getResolvedApiKey(): string | undefined {
    return this.getApiKey();
  }

  public getResolvedApiUrl(): string {
    return this.getApiUrl();
  }
}

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: (...args: any[]) => mockFetchWithCache(...args),
}));

vi.mock('../../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithProxy: (...args: any[]) => mockFetchWithProxy(...args),
}));

vi.mock('../../../src/util/index', async (importOriginal) => ({
  ...(await importOriginal()),
  maybeLoadToolsFromExternalFile: mockMaybeLoadToolsFromExternalFile,
}));

vi.mock('../../../src/logger');

function createSSEStream(events: string) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(events));
      controller.close();
    },
  });
}

describe('XAIResponsesProvider', () => {
  describe('current Grok shorthand', () => {
    const create = (config = {}) =>
      createXAITextProvider('grok-4.7', {
        config: { apiKey: 'test-key', ...config },
      });

    it('protects requested history when the prompt requires Chat', async () => {
      const provider = create({ previous_response_id: 'resp_1' });
      const result = await provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test', config: { seed: 42 } },
        vars: {},
      });
      expect(result.error).toContain('xai:responses:');
      expect(mockFetchWithCache).not.toHaveBeenCalled();
    });

    it('translates function calls and their results for Responses', async () => {
      const fn = { name: 'get_weather', arguments: '{"location":"Paris"}' };
      const messages = [
        { role: 'assistant', tool_calls: [{ type: 'function', id: 'weather', function: fn }] },
        { role: 'tool', tool_call_id: 'weather', content: 'Sunny' },
      ];
      const { body } = await create().getOpenAiBody(JSON.stringify(messages));
      expect(body.input).toEqual([
        { type: 'function_call', call_id: 'weather', ...fn },
        { type: 'function_call_output', call_id: 'weather', output: 'Sunny' },
      ]);
    });

    it('provides the same invalid-call verdict for plain text as the Chat validator', () => {
      const provider = create();
      expect(() => provider.validateFunctionToolCall?.('hello')).toThrow(
        expect.objectContaining({ name: 'InvalidToolCallError' }),
      );
    });

    it.each([
      ['grok-4.6', 2048],
      ['grok-4.20-0309-non-reasoning', 1024],
    ] as const)(
      'preserves the effective Chat limit on %s when both caps are configured',
      async (model, limit) => {
        const provider = createXAITextProvider(model, {
          config: { max_tokens: 1024, max_completion_tokens: 2048 },
        });
        const { body } = await provider.getOpenAiBody('hello');
        expect(body.max_output_tokens).toBe(limit);
      },
    );

    it('resolves test aliases over prompt and provider options', async () => {
      const provider = create({ max_tokens: 100, reasoning_effort: 'low' });
      const { body } = await provider.getOpenAiBody('hello', {
        prompt: {
          raw: 'hello',
          label: 'test',
          config: { max_output_tokens: 200, reasoning: { effort: 'medium' } },
        },
        vars: { effort: 'xhigh' },
        test: {
          options: { passthrough: { max_completion_tokens: 300, reasoning_effort: '{{effort}}' } },
        },
      });
      expect(body).toMatchObject({ max_output_tokens: 300, reasoning: { effort: 'xhigh' } });
    });

    it('sends regional tool requests using the xAI key and reported price', async () => {
      const provider = create({
        region: 'us',
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      });
      const data = {
        status: 'completed',
        output: [{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cost_in_usd_ticks: 100000 },
      };
      mockFetchWithCache.mockResolvedValueOnce({ status: 200, data });
      const result = await provider.callApi('hello');
      const [url, request] = mockFetchWithCache.mock.calls[0];
      expect(url).toBe('https://us.api.x.ai/v1/responses');
      expect(request.headers.Authorization).toBe('Bearer test-key');
      expect(JSON.parse(request.body)).toMatchObject({
        model: 'grok-4.7',
        store: false,
        tools: [{ type: 'function', name: 'lookup', strict: false }],
      });
      expect(result).toMatchObject({
        output: [{ type: 'function', id: 'call_1', function: { name: 'lookup', arguments: '{}' } }],
        finishReason: 'tool_calls',
        cost: 0.00001,
      });
    });

    it('reports zero incurred requests and cost for a cached grade', async () => {
      mockFetchWithCache.mockResolvedValueOnce({
        status: 200,
        cached: true,
        data: createMockResponseData(),
      });
      expect(await create().callApi('Grade this answer')).toMatchObject({
        cached: true,
        cost: 0,
        tokenUsage: { cached: 15, numRequests: 0, incurredTokenUsage: {} },
      });
    });

    it.each([
      [{ passthrough: { conversation: 'conv_123' } }, false],
      [{ background: true }, false],
      [{ previous_response_id: 'resp_123' }, undefined],
      [{ store: true }, true],
    ] as const)('resolves storage for %o', async (config, expected) => {
      const { body } = await create(config).getOpenAiBody('hello');
      expect(body.store).toBe(expected);
    });

    it('uses xAI credentials and the original endpoint when synthesis replaces config', async () => {
      mockProcessEnv({
        XAI_API_KEY: 'xai',
        OPENAI_API_KEY: 'openai',
        OPENAI_BASE_URL: 'https://decoy.invalid',
      });
      const provider = create({ region: 'us' });
      provider.config = {};
      await provider.callApi('hello');
      const [url, request] = mockFetchWithCache.mock.calls[0];
      expect(url).toBe('https://us.api.x.ai/v1/responses');
      expect(request.headers.Authorization).toBe('Bearer xai');
    });

    it.each([
      ['[{"role":"user","name":"Alice","content":"hello"}]', {}],
      [
        JSON.stringify([
          {
            role: 'assistant',
            tool_calls: [{ type: 'custom', id: 'c', custom: { name: 'echo', input: 'test' } }],
          },
        ]),
        {},
      ],
      ['hello', { seed: 5 }],
      ['hello', { passthrough: { model: 'grok-2' } }],
    ])(
      'selects Chat just for a prompt that needs its protocol (%s, %j)',
      async (prompt, config) => {
        const provider = create();
        mockFetchWithCache.mockResolvedValueOnce({
          status: 200,
          data: { choices: [{ message: { content: 'chat' } }] },
        });
        const result = await provider.callApi(prompt, {
          vars: {},
          prompt: { label: 'chat', raw: prompt, config },
        });
        expect(result.output).toBe('chat');
        expect((await provider.callApi('another request')).output).toBe('hello');
        expect(mockFetchWithCache.mock.calls.map(([url]) => url)).toEqual([
          'https://api.x.ai/v1/chat/completions',
          'https://api.x.ai/v1/responses',
        ]);
      },
    );

    it.each([
      ['grok-4.7', {}, '[{"role":"user","name":"Alice","content":"hello"}]'],
      ['grok-4.3', { seed: 5 }, 'hello'],
    ] as const)(
      'keeps Responses options when %s switches to Chat',
      async (model, settings, raw) => {
        const provider = createXAITextProvider(model, {
          config: {
            apiKey: 'test-key',
            max_output_tokens: 30,
            reasoning: { effort: 'low' },
            ...settings,
          },
        });
        const prompt = { label: 'test', raw, config: { reasoning: { effort: 'high' } } };
        await provider.callApi(raw, { vars: {}, prompt });
        const [url, request] = mockFetchWithCache.mock.calls[0];
        expect(url).toBe('https://api.x.ai/v1/chat/completions');
        const body = JSON.parse(request.body);
        expect(body).toMatchObject({ max_completion_tokens: 30, reasoning_effort: 'high' });
        expect(body).not.toHaveProperty('max_output_tokens');
        expect(body).not.toHaveProperty('reasoning');
      },
    );

    it('rejects an invalid migrated effort without issuing a request', async () => {
      const result = await create({ reasoning_effort: 'none' }).callApi('hello');
      expect(result.error).toMatch(/grok-4.7 does not support reasoning.effort/);
      expect(mockFetchWithCache).not.toHaveBeenCalled();
    });

    it('does not replay a failed Responses request through Chat', async () => {
      mockFetchWithCache.mockResolvedValueOnce({
        status: 400,
        statusText: 'Bad Request',
        data: { error: { message: 'bad input' } },
      });
      const result = await create().callApi('hello');
      expect(result.error).toContain('bad input');
      expect(result.metadata?.http?.status).toBe(400);
      expect(mockFetchWithCache).toHaveBeenCalledOnce();
    });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchWithCache.mockReset();
    mockFetchWithProxy.mockReset();
    // Default passthrough: return whatever tools array is passed in
    mockMaybeLoadToolsFromExternalFile.mockImplementation((tools: any) => Promise.resolve(tools));
    mockFetchWithCache.mockResolvedValue({
      data: createMockResponseData(),
      cached: false,
      status: 200,
      statusText: 'OK',
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('accepts xAI priority processing and rejects non-xAI service tiers', async () => {
    const priorityProvider = new XAIResponsesProvider('grok-4.5', {
      config: { service_tier: 'priority' },
    });
    expect((await priorityProvider.getRequestBody('hello')).body.service_tier).toBe('priority');

    const invalidProvider = new XAIResponsesProvider('grok-4.5', {
      config: { service_tier: 'flex' as any },
    });
    await expect(invalidProvider.getRequestBody('hello')).rejects.toThrow(
      'Invalid xAI service_tier.',
    );
  });

  it('lets a prompt service tier override the provider passthrough service tier', async () => {
    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { passthrough: { service_tier: 'priority' } },
    });

    const { body } = await provider.getRequestBody('hello', {
      vars: {},
      prompt: {
        raw: 'hello',
        label: 'hello',
        config: { service_tier: 'default' },
      },
    });

    expect(body.service_tier).toBe('default');
  });

  it('does not validate an inherited invalid passthrough tier when the prompt overrides it', async () => {
    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { passthrough: { service_tier: 'flex' } },
    });

    const { body } = await provider.getRequestBody('hello', {
      vars: {},
      prompt: {
        raw: 'hello',
        label: 'hello',
        config: { service_tier: 'priority' },
      },
    });

    expect(body.service_tier).toBe('priority');
  });

  it('calls maybeLoadToolsFromExternalFile when tools are configured', async () => {
    const tools = [
      { type: 'code_execution' },
      {
        type: 'file_search',
        vector_store_ids: ['collection_123'],
        max_num_results: 3,
      },
    ];
    const provider = new XAIResponsesProvider('grok-4.3', {
      config: {
        apiKey: 'test-key',
        tools,
      },
    });

    mockMaybeLoadToolsFromExternalFile.mockResolvedValue(tools);

    await provider.callApi('hello');

    expect(mockMaybeLoadToolsFromExternalFile).toHaveBeenCalledTimes(1);
    expect(mockMaybeLoadToolsFromExternalFile).toHaveBeenCalledWith(tools, undefined);
  });

  it('builds current xAI Responses tool payloads', async () => {
    const provider = new XAIResponsesProvider('grok-4.3', {
      config: {
        apiKey: 'test-key',
        tools: [
          { type: 'code_execution' },
          {
            type: 'file_search',
            vector_store_ids: ['collection_123'],
            max_num_results: 3,
          },
          {
            type: 'collections_search',
            collection_ids: ['collection_456'],
            max_num_results: 2,
          },
          {
            type: 'mcp',
            server_url: 'https://mcp.example.com',
            server_label: 'example',
            server_description: 'Example server',
            authorization: 'Bearer token',
          },
        ],
        include: ['reasoning.encrypted_content'],
        reasoning: { effort: 'high' },
        max_tool_calls: 4,
      },
    });

    await provider.callApi('hello');

    const [, request] = mockFetchWithCache.mock.calls[0];
    const body = JSON.parse(request.body);

    expect(body.tools).toEqual([
      { type: 'code_execution' },
      {
        type: 'file_search',
        vector_store_ids: ['collection_123'],
        max_num_results: 3,
      },
      {
        type: 'collections_search',
        collection_ids: ['collection_456'],
        max_num_results: 2,
      },
      {
        type: 'mcp',
        server_url: 'https://mcp.example.com',
        server_label: 'example',
        server_description: 'Example server',
        authorization: 'Bearer token',
      },
    ]);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.reasoning).toEqual({ effort: 'high' });
    expect(body.max_tool_calls).toBe(4);
  });

  it('uses regional endpoints when configured', () => {
    const provider = new TestableXAIResponsesProvider('grok-4.3', {
      config: {
        region: 'eu-west-1',
      },
    });

    expect(provider.getResolvedApiUrl()).toBe('https://eu-west-1.api.x.ai/v1');
  });

  it.each(['low', 'medium', 'high', 'xhigh'] as const)(
    'accepts Grok 4.6 reasoning effort %s',
    async (effort) => {
      const provider = new TestableXAIResponsesProvider('grok-4.6', {
        config: { reasoning: { effort } },
      });
      expect((await provider.getRequestBody('hello')).body.reasoning).toEqual({ effort });
    },
  );

  it.each(['provider', 'prompt'])(
    'uses the effective Grok 4.6 model from %s passthrough for effort and sampling',
    async (configSource) => {
      const config = {
        passthrough: {
          model: 'grok-4.6',
          reasoning: { effort: 'xhigh' },
          presence_penalty: 0.5,
          frequency_penalty: 0.7,
          stop: ['END'],
        },
      };
      const provider = new TestableXAIResponsesProvider('grok-3-mini', {
        config: configSource === 'provider' ? config : {},
      });
      const { body } = await provider.getRequestBody(
        'hello',
        configSource === 'prompt'
          ? { prompt: { raw: 'hello', label: 'hello', config }, vars: {} }
          : undefined,
      );
      expect(body.model).toBe('grok-4.6');
      expect(body.reasoning).toEqual({ effort: 'xhigh' });
      expect(body).not.toHaveProperty('presence_penalty');
      expect(body).not.toHaveProperty('frequency_penalty');
      expect(body).not.toHaveProperty('stop');
    },
  );

  it.each([
    ['grok-4.6', 'none'],
    ['grok-4.6', 'minimal'],
    ['grok-4.5', 'xhigh'],
  ])('validates effort %s/%s against the effective wire model', async (model, effort) => {
    const provider = new TestableXAIResponsesProvider('grok-4.6', {
      config: { passthrough: { model, reasoning: { effort } } },
    });
    await expect(provider.getRequestBody('hello')).rejects.toThrow(
      `xAI model ${model} does not support reasoning.effort`,
    );
  });

  it.each(['low', 'medium', 'high', 'xhigh'] as const)(
    'sends Grok 4.7 Responses reasoning effort %s',
    async (effort) => {
      mockFetchWithCache.mockResolvedValue({
        data: createMockResponseData('grok-4.7'),
        cached: false,
        status: 200,
        statusText: 'OK',
      });
      const provider = new XAIResponsesProvider('grok-4.7', {
        config: {
          apiKey: 'test-key',
          reasoning: { effort },
          max_output_tokens: 128,
          passthrough: { presence_penalty: 0.2, frequency_penalty: 0.4, stop: ['end'] },
        },
      });
      const result = await provider.callApi('hello');
      const [url, request] = mockFetchWithCache.mock.calls[0];
      const body = JSON.parse(request.body);

      expect(provider.id()).toBe('xai:responses:grok-4.7');
      expect(url).toBe('https://api.x.ai/v1/responses');
      expect(body).toMatchObject({
        model: 'grok-4.7',
        reasoning: { effort },
        max_output_tokens: 128,
      });
      expect(body).not.toHaveProperty('presence_penalty');
      expect(body).not.toHaveProperty('frequency_penalty');
      expect(body).not.toHaveProperty('stop');
      expect(result.output).toBe('hello');
    },
  );

  it('leaves Grok 4.7 effort to the API when omitted and enables xhigh on Grok 4.6', async () => {
    const current = new XAIResponsesProvider('grok-4.7');
    expect((await current.getRequestBody('hello')).body).not.toHaveProperty('reasoning');
    const previous = new XAIResponsesProvider('grok-4.6', {
      config: { reasoning: { effort: 'xhigh' } },
    });
    expect((await previous.getRequestBody('hello')).body.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('accepts a simple reasoning variable and never evaluates other reasoning fields or expressions', async () => {
    const provider = new XAIResponsesProvider('grok-4.7', { config: { apiKey: 'test-key' } });
    const options = {
      passthrough: {
        model: 'grok-4.7',
        reasoning: { effort: '{{ effort }}', summary: '{{ note }}' },
      },
    };
    const { body } = await provider.getRequestBody('hello', {
      prompt: { raw: 'hello', label: 'hello', config: options },
      vars: { effort: 'xhigh', note: 'private-marker' },
      test: { options, metadata: { __promptfoo: { remote: true } } },
    });
    expect(body.reasoning).toEqual({ effort: 'xhigh', summary: '{{ note }}' });

    for (const effort of ['none', '{{ candidate | upper }}', '{{ missing }}', 'private-marker']) {
      const provider = new XAIResponsesProvider('grok-4.7', {
        config: { apiKey: 'test-key', passthrough: { reasoning: { effort } } },
      });
      const { error } = await provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'hello' },
        vars: { candidate: 'private-marker' },
      });
      expect(error).toContain('reasoning');
      expect(error).not.toContain('private-marker');
      expect(error).not.toContain('API key');
    }
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('prioritizes a test reasoning object and honors disabled templating', async () => {
    const provider = new XAIResponsesProvider('grok-4.7', {
      config: { passthrough: { reasoning: { effort: 'high' } } },
    });
    const context = {
      prompt: { raw: 'hello', label: 'hello' },
      vars: { effort: 'xhigh' },
      test: { options: { reasoning: { effort: 'low' } } },
    };
    expect((await provider.getRequestBody('hello', context)).body.reasoning).toEqual({
      effort: 'low',
    });
    await expect(
      provider.getRequestBody('hello', {
        ...context,
        test: {
          options: {
            reasoning: { effort: 'low' },
            passthrough: { reasoning: { effort: 'xhigh' } },
          },
        },
      }),
    ).rejects.toThrow('both test options and test passthrough');
    const restore = mockProcessEnv({ PROMPTFOO_DISABLE_TEMPLATING: 'true' });
    try {
      await expect(
        provider.getRequestBody('hello', {
          ...context,
          test: { options: { reasoning: { effort: '{{ effort }}' } } },
        }),
      ).rejects.toThrow('reasoning effort');
    } finally {
      restore();
    }
  });

  it('retains encrypted Grok 4.7 reasoning without requesting include and uses US fallback pricing', async () => {
    const encrypted = { type: 'reasoning', summary: [], encrypted_content: 'opaque-test-payload' };
    const data = createMockResponseData('grok-4.7');
    mockFetchWithCache.mockResolvedValue({
      data: {
        ...data,
        output: [encrypted, ...data.output],
        usage: {
          input_tokens: 1_000,
          output_tokens: 500,
          total_tokens: 1_500,
          input_tokens_details: { cached_tokens: 800 },
          output_tokens_details: { reasoning_tokens: 20 },
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });
    const provider = new XAIResponsesProvider('grok-4.7', {
      config: { apiKey: 'test-key', region: 'us' },
    });
    const result = await provider.callApi('hello');
    const [url, request] = mockFetchWithCache.mock.calls[0];

    expect(url).toBe('https://us.api.x.ai/v1/responses');
    expect(JSON.parse(request.body)).not.toHaveProperty('include');
    expect(result.output).toBe('hello');
    expect(result.raw).toMatchObject({ output: expect.arrayContaining([encrypted]) });
    expect(result.tokenUsage).toMatchObject({ completionDetails: { reasoning: 20 } });
    expect(result.cost).toBeCloseTo(0.00418, 10);

    mockFetchWithCache.mockResolvedValue({
      data: { ...data, usage: { ...data.usage, cost_in_usd_ticks: 123_000 } },
      cached: false,
      status: 200,
      statusText: 'OK',
    });
    expect((await provider.callApi('billed cost')).cost).toBeCloseTo(0.0000123, 10);
  });

  it('omits reasoning when a test clears a Grok 4.7 provider default', async () => {
    const provider = new XAIResponsesProvider('grok-4.7', {
      config: { reasoning: { effort: 'high' } },
    });
    const request = await provider.getRequestBody('hello', {
      prompt: { raw: 'hello', label: 'hello' },
      vars: {},
      test: { options: { reasoning: null } },
    });
    expect(request.body).not.toHaveProperty('reasoning');
  });

  it('does not restore reasoning from a replaced passthrough object', async () => {
    const provider = new XAIResponsesProvider('grok-4.7', {
      config: { passthrough: { model: 'grok-4.7', reasoning: { effort: 'high' } } },
    });
    const partial = { passthrough: { model: 'grok-4.7' } };
    expect(
      (
        await provider.getRequestBody('hello', {
          prompt: { raw: 'hello', label: 'hello', config: partial },
          vars: {},
        })
      ).body,
    ).not.toHaveProperty('reasoning');

    const request = await provider.getRequestBody('hello', {
      prompt: { raw: 'hello', label: 'hello' },
      vars: {},
      test: { options: partial },
    });
    expect(request.body).not.toHaveProperty('reasoning');
  });

  it('validates effort against a passthrough Grok 4.3 model', async () => {
    const provider = new XAIResponsesProvider('grok-4.7', {
      config: { passthrough: { model: 'grok-4.3', reasoning: { effort: 'xhigh' } } },
    });
    await expect(provider.getRequestBody('hello')).rejects.toThrow(
      'grok-4.3 does not support reasoning.effort',
    );
  });

  it.each([
    ['grok-4.7', 'grok-4.3', 0.00375],
    ['grok-4.3', 'grok-4.7', 0.0088],
  ])(
    'prices the outgoing Responses model when %s is overridden by %s',
    async (configured, sent, cost) => {
      const provider = new XAIResponsesProvider(configured, {
        config: { apiKey: 'test-key', region: 'us', passthrough: { model: sent } },
      });
      const data = createMockResponseData(sent);
      mockFetchWithCache.mockResolvedValue({
        data: {
          ...data,
          usage: { input_tokens: 1_000, output_tokens: 1_000, total_tokens: 2_000 },
        },
        cached: false,
        status: 200,
        statusText: 'OK',
      });
      const result = await provider.callApi('hello');
      expect(JSON.parse(mockFetchWithCache.mock.calls[0][1].body).model).toBe(sent);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  it('rejects unsupported reasoning effort values for Grok 4.5 and its aliases', async () => {
    for (const modelName of ['grok-4.5', 'grok-4.5-latest', 'grok-build-latest']) {
      for (const effort of ['none', 'xhigh']) {
        const provider = new XAIResponsesProvider(modelName, {
          config: { passthrough: { reasoning: { effort } } },
        });

        await expect(provider.getRequestBody('hello')).rejects.toThrow(
          `xAI model ${modelName} does not support reasoning.effort with the supplied value`,
        );
      }
    }
  });

  it('renders templated Grok 4.5 reasoning effort before validation', async () => {
    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { reasoning: { effort: '{{effort}}' as any } },
    });

    const { body } = await provider.getRequestBody('hello', {
      prompt: { raw: 'hello', label: 'hello' },
      vars: { effort: 'high' },
    });

    expect(body.reasoning).toEqual({ effort: 'high' });
  });

  it('rejects unsupported templated Grok 4.5 reasoning effort after rendering', async () => {
    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { passthrough: { reasoning: { effort: '{{effort}}' } } },
    });

    await expect(
      provider.getRequestBody('hello', {
        prompt: { raw: 'hello', label: 'hello' },
        vars: { effort: 'none' },
      }),
    ).rejects.toThrow(
      'xAI model grok-4.5 does not support reasoning.effort with the supplied value',
    );
  });

  it('preserves broader reasoning effort values for models that support them', async () => {
    const grok43 = new XAIResponsesProvider('grok-4.3', {
      config: { reasoning: { effort: 'none' } },
    });
    const multiAgent = new XAIResponsesProvider('grok-4.20-multi-agent', {
      config: { reasoning: { effort: 'xhigh' } },
    });

    expect((await grok43.getRequestBody('hello')).body.reasoning).toEqual({ effort: 'none' });
    expect((await multiAgent.getRequestBody('hello')).body.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('honors env overrides for authentication and base URL', () => {
    const provider = new TestableXAIResponsesProvider('grok-4.3', {
      env: {
        XAI_API_KEY: 'env-key',
        XAI_API_BASE_URL: 'https://env.api.x.ai/v1',
      },
    });

    expect(provider.getResolvedApiKey()).toBe('env-key');
    expect(provider.getResolvedApiUrl()).toBe('https://env.api.x.ai/v1');
  });

  it('uses the exact billed xAI cost when the API returns cost ticks', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        id: 'resp_123',
        model: 'grok-4.3',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          cost_in_usd_ticks: 12_500_000_000,
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    expect(result.cost).toBe(1.25);
  });

  it.each(['default', 'priority'] as const)(
    'honors explicit custom cost overrides with reported ticks for %s processing',
    async (serviceTier) => {
      mockFetchWithCache.mockResolvedValueOnce({
        data: {
          ...createMockResponseData('grok-4.5'),
          service_tier: serviceTier,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 8 },
            cost_in_usd_ticks: 12_500_000_000,
          },
        },
        cached: false,
        status: 200,
        statusText: 'OK',
      });

      const provider = new XAIResponsesProvider('grok-4.5', {
        config: { apiKey: 'test-key', cost: 0.001, service_tier: 'priority' },
      });

      const result = await provider.callApi('hello');

      expect(result.cost).toBe(0.015);
    },
  );

  it('reports zero incremental cost for promptfoo-cached responses', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        ...createMockResponseData('grok-4.5'),
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          cost_in_usd_ticks: 12_500_000_000,
        },
      },
      cached: true,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    expect(result.cached).toBe(true);
    expect(result.cost).toBe(0);
  });

  it('reports billed cost for invalid prompt refusals', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        error: { code: 'invalid_prompt' },
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          cost_in_usd_ticks: 12_500_000_000,
        },
      },
      cached: false,
      status: 400,
      statusText: 'Bad Request',
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });
    const result = await provider.callApi('blocked prompt');

    expect(result).toMatchObject({
      isRefusal: true,
      cached: false,
      cost: 1.25,
      tokenUsage: { prompt: 10, completion: 5, total: 15 },
    });
  });

  it('applies confirmed priority pricing to invalid prompt refusals', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        error: { code: 'invalid_prompt' },
        service_tier: 'priority',
        usage: { input_tokens: 100_000, output_tokens: 100_000, total_tokens: 200_000 },
      },
      cached: false,
      status: 400,
      statusText: 'Bad Request',
    });
    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { apiKey: 'test-key', service_tier: 'priority' },
    });
    const result = await provider.callApi('blocked prompt');
    expect(result.isRefusal).toBe(true);
    expect(result.cost).toBeCloseTo(1.6, 10);
  });

  it('keeps invalid prompt refusals free when served from the cache', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        error: { code: 'invalid_prompt' },
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cost_in_usd_ticks: 1 },
      },
      cached: true,
      status: 400,
      statusText: 'Bad Request',
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });
    const result = await provider.callApi('blocked prompt');

    expect(result).toMatchObject({ isRefusal: true, cached: true, cost: 0 });
    expect(result.tokenUsage).toEqual({ cached: 15, total: 15 });
  });

  it.each([
    {
      name: 'xAI cache-read pricing',
      config: {},
      usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 8 } },
      cost: 0.0000166,
    },
    {
      name: 'the requested model override',
      config: { passthrough: { model: 'grok-4.5' } },
      usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 8 } },
      cost: 0.0000364,
    },
    {
      name: 'prompt pricing overrides instead of billed ticks',
      config: { inputCost: 0.002, outputCost: 0.003, cacheReadCost: 0.0005 },
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        input_tokens_details: { cached_tokens: 8 },
        cost_in_usd_ticks: 12_500_000_000,
      },
      cost: 0.023,
    },
    {
      name: 'input-only custom pricing without an output rate',
      config: { passthrough: { model: 'custom-model' }, inputCost: 0.002 },
      usage: { input_tokens: 10, output_tokens: 0, cost_in_usd_ticks: 12_500_000_000 },
      cost: 0.02,
    },
    {
      name: 'input-only usage',
      config: {},
      usage: { input_tokens: 10, output_tokens: 0, input_tokens_details: { cached_tokens: 8 } },
      cost: 0.0000041,
    },
    {
      name: 'reasoning-only output usage',
      config: {},
      usage: {
        input_tokens: 10,
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 5 },
      },
      cost: 0.000025,
    },
  ])('bills invalid prompt refusals using $name', async ({ config, usage, cost }) => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: { error: { code: 'invalid_prompt' }, usage },
      cached: false,
      status: 400,
      statusText: 'Bad Request',
    });
    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('local billing fixture', {
      prompt: { raw: 'local billing fixture', label: 'billing', config },
      vars: {},
    });

    expect(result.isRefusal).toBe(true);
    expect(result.cost).toBeCloseTo(cost, 10);
    const request = JSON.parse(mockFetchWithCache.mock.calls[0][1].body);
    expect(request.model).toBe(config.passthrough?.model ?? 'grok-4.3');
  });

  it.each([undefined, { input_tokens: 0, output_tokens: 0 }])(
    'leaves refusal cost unknown without billable usage (%j)',
    async (usage) => {
      mockFetchWithCache.mockResolvedValueOnce({
        data: { error: { code: 'invalid_prompt' }, usage },
        cached: false,
        status: 400,
        statusText: 'Bad Request',
      });
      const provider = new XAIResponsesProvider('grok-4.3', {
        config: { apiKey: 'test-key' },
      });

      const result = await provider.callApi('local billing fixture');

      expect(result.isRefusal).toBe(true);
      expect(result.cost).toBeUndefined();
    },
  );

  it('leaves cost unknown when neither usage ticks nor fallback token counts are available', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        ...createMockResponseData('unknown-model'),
        usage: undefined,
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('unknown-model', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    expect(result.cost).toBeUndefined();
  });

  it('uses fallback pricing for Grok 4.20 responses', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: createMockResponseData('grok-4.20'),
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.20', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    expect(result.cost).toBeCloseTo(0.000025, 8);
  });

  it('applies the confirmed priority premium to Responses fallback pricing', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        ...createMockResponseData('grok-4.5'),
        service_tier: 'priority',
        usage: {
          input_tokens: 100_000,
          output_tokens: 100_000,
          total_tokens: 200_000,
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.5', {
      config: { apiKey: 'test-key', service_tier: 'priority' },
    });

    const result = await provider.callApi('hello');

    expect(result.cost).toBeCloseTo(1.6, 10);
  });

  it('prefers billed cost ticks over calculated cost when reasoning tokens are present', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        ...createMockResponseData(),
        id: 'resp_124',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello with reasoning' }],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          output_tokens_details: {
            reasoning_tokens: 100,
          },
          cost_in_usd_ticks: 12_500_000_000,
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider(DEFAULT_TEST_MODEL, {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    expect(result.cost).toBe(1.25);
  });

  it('falls back to calculated xAI pricing when cost ticks are absent', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        id: 'resp_124',
        model: 'grok-4.3',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 18,
          output_tokens_details: {
            reasoning_tokens: 3,
          },
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    // output_tokens (5) already includes the 3 reasoning tokens, so they are
    // not billed twice: 10 input @ $1.25/M + 5 output @ $2.50/M.
    expect(result.cost).toBeCloseTo(0.000025, 8);
    expect(result.tokenUsage?.completionDetails?.reasoning).toBe(3);
  });

  it('applies cache-read pricing when cost ticks are absent', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        id: 'resp_cached',
        model: 'grok-4.3',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }],
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          input_tokens_details: {
            cached_tokens: 8,
          },
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    // 2 uncached input @ $1.25/M + 8 cached input @ $0.20/M + 5 output @ $2.50/M.
    expect(result.cost).toBeCloseTo(0.0000166, 10);
    expect(result.tokenUsage?.completionDetails?.cacheReadInputTokens).toBe(8);
  });

  it.each(['default', 'priority'] as const)(
    'honors explicit cache-read pricing overrides for %s processing',
    async (serviceTier) => {
      mockFetchWithCache.mockResolvedValueOnce({
        data: {
          id: 'resp_cached_override',
          model: 'grok-4.3',
          service_tier: serviceTier,
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'hello' }],
            },
          ],
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 8 },
          },
        },
        cached: false,
        status: 200,
        statusText: 'OK',
      });

      const provider = new XAIResponsesProvider('grok-4.3', {
        config: {
          apiKey: 'test-key',
          service_tier: 'priority',
          inputCost: 3e-6,
          outputCost: 15e-6,
          cacheReadCost: 0.75e-6,
        },
      });

      const result = await provider.callApi('hello');

      // 2 uncached input @ $3/M + 8 cached input @ $0.75/M + 5 output @ $15/M.
      expect(result.cost).toBeCloseTo(0.000087, 10);
    },
  );

  it('keeps fallback xAI pricing when input tokens are zero', async () => {
    mockFetchWithCache.mockResolvedValueOnce({
      data: {
        id: 'resp_zero_input',
        model: 'grok-4.3',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }],
          },
        ],
        usage: {
          input_tokens: 0,
          output_tokens: 5,
          total_tokens: 8,
          output_tokens_details: {
            reasoning_tokens: 3,
          },
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('hello');

    // 0 input @ $1.25/M + 5 output @ $2.50/M (output_tokens already includes
    // the 3 reasoning tokens, so reasoning is not added on top).
    expect(result.cost).toBeCloseTo(0.0000125, 10);
  });

  it('parses streamed Responses API events', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"hel"}',
          '',
          'data: {"type":"response.output_text.delta","delta":"lo"}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hello"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(mockFetchWithCache).not.toHaveBeenCalled();
    expect(mockFetchWithProxy).toHaveBeenCalledWith(
      'https://api.x.ai/v1/responses',
      expect.objectContaining({
        body: expect.stringContaining('"stream":true'),
      }),
    );
    expect(result.output).toBe('hello');
    expect(result.tokenUsage).toEqual({
      total: 15,
      prompt: 10,
      completion: 5,
      numRequests: 1,
    });
  });

  it('ignores malformed SSE events when later streamed output is valid', async () => {
    const sensitivePayload = 'not-json-secret-sentinel';
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"hel"}',
          '',
          `data: ${sensitivePayload}`,
          '',
          'data: {"type":"response.output_text.delta","delta":"lo"}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final from completed"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('final from completed');
    expect(logger.debug).toHaveBeenCalledWith('[xAI Responses] Ignoring malformed SSE payload', {
      dataLength: sensitivePayload.length,
    });
    expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain(sensitivePayload);
  });

  it('accumulates nested output_text deltas from streamed Responses API events', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","output_text":{"delta":"hel"}}',
          '',
          'data: {"type":"response.output_text.delta","output_text":{"delta":"lo"}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('hello');
  });

  it('ignores streamed reasoning summary deltas when rebuilding output text', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.reasoning_summary_text.delta","delta":"internal reasoning"}',
          '',
          'data: {"type":"response.output_text.delta","delta":"final answer"}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('final answer');
  });

  it('prefers streamed final-answer deltas over completed reasoning summaries', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.reasoning_summary_text.delta","delta":"internal reasoning"}',
          '',
          'data: {"type":"response.output_text.delta","delta":"final answer"}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"reasoning","summary":[{"text":"internal reasoning"}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final answer"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('final answer');
    expect(result.output).not.toContain('Reasoning:');
    expect(result.tokenUsage).toEqual({
      total: 15,
      prompt: 10,
      completion: 5,
      numRequests: 1,
    });
  });

  it('preserves encrypted reasoning output in raw streamed responses without exposing the summary', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"final answer"}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"reasoning","summary":[{"text":"internal reasoning"}],"encrypted_content":"opaque-payload"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final answer"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: {
        apiKey: 'test-key',
        stream: true,
        include: ['reasoning.encrypted_content'],
      },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('final answer');
    expect(result.output).not.toContain('Reasoning:');
    expect(result.output).not.toContain('internal reasoning');
    expect(result.raw?.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'reasoning',
          encrypted_content: 'opaque-payload',
        }),
      ]),
    );
  });

  it('uses the completed streamed response when malformed deltas would truncate fallback text', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"hel"}',
          '',
          'data: not-json',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hello"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('hello');
  });

  it('fails closed on a terminal SSE error after partial output', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"partial answer"}',
          '',
          'data: {"type":"error","error":{"code":"server_error","message":"capacity exhausted"}}',
          '',
        ].join('\n'),
      ),
    });
    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.error).toContain('xAI streaming response error (server_error)');
    expect(result.error).toContain('capacity exhausted');
    expect(result.output).toBeUndefined();
  });

  it('preserves completed-response annotations for streamed output text', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"final answer"}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final answer","annotations":[{"url":"https://example.com","title":"Example"}]}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.output).toBe('final answer');
    expect(result.metadata?.annotations).toEqual([
      { url: 'https://example.com', title: 'Example' },
    ]);
    expect(result.raw?.annotations).toEqual([{ url: 'https://example.com', title: 'Example' }]);
  });

  it('preserves non-message output items (web_search_call) in streamed completed responses', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(
        [
          'data: {"type":"response.output_text.delta","delta":"per docs, the answer is 42"}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_stream","model":"grok-4.3","output":[{"type":"web_search_call","id":"ws_1","status":"completed"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"per docs, the answer is 42","annotations":[{"url":"https://example.com","title":"Example"}]}]}],"usage":{"input_tokens":10,"output_tokens":7,"total_tokens":17}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      ),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: {
        apiKey: 'test-key',
        stream: true,
        tools: [{ type: 'web_search' }],
      },
    });

    const result = await provider.callApi('hello');

    // The processor renders web_search_call items into the output text; the
    // key signal is that the web_search_call survives streamed processing
    // rather than being silently dropped alongside the assistant message.
    expect(result.output).toContain('Web Search Call');
    expect(result.output).toContain('per docs, the answer is 42');
    expect(result.metadata?.annotations).toEqual([
      { url: 'https://example.com', title: 'Example' },
    ]);
  });

  it('returns an error when a streamed response has no output content', async () => {
    mockFetchWithProxy.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      body: createSSEStream(['data: not-json', '', 'data: [DONE]', ''].join('\n')),
    });

    const provider = new XAIResponsesProvider('grok-4.3', {
      config: { apiKey: 'test-key', stream: true },
    });

    const result = await provider.callApi('hello');

    expect(result.error).toBe(
      'xAI API error: xAI streaming response did not include output content\n\nIf this persists, verify your API key at https://x.ai/',
    );
  });
});
