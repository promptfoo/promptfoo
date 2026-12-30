import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { TrueFoundryEmbeddingProvider, TrueFoundryProvider } from '../../src/providers/truefoundry';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { createChatCompletion } from '../factories/literalFixtures';
import { createDeferred, mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const http = mockHttp('TRUEFOUNDRY_');
const request = () => http.mock.lastCall![0];
const gateway = 'https://llm-gateway.truefoundry.com';
const embeddingResponse = {
  data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
  usage: { prompt_tokens: 5, total_tokens: 5 },
};
const metadata = { user_id: 'test-user', custom_key: 'value' };
const loggingConfig = { enabled: true };

function reply(body: unknown, status = 200) {
  http.mockResolvedValueOnce(
    Response.json(body, { status, statusText: status === 400 ? 'Bad Request' : '' }),
  );
}

aroundEach(withCompletedCache);
beforeEach(() => mockProcessEnv({ TRUEFOUNDRY_API_KEY: 'test-key', OPENAI_API_KEY: 'other-key' }));

it.each([
  ['chat', TrueFoundryProvider],
  ['embedding', TrueFoundryEmbeddingProvider],
] as const)(
  'redacts the key from %s serialization while retaining gateway settings',
  (_, Provider) => {
    const provider = new Provider('account/model', {
      config: { apiKey: 'private-token', metadata, loggingConfig },
    });
    const json = provider.toJSON();
    expect(json).toMatchObject({
      provider: 'truefoundry',
      model: 'account/model',
      config: { metadata, loggingConfig },
    });
    expect(JSON.stringify(json)).not.toContain('private-token');
  },
);

describe('TrueFoundry chat', () => {
  it.each([
    ['openai/gpt-5-nano', 'max_completion_tokens'],
    ['openai/o1-preview', 'max_completion_tokens'],
    ['o1-mini', 'max_completion_tokens'],
    ['anthropic/claude-sonnet-4', 'max_tokens'],
    ['vertex-ai/gemini-2.5-pro', 'max_tokens'],
  ])('sends the appropriate token budget for %s', async (model, field) => {
    reply(createChatCompletion());
    await new TrueFoundryProvider(model, { config: { [field]: 200 } }).callApi('hello');
    const { max_tokens, max_completion_tokens } = await request().json();
    expect({ max_tokens, max_completion_tokens }).toEqual({ [field]: 200 });
  });

  it('routes legacy chat IDs to the gateway and replays the response without another charge', async () => {
    reply(createChatCompletion('answer', 10, 4, 6));
    const loaded = await loadApiProvider('truefoundry:openai/gpt-4', {
      options: { config: { metadata } },
    });
    expect(loaded.id()).toBe('truefoundry:openai/gpt-4');
    const fresh = await loaded.callApi('hello');
    expect(fresh).toMatchObject({
      output: 'answer',
      cached: false,
      cost: expect.closeTo(0.00048, 10),
      tokenUsage: { prompt: 4, completion: 6, total: 10, numRequests: 1 },
      guardrails: { flagged: false },
    });
    expect(fresh.latencyMs).toBeGreaterThanOrEqual(0);
    const cached = await loaded.callApi('hello');
    expect(cached).toMatchObject({
      output: 'answer',
      cached: true,
      cost: 0,
      guardrails: { flagged: false },
    });
    expect(cached.tokenUsage).toEqual({ total: 10, cached: 10 });
    expect(cached.latencyMs).toBeGreaterThanOrEqual(0);
    expect(http).toHaveBeenCalledOnce();
    const { url, method, headers } = request();
    expect(url).toBe(gateway + '/chat/completions');
    expect(method).toBe('POST');
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('X-TFY-METADATA')).toBe(JSON.stringify(metadata));
    expect(headers.has('X-TFY-LOGGING-CONFIG')).toBe(false);
    expect(await request().json()).toEqual({
      model: 'openai/gpt-4',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 1024,
      temperature: 0,
    });
  });

  it.each([
    { model: 'openai-main/gpt-4o' },
    { model: 'production-east/gpt-4o', openaiAccountNames: ['production-east'] },
    { model: 'openai-main/gpt-4o-mini', passthrough: { model: 'openai-main/gpt-4o' } },
  ])('bills the effective GPT-4o model for $model', async ({ model, ...config }) => {
    reply(createChatCompletion('answer', 10, 4, 6));
    const result = await new TrueFoundryProvider(model, { config }).callApi('hello');
    expect((await request().json()).model).toBe(config.passthrough?.model ?? model);
    expect(result.cost).toBeCloseTo(0.00007, 10);
  });

  it.each([
    { model: 'vendor/gpt-4' },
    { model: 'vendor/openai/gpt-4' },
    { model: 'vendor/openai-main/gpt-4' },
    { model: 'production-east/gpt-4' },
    { model: 'openai-prod/gpt-4' },
    { model: 'openai-main/production-east/gpt-4', override: true },
    { model: 'vendor/production-east/gpt-4', override: true },
  ])(
    'keeps pricing unknown for an unrecognized or nested account $model',
    async ({ model, override }) => {
      reply(createChatCompletion('answer'));
      const provider = override
        ? new TrueFoundryProvider('openai-main/gpt-4o', {
            config: { openaiAccountNames: ['production-east'], passthrough: { model } },
          })
        : new TrueFoundryProvider(model);
      const result = await provider.callApi('hello');
      expect((await request().json()).model).toBe(model);
      expect(result.output).toBe('answer');
      expect(result.cost).toBeUndefined();
    },
  );

  it('sends both gateway headers and keeps MCP options in the body', async () => {
    const mcp_servers = [{ integration_fqn: 'tenant/tools', tools: [{ name: 'read' }] }];
    reply(createChatCompletion());
    await new TrueFoundryProvider('openai/gpt-4', {
      config: { metadata, loggingConfig, mcp_servers, iteration_limit: 0 },
    }).callApi('hello');
    const { headers } = request();
    expect(headers.get('X-TFY-METADATA')).toBe(JSON.stringify(metadata));
    expect(headers.get('X-TFY-LOGGING-CONFIG')).toBe(JSON.stringify(loggingConfig));
    const body = await request().json();
    expect(body).toMatchObject({ mcp_servers, iteration_limit: 0 });
    expect(body).not.toHaveProperty('metadata');
    expect(body).not.toHaveProperty('loggingConfig');
  });
});

