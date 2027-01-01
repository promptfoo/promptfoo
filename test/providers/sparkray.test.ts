import { aroundEach, expect, it, vi } from 'vitest';
import { projectProviderResponse } from '../../src/evaluator/resultProcessing';
import { loadApiProvider } from '../../src/providers';
import { type SparkRayConfig, SparkRayTaskProvider } from '../../src/providers/sparkray';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createDeferred } from '../util/utils';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';

const http = mockHttp('SPARKRAY_');
aroundEach(withCompletedCache);

const imageModel = 'alibaba/z-image-turbo/text-to-image';
const imageId = `sparkray:${imageModel}`;
const videoModel = 'alibaba/wan-3.0/image-to-video';

const provider = (model = imageModel, config: SparkRayConfig = {}) =>
  new SparkRayTaskProvider(model, {
    env: { SPARKRAY_API_KEY: 'fixture' },
    config: { pollIntervalMs: 1, ...config },
  });

const prompt = { raw: 'A sunlit studio', label: 'scene' };

function quoteOk(amountUsd = '0.025', extra: Record<string, unknown> = {}) {
  return Response.json({
    code: 200,
    msg: 'success',
    data: { amountUsd, currency: 'USD', ...extra },
  });
}

function taskCreated(taskId = 'tsk_123', state = 'queued', estimatedCost = '0.025') {
  return Response.json({ taskId, model: imageModel, state, estimatedCost }, { status: 202 });
}

function taskRecord(overrides: Record<string, unknown> = {}) {
  return Response.json({
    taskId: 'tsk_123',
    model: imageModel,
    state: 'succeeded',
    cost: '0.025000000',
    settled: true,
    output: {
      images: [
        {
          key: 'outputs/tsk_123/0.png',
          url: 'https://files.sparkray.ai/outputs/tsk_123/0.png',
          mime: 'image/png',
          width: 1024,
          height: 1024,
        },
      ],
    },
    ...overrides,
  });
}

it('quotes, creates with Idempotency-Key and expectedCost, polls through review_pending, returns settled USD cost, and caches', async () => {
  http
    .mockResolvedValueOnce(quoteOk('0.025'))
    .mockResolvedValueOnce(taskCreated('tsk_001', 'queued', '0.025'))
    .mockResolvedValueOnce(
      taskRecord({ taskId: 'tsk_001', state: 'queued', errorCode: 'review_pending', output: null }),
    )
    .mockResolvedValueOnce(taskRecord({ taskId: 'tsk_001', state: 'running', output: null }))
    .mockResolvedValueOnce(taskRecord({ taskId: 'tsk_001', cost: '0.024500000', settled: true }));

  const api = await loadApiProvider(imageId, {
    env: { SPARKRAY_API_KEY: 'suite-key' },
    options: {
      env: { SPARKRAY_API_KEY: 'provider-key' },
      config: {
        pollIntervalMs: 1,
        cacheNamespace: 'acct-primary',
        input: { aspect_ratio: '16:9' },
      },
    },
  });

  const result = await api.callApi('A cedar cabin in mist');
  expect(http).toHaveBeenCalledTimes(5);

  const [quoteReq] = http.mock.calls[0];
  expect(quoteReq.method).toBe('POST');
  expect(quoteReq.url).toBe('https://api.sparkray.ai/api/v1/jobs/quote');
  expect(quoteReq.redirect).toBe('error');
  expect(quoteReq.headers.get('authorization')).toBe('Bearer provider-key');
  expect(await quoteReq.json()).toEqual({
    model: imageModel,
    input: { aspect_ratio: '16:9', prompt: 'A cedar cabin in mist' },
  });

  const [createReq] = http.mock.calls[1];
  expect(createReq.method).toBe('POST');
  expect(createReq.url).toBe('https://api.sparkray.ai/v1/tasks');
  expect(createReq.redirect).toBe('error');
  expect(createReq.headers.get('authorization')).toBe('Bearer provider-key');
  expect(createReq.headers.get('idempotency-key')).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  expect(await createReq.json()).toEqual({
    model: imageModel,
    input: { aspect_ratio: '16:9', prompt: 'A cedar cabin in mist' },
    expectedCost: '0.025',
  });

  const [pollReq] = http.mock.calls[2];
  expect(pollReq.method).toBe('GET');
  expect(pollReq.url).toBe('https://api.sparkray.ai/v1/tasks/tsk_001');
  expect(pollReq.redirect).toBe('error');
  expect(pollReq.headers.get('authorization')).toBe('Bearer provider-key');

  expect(result).toMatchObject({
    cached: false,
    output: 'https://files.sparkray.ai/outputs/tsk_123/0.png',
    raw: {
      images: [
        {
          key: 'outputs/tsk_123/0.png',
          url: 'https://files.sparkray.ai/outputs/tsk_123/0.png',
          mime: 'image/png',
          width: 1024,
          height: 1024,
        },
      ],
    },
    cost: 0.0245,
    metadata: {
      taskId: 'tsk_001',
      model: imageModel,
      state: 'succeeded',
      settled: true,
      quotedCostUsd: '0.025',
      worstCaseCostUsd: '0.025',
      files: [
        {
          key: 'outputs/tsk_123/0.png',
          url: 'https://files.sparkray.ai/outputs/tsk_123/0.png',
          mime: 'image/png',
          width: 1024,
          height: 1024,
        },
      ],
    },
  });
  expect(result.metadata).not.toHaveProperty('output');
  expect(result.latencyMs).toBeGreaterThanOrEqual(0);

  // Second identical call serves from cache without hitting the API.
  const cached = await api.callApi('A cedar cabin in mist');
  expect(cached).toMatchObject({
    cached: true,
    output: result.output,
    raw: result.raw,
    cost: 0.0245,
    metadata: result.metadata,
  });
  expect(http).toHaveBeenCalledTimes(5);
});