describe('TrueFoundry guardrails', () => {
  const blocked =
    "azure-foundry error: Response content blocked by label 'MultiSeverity_HateSpeechScore'.";
  const timeout =
    'Unable to determine whether the response was filtered because the content filtering system timed out';
  const input = { flaggedInput: true, flaggedOutput: false };
  const output = { flaggedInput: false, flaggedOutput: true };
  function chat() {
    return withFetchRetryContext(0, () => new TrueFoundryProvider('openai/gpt-4').callApi('hello'));
  }

  it.each([
    [
      'gateway input check',
      {
        error: { message: 'Guardrail violation detected', type: 'guardrail_checks_failed' },
        guardrail_checks: { llm_input_guardrails: [{ name: 'safety/prompt-injection' }] },
      },
      input,
    ],
    [
      'filtered output with no guardrail code',
      { error: { message: 'Output content is filtered for this input.' } },
      output,
    ],
    [
      'structured Azure prompt filter',
      { error: { message: 'The response was filtered.', code: 'content_filter', param: 'prompt' } },
      input,
    ],
    [
      'proxied Azure label',
      {
        status: 'failure',
        message: blocked,
        error: { message: blocked, type: 'APIError', code: '400' },
        error_origin_level: 'api_error',
        provider: 'azure-foundry',
      },
      output,
    ],
    [
      'ambiguous content filter',
      { error: { message: 'Safety policy rejected request', code: 'content_filter' } },
      {},
    ],
    [
      'nested policy violation',
      {
        error: {
          message: 'Safety policy rejected request',
          innererror: { code: 'ResponsibleAIPolicyViolation' },
        },
      },
      {},
    ],
    [
      'structured block alongside a filter timeout',
      {
        error: {
          message: timeout,
          code: 'content_filter_error',
          content_filter_results: { hate: { filtered: true, severity: 'high' } },
        },
      },
      output,
    ],
  ] as const)('returns a refusal for a %s', async (_, payload, direction) => {
    reply(payload, 400);
    const result = await chat();
    expect(result.error).toBeUndefined();
    expect(result.isRefusal).toBe(true);
    expect(result.output).toBe(payload.error.message);
    expect(result.guardrails).toEqual({
      flagged: true,
      reason: payload.error.message,
      ...direction,
    });
    expect(result.metadata?.http).toMatchObject({ status: 400, statusText: 'Bad Request' });
  });

  it.each([
    [undefined, output],
    [{ llm_input_guardrails: [], input_guardrails: [{ name: 'safety' }] }, input],
    ...[
      [{ result: true }, { result: false }],
      [{ result: 'passed' }, { result: 'failed' }],
      [{ verdict: true, data: { score: 0.98 } }, { data: { verdict: false } }],
      [
        { result: false, verdict: true },
        { result: true, verdict: false },
      ],
      [
        { result: false, data: { verdict: true } },
        { result: true, data: { verdict: false } },
      ],
    ].map(
      ([pass, fail]) => [{ input_guardrails: [pass], output_guardrails: [fail] }, output] as const,
    ),
  ] as const)(
    'uses checks %j before the blocked subject in the wrapper',
    async (checks, direction) => {
      const message = checks
        ? 'Guardrail violation'
        : 'Output blocked because it repeated the input';
      reply({ error: { type: 'guardrail_checks_failed' }, message, guardrail_checks: checks }, 400);
      const result = await chat();
      expect(result.output).toBe(message);
      expect(result.guardrails).toEqual({ flagged: true, reason: message, ...direction });
    },
  );

  it('preserves API errors when a wrapper quotes blocked prompt text', async () => {
    reply(
      {
        error: { type: 'invalid_request_error', code: 'invalid_value' },
        message: 'Unexpected field value: "input blocked"',
      },
      400,
    );
    const result = await chat();
    expect(result.error).toContain('400 Bad Request');
    expect(result.guardrails).toBeUndefined();
  });

  it.each([
    { message: timeout, code: 'content_filter_error' },
    { message: timeout, code: '400', innererror: { code: 'content_filter_error' } },
    {
      message:
        "Unable to determine whether response content blocked by label 'MultiSeverity_HateSpeechScore' because the content filtering system timed out",
      code: 'content_filter_error',
    },
    {
      message:
        'Content management policy check did not complete because the content filtering system timed out',
      code: 'content_filter_error',
    },
    {
      message:
        'Responsible AI policy check did not complete because the content filtering system timed out',
      code: 'content_filter_error',
    },
    { message: 'API Error', type: 'invalid_request_error' },
  ])('preserves an API failure ($message, $code)', async (error) => {
    reply({ error }, 400);
    const result = await chat();
    expect(result.error).toContain('400 Bad Request');
    expect(result.error).toContain(error.message);
    expect(result.error).toContain(error.type ?? 'content_filter_error');
    expect(result.guardrails).toBeUndefined();
    expect(result.isRefusal).toBeUndefined();
  });

  it.each([
    [403, 'Cannot access content management policy'],
    [429, 'Rate limit exceeded'],
  ] as const)('preserves HTTP %s as an API error', async (status, message) => {
    reply({ error: { message } }, status);
    const result = await chat();
    expect(result.error).toContain(String(status));
    expect(result.error).toContain(message);
    expect(result.isRefusal).toBeUndefined();
  });
});