it('fails closed without creating a task when quoted amount or maxAmountUsd exceeds maxCostUsd', async () => {
  const api = provider(imageModel, { maxCostUsd: '0.05' });

  // amountUsd exceeds maxCostUsd by 1 nano-dollar
  http.mockResolvedValueOnce(quoteOk('0.050000001'));
  const overAmount = await api.callApi('Exact boundary test');
  expect(overAmount.error).toContain('$0.050000001');
  expect(overAmount.error).toContain('$0.05');
  expect(overAmount.metadata).toMatchObject({
    model: imageModel,
    quotedCostUsd: '0.050000001',
    worstCaseCostUsd: '0.050000001',
    maxCostUsd: '0.05',
  });
  expect(http).toHaveBeenCalledTimes(1);

  // amountUsd fits, but maxAmountUsd exceeds maxCostUsd
  http.mockResolvedValueOnce(quoteOk('0.04', { maxAmountUsd: '0.06' }));
  const overMax = await api.callApi('Worst-case ceiling test');
  expect(overMax.error).toContain('$0.06');
  expect(overMax.error).toContain('$0.05');
  expect(overMax.metadata).toMatchObject({
    quotedCostUsd: '0.04',
    worstCaseCostUsd: '0.06',
    maxCostUsd: '0.05',
  });
  expect(http).toHaveBeenCalledTimes(2);
});

it.each([
  ['HTTP 503 pricing unavailable', () => Response.json({ code: 503 }, { status: 503 })],
  ['non-200 envelope code', () => Response.json({ code: 400, msg: 'bad' })],
  ['missing amountUsd', () => Response.json({ code: 200, data: { currency: 'USD' } })],
  [
    'non-positive amountUsd',
    () => Response.json({ code: 200, data: { amountUsd: '0', currency: 'USD' } }),
  ],
  [
    'unsupported currency',
    () => Response.json({ code: 200, data: { amountUsd: '0.02', currency: 'EUR' } }),
  ],
  [
    'malformed maxAmountUsd',
    () => Response.json({ code: 200, data: { amountUsd: '0.02', maxAmountUsd: 'NaN' } }),
  ],
  ['non-JSON body', () => new Response('not-json', { status: 200 })],
] as const)(
  'fails closed without creating a task on unusable quote: %s',
  async (_label, makeRes) => {
    http.mockResolvedValueOnce(makeRes());
    const result = await withFetchRetryContext(0, () => provider().callApi('A red fox'));
    expect(result.error).toMatch(/SparkRay/);
    expect(http).toHaveBeenCalledTimes(1);
  },
);