describe('TrueFoundry embeddings', () => {
  it.each([
    { model: 'openai/text-embedding-3-large' },
    { model: 'openai-main/text-embedding-3-large' },
    { model: 'production-east/text-embedding-3-large', openaiAccountNames: ['production-east'] },
  ])(
    'routes and bills the inferred embedding model $model',
    async ({ model, openaiAccountNames }) => {
      reply(embeddingResponse);
      const provider = await loadApiProvider('truefoundry:' + model, {
        options: { config: { openaiAccountNames } },
      });
      expect(provider.id()).toBe('truefoundry:' + model);
      const result = await provider.callEmbeddingApi!('hello');
      expect(result).toMatchObject({
        embedding: [0.1, 0.2, 0.3],
        cached: false,
        cost: expect.closeTo(0.00000065, 12),
        tokenUsage: { total: 5, prompt: 5, completion: 0, numRequests: 1 },
      });
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      const { url, method, headers } = request();
      expect(url).toBe(gateway + '/embeddings');
      expect(method).toBe('POST');
      expect(await request().json()).toEqual({ input: 'hello', model });
      expect(headers.get('authorization')).toBe('Bearer test-key');
      expect(headers.get('content-type')).toBe('application/json');
    },
  );

  it('keeps pricing unknown when an embedding override targets a different vendor', async () => {
    reply(embeddingResponse);
    const model = 'vendor/text-embedding-3-large';
    const provider = new TrueFoundryEmbeddingProvider('openai-main/text-embedding-3-large', {
      config: { passthrough: { model } },
    });
    const result = await provider.callEmbeddingApi('hello');
    expect((await request().json()).model).toBe(model);
    expect(result).toMatchObject({ embedding: [0.1, 0.2, 0.3] });
    expect(result.cost).toBeUndefined();
  });

  it('keeps generated headers out of serialized config after concurrent embedding requests', async () => {
    const provider = new TrueFoundryEmbeddingProvider('openai/text-embedding-3-large', {
      config: { headers: { 'X-Custom': 'original' }, metadata },
    });
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    let count = 0;
    http.mockImplementation(async () => {
      if (++count === 2) {
        started.resolve();
      }
      await release.promise;
      return Response.json(embeddingResponse);
    });
    const pending = Promise.all([
      provider.callEmbeddingApi('first'),
      provider.callEmbeddingApi('second'),
    ]);
    try {
      await started.promise;
      expect(provider.config.headers).toEqual({ 'X-Custom': 'original' });
    } finally {
      release.resolve();
    }
    const results = await pending;
    for (const result of results) {
      expect(result).toMatchObject({ embedding: [0.1, 0.2, 0.3] });
    }
    expect(http).toHaveBeenCalledTimes(2);
    for (const [req] of http.mock.calls) {
      expect(req.headers.get('X-Custom')).toBe('original');
      expect(req.headers.get('X-TFY-METADATA')).toBe(JSON.stringify(metadata));
    }
    expect(provider.toJSON().config.headers).toEqual({ 'X-Custom': 'original' });
  });
});