it('skips quoting when quoteFirst is false and omits expectedCost', async () => {
  http.mockResolvedValueOnce(taskCreated('tsk_noquote')).mockResolvedValueOnce(
    taskRecord({
      taskId: 'tsk_noquote',
      output: {
        videos: ['https://files.sparkray.ai/outputs/tsk_noquote/video.mp4'],
      },
      cost: '0.45',
    }),
  );

  const api = provider(videoModel, {
    quoteFirst: false,
    input: { duration: 5 },
  });
  const result = await api.callApi('Ocean waves at dusk', {
    vars: {},
    prompt: { ...prompt, config: { input: { resolution: '720p' } } },
  });

  expect(http).toHaveBeenCalledTimes(2);
  const [createReq] = http.mock.calls[0];
  expect(createReq.url).toBe('https://api.sparkray.ai/v1/tasks');
  expect(await createReq.json()).toEqual({
    model: videoModel,
    input: { duration: 5, resolution: '720p', prompt: 'Ocean waves at dusk' },
  });
  expect(result).toMatchObject({
    cached: false,
    output: 'https://files.sparkray.ai/outputs/tsk_noquote/video.mp4',
    cost: 0.45,
  });
});

it('supports custom promptField, text output, and multiple output URLs', async () => {
  http
    .mockResolvedValueOnce(quoteOk('0.01'))
    .mockResolvedValueOnce(taskCreated('tsk_txt'))
    .mockResolvedValueOnce(
      taskRecord({
        taskId: 'tsk_txt',
        output: { transcript: 'Flight 208 now boarding.' },
        cost: '0.01',
      }),
    );

  const tts = provider('alibaba/qwen-3-tts/text-to-speech', { promptField: 'text' });
  const textResult = await tts.callApi('Hello world');
  expect(await http.mock.calls[0][0].json()).toEqual({
    model: 'alibaba/qwen-3-tts/text-to-speech',
    input: { text: 'Hello world' },
  });
  expect(textResult.output).toBe('Flight 208 now boarding.');

  http
    .mockResolvedValueOnce(quoteOk('0.04'))
    .mockResolvedValueOnce(taskCreated('tsk_multi'))
    .mockResolvedValueOnce(
      taskRecord({
        taskId: 'tsk_multi',
        output: {
          resultUrls: ['https://files.sparkray.ai/a.png', 'https://files.sparkray.ai/b.png'],
        },
        cost: '0.04',
      }),
    );
  const multiResult = await provider().callApi('Two variants');
  expect(multiResult.output).toBe(
    'https://files.sparkray.ai/a.png\nhttps://files.sparkray.ai/b.png',
  );
});

it('bypasses cache for bustCache, private/signed inputs, webhookUrl, and expired output URLs', async () => {
  const queueFresh = (taskId: string, expiresAt?: string) => {
    http
      .mockResolvedValueOnce(quoteOk('0.02'))
      .mockResolvedValueOnce(taskCreated(taskId))
      .mockResolvedValueOnce(
        taskRecord({
          taskId,
          output: {
            images: [
              {
                url: `https://files.sparkray.ai/${taskId}.png`,
                ...(expiresAt ? { expiresAt } : {}),
              },
            ],
          },
        }),
      );
  };

  // Private sparkray:// asset URI bypasses cache
  const privateApi = provider(videoModel, {
    cacheNamespace: 'acct-test',
    input: { image_url: 'sparkray://a/asset_123' },
  });
  queueFresh('tsk_priv_1');
  queueFresh('tsk_priv_2');
  expect((await privateApi.callApi('Animate')).cached).toBe(false);
  expect((await privateApi.callApi('Animate')).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(6);

  // Signed URL with query string bypasses cache
  const signedApi = provider(videoModel, {
    cacheNamespace: 'acct-test',
    input: { image_url: 'https://cdn.example.com/img.png?sig=secret' },
  });
  queueFresh('tsk_sig_1');
  queueFresh('tsk_sig_2');
  expect((await signedApi.callApi('Animate')).cached).toBe(false);
  expect((await signedApi.callApi('Animate')).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(12);

  // Webhook URL bypasses cache
  const webhookApi = provider(imageModel, {
    cacheNamespace: 'acct-test',
    webhookUrl: 'https://hooks.example.com/sparkray',
  });
  queueFresh('tsk_wh_1');
  queueFresh('tsk_wh_2');
  expect((await webhookApi.callApi('Webhook run')).cached).toBe(false);
  expect((await webhookApi.callApi('Webhook run')).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(18);

  // bustCache bypasses cache read and write
  const publicApi = provider(imageModel, { cacheNamespace: 'acct-test' });
  queueFresh('tsk_bust_1');
  queueFresh('tsk_bust_2');
  expect(
    (await publicApi.callApi('Fresh prompt', { vars: {}, prompt, bustCache: true })).cached,
  ).toBe(false);
  expect((await publicApi.callApi('Fresh prompt')).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(24);

  // Expired signed output URL in cache triggers refresh
  queueFresh('tsk_exp_1', '2020-01-01T00:00:00Z');
  queueFresh('tsk_exp_2', '2099-01-01T00:00:00Z');
  const first = await publicApi.callApi('Expiring asset');
  expect(first.output).toBe('https://files.sparkray.ai/tsk_exp_1.png');
  const refreshed = await publicApi.callApi('Expiring asset');
  expect(refreshed.cached).toBe(false);
  expect(refreshed.output).toBe('https://files.sparkray.ai/tsk_exp_2.png');
  const cachedAfterRefresh = await publicApi.callApi('Expiring asset');
  expect(cachedAfterRefresh.cached).toBe(true);
  expect(cachedAfterRefresh.output).toBe('https://files.sparkray.ai/tsk_exp_2.png');
});

it('bypasses cache for camel-case credential fields and secret values', async () => {
  const queueFresh = (taskId: string) => {
    http
      .mockResolvedValueOnce(quoteOk('0.02'))
      .mockResolvedValueOnce(taskCreated(taskId))
      .mockResolvedValueOnce(
        taskRecord({
          taskId,
          output: { images: [{ url: `https://files.sparkray.ai/${taskId}.png` }] },
        }),
      );
  };

  const credentialInputs: Record<string, unknown>[] = [
    { accessToken: 'tok_alpha_123' },
    { authToken: 'tok_beta_456' },
    { clientSecret: 'sec_gamma_789' },
    { nested: { customApiKey: 'key_delta_000' } },
  ];
  for (const input of credentialInputs) {
    const api = provider(imageModel, { cacheNamespace: 'acct-test', input });
    queueFresh('tsk_cred_1');
    queueFresh('tsk_cred_2');
    expect((await api.callApi('Credential input test')).cached).toBe(false);
    expect((await api.callApi('Credential input test')).cached).toBe(false);
  }
  expect(http).toHaveBeenCalledTimes(24);
});

it('bypasses cache for credentials embedded in URL paths', async () => {
  const queueFresh = (taskId: string) => {
    http
      .mockResolvedValueOnce(quoteOk('0.02'))
      .mockResolvedValueOnce(taskCreated(taskId))
      .mockResolvedValueOnce(
        taskRecord({
          taskId,
          output: { images: [{ url: `https://files.sparkray.ai/${taskId}.png` }] },
        }),
      );
  };

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123';
  const pathCredentialUrls = [
    'https://cdn.example.com/token/tenant-credential/frame.png',
    `https://cdn.example.com/assets/${jwt}/frame.png`,
  ];
  for (const imageUrl of pathCredentialUrls) {
    const api = provider(videoModel, {
      cacheNamespace: 'acct-test',
      input: { image_url: imageUrl },
    });
    queueFresh('tsk_path_1');
    queueFresh('tsk_path_2');
    expect((await api.callApi('Path credential test')).cached).toBe(false);
    expect((await api.callApi('Path credential test')).cached).toBe(false);
  }
  expect(http).toHaveBeenCalledTimes(12);
});

it('reports missing keys before evaluation and respects apiKeyEnvar', async () => {
  const api = await loadApiProvider(imageId);
  expect(checkProviderApiKeys([api]).get('SPARKRAY_API_KEY')).toEqual([imageId]);
  await expect(api.callApi('Hello')).rejects.toThrow('SPARKRAY_API_KEY');

  const alternate = new SparkRayTaskProvider(imageModel, {
    env: { SPARKRAY_API_KEY: 'do-not-use' },
    config: { apiKeyEnvar: 'SPARKRAY_ALT_KEY' },
  });
  expect(checkProviderApiKeys([alternate]).get('SPARKRAY_ALT_KEY')).toEqual([imageId]);
  await expect(alternate.callApi('Hello')).rejects.toThrow('SPARKRAY_ALT_KEY');
  expect(http).not.toHaveBeenCalled();
});

it.each([
  ['  ', {}],
  ['Hello', { model: 'other/model' }],
  ['Hello', { maxCostUsd: 0 }],
  ['Hello', { maxCostUsd: -1 }],
  ['Hello', { maxCostUsd: '1e-4' }],
  ['Hello', { maxCostUsd: '0.05', quoteFirst: false }],
  ['Hello', { maxCostUsd: '0.05', quoteFirst: '' }],
  ['Hello', { maxCostUsd: '0.05', quoteFirst: 0 }],
  ['Hello', { quoteFirst: '' }],
  ['Hello', { quoteFirst: 0 }],
  ['Hello', { quoteFirst: 'true' }],
  ['Hello', { pollIntervalMs: 0 }],
  ['Hello', { pollIntervalMs: 60_001 }],
  ['Hello', { timeoutMs: 0 }],
  ['Hello', { apiBaseUrl: 'http://api.sparkray.ai' }],
  ['Hello', { apiBaseUrl: 'http://127.example.com' }],
  ['Hello', { apiBaseUrl: 'https://user:pass@api.sparkray.ai' }],
  ['Hello', { apiBaseUrl: 'https://api.sparkray.ai?x=1' }],
  ['Hello', { webhookUrl: 'http://hooks.example.com/cb' }],
  ['Hello', { webhookUrl: 'https://localhost/cb' }],
  ['Hello', { promptField: ' ' }],
  ['Hello', { input: ['not-an-object'] }],
] as const)('rejects invalid requests before billing: %j %j', async (text, config) => {
  const api = await loadApiProvider(imageId, {
    options: { config: { ...(config as Record<string, unknown>), apiKey: 'test' } },
  });
  expect((await api.callApi(text)).error).toMatch(/SparkRay/);
  expect(http).not.toHaveBeenCalled();
});

it('keeps credentials, signed URLs and private inputs out of provider JSON', () => {
  const api = provider(imageModel, {
    apiKey: 'private-key',
    webhookUrl: 'https://example.org/token/private-webhook',
    apiBaseUrl: 'https://example.org/token/private-proxy',
    input: { image: 'https://example.org/?sig=private-image' },
    maxCostUsd: '0.10',
  });
  const serialized = JSON.stringify(api);
  expect(serialized).not.toMatch(/fixture|private/);
  expect(JSON.parse(serialized)).toMatchObject({
    model: imageModel,
    config: { maxCostUsd: '0.10' },
  });
});

it('preserves an explicit empty key even with a scoped credential', async () => {
  await expect(provider(imageModel, { apiKey: '' }).callApi('Hi')).rejects.toThrow(
    'SPARKRAY_API_KEY',
  );
  expect(http).not.toHaveBeenCalled();
});

it.each([
  { apiBaseUrl: 'https://other.example/v1' },
  { maxCostUsd: '1.01' },
  { maxCostUsd: undefined, quoteFirst: false },
])(
  'blocks prompt overrides that redirect authentication or raise spending limits: %j',
  async (config) => {
    const api = provider(imageModel, { maxCostUsd: 1 });
    const result = await api.callApi('Render', { vars: {}, prompt: { ...prompt, config } });
    expect(result.error).toMatch(/apiBaseUrl|maxCostUsd/);
    expect(http).not.toHaveBeenCalled();
  },
);

it('normalizes SPARKRAY_API_BASE_URL with trailing /v1 and supports loopback HTTP', async () => {
  http
    .mockResolvedValueOnce(quoteOk('0.01'))
    .mockResolvedValueOnce(taskCreated('tsk_local'))
    .mockResolvedValueOnce(taskRecord({ taskId: 'tsk_local' }));

  const api = new SparkRayTaskProvider(imageModel, {
    env: {
      SPARKRAY_API_KEY: 'fixture',
      SPARKRAY_API_BASE_URL: 'http://127.0.0.1:8787/v1/',
    },
    config: { pollIntervalMs: 1 },
  });
  const result = await api.callApi('Local server check');
  expect(result.error).toBeUndefined();
  expect(http.mock.calls[0][0].url).toBe('http://127.0.0.1:8787/api/v1/jobs/quote');
  expect(http.mock.calls[1][0].url).toBe('http://127.0.0.1:8787/v1/tasks');
  expect(http.mock.calls[2][0].url).toBe('http://127.0.0.1:8787/v1/tasks/tsk_local');
});

it('reports terminal task failure, HTTP 409 price change, and poll timeout without echoing secrets', async () => {
  // HTTP 409 on create when expectedCost was sent
  http
    .mockResolvedValueOnce(quoteOk('0.02'))
    .mockResolvedValueOnce(
      Response.json({ error: { message: 'secret prompt text' } }, { status: 409 }),
    );
  const priceChanged = await provider().callApi('Secret prompt text');
  expect(priceChanged.error).toBe(
    'SparkRay task creation failed (HTTP 409): quoted price may have changed.',
  );
  expect(priceChanged.error).not.toContain('Secret prompt');

  // Terminal failed task
  http
    .mockResolvedValueOnce(quoteOk('0.02'))
    .mockResolvedValueOnce(taskCreated('tsk_fail'))
    .mockResolvedValueOnce(
      taskRecord({
        taskId: 'tsk_fail',
        state: 'failed',
        cost: '0',
        settled: true,
        errorCode: 'generation_failed',
        errorMessage: 'do not echo secret prompt',
        output: null,
      }),
    );
  const failed = await provider().callApi('Another prompt');
  expect(failed).toMatchObject({
    error: 'SparkRay task tsk_fail failed (generation_failed).',
    cost: 0,
    metadata: {
      taskId: 'tsk_fail',
      model: imageModel,
      state: 'failed',
      settled: true,
      errorCode: 'generation_failed',
    },
  });
  expect(failed.error).not.toContain('do not echo');

  // Poll timeout using fake timers for deterministic execution
  vi.useFakeTimers();
  try {
    const firstPollDone = createDeferred<void>();
    http
      .mockResolvedValueOnce(quoteOk('0.02'))
      .mockResolvedValueOnce(taskCreated('tsk_slow'))
      .mockImplementationOnce(async () => {
        firstPollDone.resolve();
        return taskRecord({ taskId: 'tsk_slow', state: 'running', output: null });
      })
      .mockImplementation(async () =>
        taskRecord({ taskId: 'tsk_slow', state: 'running', output: null }),
      );
    const pending = provider(imageModel, { pollIntervalMs: 1_000, timeoutMs: 2_500 }).callApi(
      'Slow task',
    );
    await firstPollDone.promise;
    await vi.advanceTimersByTimeAsync(2_500);
    const timedOut = await pending;
    expect(timedOut.error).toBe('SparkRay task tsk_slow timed out after 2500ms.');
    expect(timedOut.metadata).toMatchObject({
      taskId: 'tsk_slow',
      model: imageModel,
      state: 'running',
      rateLimitRetryable: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it('enforces the overall deadline before creating a billable task when quote retry exceeds timeoutMs', async () => {
  vi.useFakeTimers();
  try {
    http.mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'retry-after': '1' } }));
    const pending = withFetchRetryContext(1, () =>
      provider(imageModel, { timeoutMs: 100 }).callApi('Quote exceeds deadline'),
    );
    await vi.advanceTimersByTimeAsync(100);
    const timedOut = await pending;
    expect(timedOut).toEqual({ error: 'SparkRay task request timed out.' });
    expect(http).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('vetoes whole-call rate-limit retries once a task has been accepted', async () => {
  http
    .mockResolvedValueOnce(quoteOk('0.02'))
    .mockResolvedValueOnce(taskCreated('tsk_accepted'))
    .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'retry-after': '3' } }));

  const limited = await withFetchRetryContext(0, () => provider().callApi('Poll rate limit'));
  expect(limited.error).toMatch(/HTTP 429/);
  expect(limited.metadata).toMatchObject({
    taskId: 'tsk_accepted',
    model: imageModel,
    state: 'queued',
    rateLimitKind: 'rate_limit',
    rateLimitRetryable: false,
    http: { status: 429 },
  });
});

it('preserves structured rate limit metadata and sanitizes transport errors', async () => {
  http.mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'retry-after': '3' } }));
  const limited = await withFetchRetryContext(0, () => provider().callApi('Rate limit test'));
  expect(limited.error).toMatch(/HTTP 429/);
  expect(limited.metadata).toMatchObject({ rateLimitKind: 'rate_limit', http: { status: 429 } });

  http.mockRejectedValueOnce(new Error('Invalid header: Bearer secret-key-123'));
  const sanitized = await withFetchRetryContext(0, () => provider().callApi('Secret test'));
  expect(sanitized).toEqual({ error: 'SparkRay task request failed.' });

  http.mockRejectedValueOnce(new Error('Request timed out after 5000 ms'));
  const timeoutErr = await withFetchRetryContext(0, () => provider().callApi('Timeout test'));
  expect(timeoutErr).toEqual({ error: 'SparkRay task request timed out.' });
});