describe('TrueFoundry task overrides', () => {
  it.each([
    'cohere-main/embed-english-v3.0',
    'tenant/vector-index:stable',
    'provider:model:version',
  ])('sends %s to the tenant embedding endpoint', async (model) => {
    reply(embeddingResponse);
    const provider = await loadApiProvider('truefoundry:' + model, {
      options: {
        config: {
          task: 'embedding',
          apiBaseUrl: 'https://tenant.example/gateway',
          metadata,
          loggingConfig,
          passthrough: { input_type: 'search_query' },
        },
      },
      env: { TRUEFOUNDRY_API_KEY: 'scoped-key' },
    });
    expect(provider.id()).toBe('truefoundry:' + model);
    const result = await provider.callEmbeddingApi!('hello');
    expect(result).toMatchObject({
      embedding: [0.1, 0.2, 0.3],
      tokenUsage: { prompt: 5, total: 5, numRequests: 1 },
    });
    const { url, headers } = request();
    expect(url).toBe('https://tenant.example/gateway/embeddings');
    expect(await request().json()).toEqual({ input: 'hello', model, input_type: 'search_query' });
    expect(headers.get('authorization')).toBe('Bearer scoped-key');
    expect(headers.get('X-TFY-METADATA')).toBe(JSON.stringify(metadata));
    expect(headers.get('X-TFY-LOGGING-CONFIG')).toBe(JSON.stringify(loggingConfig));
  });

  it('selects chat despite an embedding namespace', async () => {
    reply(createChatCompletion());
    const provider = await loadApiProvider('truefoundry:embedding-team/chat-alias:stable', {
      options: {
        config: {
          task: 'chat',
          loggingConfig,
          apiBaseUrl: 'https://tenant.example/gateway',
          temperature: 0.8,
        },
      },
    });
    expect((await provider.callApi('hello')).output).toBe('Test output');
    const { url, headers } = request();
    expect(headers.get('X-TFY-LOGGING-CONFIG')).toBe(JSON.stringify(loggingConfig));
    expect(headers.has('X-TFY-METADATA')).toBe(false);
    const body = await request().json();
    expect(url).toBe('https://tenant.example/gateway/chat/completions');
    expect(body.model).toBe('embedding-team/chat-alias:stable');
    expect(body.temperature).toBe(0.8);
    expect(body).not.toHaveProperty('task');
  });

  it('surfaces deployment errors for explicit embedding aliases', async () => {
    reply({ error: { message: 'Unknown deployment' } }, 400);
    const provider = await loadApiProvider('truefoundry:tenant/vector-index', {
      options: { config: { task: 'embedding' } },
    });
    const result = await provider.callEmbeddingApi!('hello');
    expect(result.error).toContain('400 Bad Request');
    expect(result.error).toContain('Unknown deployment');
    expect(result).not.toHaveProperty('embedding');
  });

  it.each(['', 'embeddings', 'image', null, false])('rejects unsupported task %j', async (task) => {
    await expect(
      loadApiProvider('truefoundry:tenant/model', { options: { config: { task } } }),
    ).rejects.toThrow('TrueFoundry config.task must be "chat" or "embedding"');
    expect(http).not.toHaveBeenCalled();
  });
});