it('forwards cancellation during HTTP requests and poll waits', async () => {
  const controller = new AbortController();
  const pending = holdRequest(http);
  const result = provider().callApi('Abort during quote', undefined, {
    abortSignal: controller.signal,
  });
  const signal = await pending.started;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal.aborted).toBe(true);

  // Abort while sleeping between polls using fake timers
  vi.useFakeTimers();
  try {
    const pollAbort = new AbortController();
    const firstPollDone = createDeferred<void>();
    http
      .mockResolvedValueOnce(quoteOk('0.02'))
      .mockResolvedValueOnce(taskCreated('tsk_wait_abort'))
      .mockImplementationOnce(async () => {
        firstPollDone.resolve();
        return taskRecord({ taskId: 'tsk_wait_abort', state: 'running', output: null });
      });
    const waiting = provider(imageModel, { pollIntervalMs: 5_000, timeoutMs: 30_000 }).callApi(
      'Abort during sleep',
      undefined,
      { abortSignal: pollAbort.signal },
    );
    const expectation = expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await firstPollDone.promise;
    await vi.advanceTimersByTimeAsync(10);
    pollAbort.abort();
    await expectation;
  } finally {
    vi.useRealTimers();
  }
});

it('keeps raw task output out of metadata so response-output stripping removes generated text', async () => {
  const transcript = 'Confidential customer transcript line 42';
  http
    .mockResolvedValueOnce(quoteOk('0.01'))
    .mockResolvedValueOnce(taskCreated('tsk_transcript', 'queued', '0.01'))
    .mockResolvedValueOnce(
      taskRecord({
        taskId: 'tsk_transcript',
        cost: '0.010000000',
        output: { text: transcript },
      }),
    );

  const result = await provider().callApi('Transcribe clip');
  expect(result.output).toBe(transcript);
  expect(result.raw).toEqual({ text: transcript });
  expect(result.metadata).not.toHaveProperty('output');

  const stripped = projectProviderResponse(result, {
    stripMetadata: false,
    stripOutput: true,
  });
  expect(stripped?.output).toBe('[output stripped]');
  expect(stripped?.raw).toBeUndefined();
  expect(JSON.stringify(stripped)).not.toContain(transcript);
});

it('bypasses response cache when apiBaseUrl contains credential-bearing path segments', async () => {
  const api = provider(imageModel, {
    cacheNamespace: 'acct-test',
    apiBaseUrl: 'https://gateway.example.com/token/tenant-credential',
  });

  http
    .mockResolvedValueOnce(quoteOk('0.02'))
    .mockResolvedValueOnce(taskCreated('tsk_cred_1', 'queued', '0.02'))
    .mockResolvedValueOnce(taskRecord({ taskId: 'tsk_cred_1', cost: '0.020000000' }))
    .mockResolvedValueOnce(quoteOk('0.02'))
    .mockResolvedValueOnce(taskCreated('tsk_cred_2', 'queued', '0.02'))
    .mockResolvedValueOnce(taskRecord({ taskId: 'tsk_cred_2', cost: '0.020000000' }));

  const first = await api.callApi('Render glass teapot');
  const second = await api.callApi('Render glass teapot');

  expect(first.cached).toBe(false);
  expect(second.cached).toBe(false);
  expect(first.metadata?.taskId).toBe('tsk_cred_1');
  expect(second.metadata?.taskId).toBe('tsk_cred_2');
  expect(http).toHaveBeenCalledTimes(6);
});

it('bypasses cache without a non-secret cacheNamespace and partitions entries across accounts', async () => {
  const queueTask = (taskId: string, cost = '0.020000000') => {
    http
      .mockResolvedValueOnce(quoteOk('0.02'))
      .mockResolvedValueOnce(taskCreated(taskId, 'queued', '0.02'))
      .mockResolvedValueOnce(
        taskRecord({
          taskId,
          cost,
          output: { images: [{ url: `https://files.sparkray.ai/${taskId}.png` }] },
        }),
      );
  };

  // Without cacheNamespace, two accounts with different API keys never share cached outputs.
  const accountA = new SparkRayTaskProvider(imageModel, {
    env: { SPARKRAY_API_KEY: 'acct-a-key' },
    config: { pollIntervalMs: 1 },
  });
  const accountB = new SparkRayTaskProvider(imageModel, {
    env: { SPARKRAY_API_KEY: 'acct-b-key' },
    config: { pollIntervalMs: 1 },
  });

  queueTask('tsk_acct_a', '0.021000000');
  queueTask('tsk_acct_b', '0.022000000');
  const resA = await accountA.callApi('Shared prompt');
  const resB = await accountB.callApi('Shared prompt');
  expect(resA.cached).toBe(false);
  expect(resB.cached).toBe(false);
  expect(resA.metadata?.taskId).toBe('tsk_acct_a');
  expect(resB.metadata?.taskId).toBe('tsk_acct_b');
  expect(resB.output).toBe('https://files.sparkray.ai/tsk_acct_b.png');

  // With distinct non-secret cacheNamespace values, each account caches independently.
  const scopedA = new SparkRayTaskProvider(imageModel, {
    env: { SPARKRAY_API_KEY: 'acct-a-key' },
    config: { pollIntervalMs: 1, cacheNamespace: 'workspace-alpha' },
  });
  const scopedB = new SparkRayTaskProvider(imageModel, {
    env: { SPARKRAY_API_KEY: 'acct-b-key' },
    config: { pollIntervalMs: 1, cacheNamespace: 'workspace-beta' },
  });

  queueTask('tsk_scoped_a');
  queueTask('tsk_scoped_b');
  const firstScopedA = await scopedA.callApi('Scoped prompt');
  const firstScopedB = await scopedB.callApi('Scoped prompt');
  const cachedScopedA = await scopedA.callApi('Scoped prompt');
  expect(firstScopedA.cached).toBe(false);
  expect(firstScopedB.cached).toBe(false);
  expect(cachedScopedA.cached).toBe(true);
  expect(cachedScopedA.metadata?.taskId).toBe('tsk_scoped_a');
  expect(firstScopedB.metadata?.taskId).toBe('tsk_scoped_b');

  // Secret-like cacheNamespace or one matching the API key bypasses caching.
  const secretNs = new SparkRayTaskProvider(imageModel, {
    env: { SPARKRAY_API_KEY: 'acct-c-key' },
    config: { pollIntervalMs: 1, cacheNamespace: 'acct-c-key' },
  });
  queueTask('tsk_secret_ns_1');
  queueTask('tsk_secret_ns_2');
  expect((await secretNs.callApi('Secret namespace')).cached).toBe(false);
  expect((await secretNs.callApi('Secret namespace')).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(18);
});
