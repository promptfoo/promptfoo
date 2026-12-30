import { context as otelContext, propagation, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import {
  afterAll,
  afterEach,
  aroundEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { getCache, withCacheEnabled } from '../../src/cache';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../src/envOverrides';
import { loadApiProvider } from '../../src/providers/index';
import { VercelAiEmbeddingProvider, VercelAiProvider } from '../../src/providers/vercel';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import * as peers from '../../src/util/optionalPackage';
import { scheduledCalls } from '../scheduler/scheduledCalls';
import { createDeferred } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

import type { VercelAiConfig } from '../../src/providers/vercel';

const model = 'fixture/model';
const baseUrl = 'https://gateway.example.test/v3/ai';
const prompt = 'private-prompt';
const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const structured = { responseSchema: schema };
const streaming = { streaming: true };
const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
const context = { vars: {}, prompt: { raw: prompt, label: 'test' }, traceparent };
const usage = (completion = 3) => ({
  inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: completion, text: completion, reasoning: 0 },
});
const tokenUsage = { prompt: 7, completion: 3, total: 10, numRequests: 1 };
const vector = [0.25, 0.5];
const embedReply = () => Response.json({ embeddings: [vector], usage: { tokens: 5 } });
const send = mockHttp('VERCEL_');
const request = () => send.mock.lastCall![0];

function provider(config: VercelAiConfig = {}) {
  return new VercelAiProvider(model, { config: { maxRetries: 0, ...config } });
}

function reply(
  text = 'Ready',
  unified = 'stop',
  raw?: string,
  completion?: number,
  providerMetadata?: object,
) {
  return Response.json({
    content: text ? [{ type: 'text', text }] : [],
    finishReason: { unified, raw },
    usage: usage(completion),
    providerMetadata,
    warnings: [],
  });
}

function deltas(text: string) {
  return [
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: text },
    { type: 'text-end', id: 'text' },
  ];
}

function frame(part: unknown) {
  return 'data: ' + JSON.stringify(part) + '\n\n';
}

const streamHeaders = { 'content-type': 'text/event-stream' };
function stream(parts: unknown[], unified = 'stop', providerMetadata?: object) {
  const body = [
    { type: 'stream-start', warnings: [] },
    ...parts,
    { type: 'finish', finishReason: { unified }, usage: usage(), providerMetadata },
  ];
  return new Response(body.map(frame).join(''), { headers: streamHeaders });
}

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor({ exporter });
const tracing = new TracerProvider({ spanProcessors: [processor] });
const traceId = '0123456789abcdef0123456789abcdef';
const parentId = '0123456789abcdef';

async function expectPrivateSpans(id: string) {
  await tracing.forceFlush();
  const spans = exporter.getFinishedSpans();
  const root = spans.find((span) => span.parentSpanContext?.spanId === parentId);
  expect(root?.spanContext().traceId).toBe(traceId);
  expect(root?.attributes['ai.telemetry.functionId']).toBe(id);
  expect(JSON.stringify(spans.map((span) => span.attributes))).not.toMatch(
    /private-prompt|private-answer|private-reasoning|0\.25,0\.5/,
  );
}

aroundEach(withCompletedCache);
beforeAll(() => registerTracerProvider(tracing));
afterAll(() => tracing.shutdown());

const oidc = 'fixture.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.signature';
beforeEach(() => {
  vi.stubEnv('AI_GATEWAY_API_KEY', 'default-key');
  vi.stubEnv('VERCEL_AI_GATEWAY_BASE_URL', baseUrl);
  vi.stubEnv('VERCEL_OIDC_TOKEN', oidc);
  exporter.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Vercel requests', () => {
  it('returns the gateway initialization diagnostic', async () => {
    vi.spyOn(peers, 'loadOptionalPackage').mockReturnValueOnce({
      createGateway() {
        throw new Error('Invalid gateway configuration');
      },
    });
    expect(await provider().callApi(prompt)).toEqual({
      error: 'API call error: Invalid gateway configuration',
    });
  });

  it('returns a retryable gateway error immediately with zero retries', async () => {
    send
      .mockResolvedValueOnce(
        Response.json(
          { error: { type: 'rate_limit_exceeded', message: 'Gateway overloaded' } },
          { status: 429, headers: { 'retry-after-ms': '1' } },
        ),
      )
      .mockResolvedValueOnce(reply());
    const p = provider({ maxRetries: 0 });
    expect((await p.callApi(prompt)).error).toContain('Gateway overloaded');
    expect(send).toHaveBeenCalledOnce();
    expect((await p.callApi(prompt)).output).toBe('Ready');
  });

  it('sends conversation roles and sampling options to the configured model', async () => {
    const messages = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: prompt },
    ];
    const settings = {
      temperature: 0,
      topP: 0.9,
      topK: 40,
      frequencyPenalty: 0.1,
      presencePenalty: 0.2,
      stopSequences: ['\n'],
    };
    const p = await loadApiProvider('vercel:' + model, {
      options: { config: { ...settings, maxTokens: 500 } },
    });
    expect(p.id()).toBe('vercel:' + model);
    send.mockResolvedValueOnce(reply('private-answer', 'tool-calls'));
    expect(await p.callApi(JSON.stringify(messages), context)).toEqual({
      output: 'private-answer',
      finishReason: 'tool_calls',
      tokenUsage,
    });
    const { url, headers } = request();
    expect(url).toBe(baseUrl + '/language-model');
    expect(headers.get('ai-language-model-id')).toBe(model);
    expect(await request().clone().json()).not.toHaveProperty('providerOptions');
    expect(await request().json()).toMatchObject({
      ...settings,
      maxOutputTokens: 500,
      prompt: [messages[0], { role: 'user', content: [{ type: 'text', text: prompt }] }],
    });
    await expectPrivateSpans('vercel:' + model);
  });

  it('joins streamed text in order, omitting reasoning and preserving usage', async () => {
    send.mockResolvedValueOnce(
      stream([
        ...deltas('private-'),
        { type: 'reasoning-start', id: 'thought' },
        { type: 'reasoning-delta', id: 'thought', delta: 'private-reasoning' },
        { type: 'reasoning-end', id: 'thought' },
        ...deltas('answer'),
      ]),
    );
    const result = await provider({ ...streaming, temperature: 0.5, maxTokens: 12 }).callApi(
      prompt,
      context,
    );
    expect(result).toEqual({ output: 'private-answer', tokenUsage, finishReason: 'stop' });
    const { headers } = request();
    expect(headers.get('ai-language-model-streaming')).toBe('true');
    expect(await request().clone().json()).not.toHaveProperty('providerOptions');
    expect(await request().json()).toMatchObject({
      prompt: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.5,
      maxOutputTokens: 12,
    });
    await expectPrivateSpans('vercel:' + model);
  });

  it('prefers a strict schema to streaming and reads normalized Anthropic tool output', async () => {
    send.mockResolvedValueOnce(reply('{"answer":"private-answer"}', 'stop', 'tool_use'));
    const p = new VercelAiProvider('anthropic/fixture', {
      id: 'custom-name',
      config: { ...structured, ...streaming, maxTokens: 48 },
    });
    const result = { output: { answer: 'private-answer' }, finishReason: 'stop', tokenUsage };
    expect(await p.callApi(prompt, context)).toEqual(result);
    await expectPrivateSpans('custom-name');
    const { headers } = request();
    expect(headers.get('ai-language-model-streaming')).toBe('false');
    expect(await request().json()).toMatchObject({
      maxOutputTokens: 48,
      responseFormat: { type: 'json', schema: { ...schema, additionalProperties: false } },
    });
    expect(await p.callApi(prompt)).toEqual({ ...result, cached: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it('sends an explicit open schema', async () => {
    const responseSchema = { ...schema, additionalProperties: true };
    send.mockResolvedValueOnce(reply('{"answer":"hello","extra":1}'));
    expect((await provider({ responseSchema }).callApi(prompt)).output).toEqual({
      answer: 'hello',
      extra: 1,
    });
    expect((await request().json()).responseFormat.schema).toEqual(responseSchema);
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('loads the embedding route and replays the vector with its usage', async () => {
    const p = (await loadApiProvider('vercel:embedding:' + model)) as VercelAiEmbeddingProvider;
    expect(p.id()).toBe('vercel:embedding:' + model);
    expect((await p.callApi(prompt)).error).toContain('callEmbeddingApi');
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(embedReply());
    const result = { embedding: vector, tokenUsage: { total: 5 } };
    expect(await p.callEmbeddingApi(prompt, context)).toEqual(result);
    await expectPrivateSpans('vercel:embedding:' + model);
    const { url, headers } = request();
    expect(url).toBe(baseUrl + '/embedding-model');
    expect(headers.get('ai-model-id')).toBe(model);
    expect((await request().json()).values).toEqual([prompt]);
    expect(await p.callEmbeddingApi(prompt)).toEqual({ ...result, cached: true });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('finish reasons', () => {
  it.each([
    [{}, '', 'Content filtered by provider'],
    [{}, 'Declined', 'Declined'],
    [streaming, '', 'Content filtered by provider'],
    [streaming, 'Declined', 'Declined'],
    [structured, '', 'Content filtered by provider'],
    [structured, 'Declined', 'Declined'],
  ] as const)('flags a filtered %j reply containing %j', async (config, text, output) => {
    send.mockResolvedValueOnce(
      config === streaming ? stream(deltas(text), 'content-filter') : reply(text, 'content-filter'),
    );
    expect(await provider(config).callApi(prompt)).toEqual({
      output,
      finishReason: 'content_filter',
      tokenUsage,
      isRefusal: true,
      guardrails: { flagged: true },
    });
  });

  it.each([
    ['', 'length', 'length', /no output generated/i],
    ['{"answer":', 'length', 'length', /parse the response/i],
    ['{"answer":"partial"}', 'tool-calls', 'tool_calls', /no output generated/i],
  ] as const)(
    'returns a structured error for %j ending with %s and retries the prompt',
    async (text, reason, finishReason, diagnostic) => {
      send
        .mockResolvedValueOnce(
          reply(text, reason, undefined, undefined, { gateway: { cost: '0.012' } }),
        )
        .mockResolvedValueOnce(reply('{"answer":"Fresh"}'));
      const p = provider(structured);
      expect(await p.callApi(prompt)).toEqual({
        error: expect.stringMatching(diagnostic),
        cost: 0.012,
        tokenUsage,
        finishReason,
      });
      expect((await p.callApi(prompt)).output).toEqual({ answer: 'Fresh' });
    },
  );
});

describe('SDK telemetry', () => {
  it.each([
    ['active only', traceparent],
    ['matching', traceparent],
    ['unrelated', '00-abcdef0123456789abcdef0123456789-abcdef0123456789-01'],
  ])('uses the active child if its trace matches (%s)', async (kind, currentParent) => {
    const current = propagation.extract(otelContext.active(), { traceparent: currentParent });
    const child = trace.getTracer('test').startSpan('child', undefined, current);
    send.mockResolvedValueOnce(reply());
    try {
      await otelContext.with(trace.setSpan(current, child), () =>
        provider().callApi(prompt, kind === 'active only' ? undefined : context),
      );
      await tracing.forceFlush();
      const root = exporter.getFinishedSpans().find((span) => span.name === 'ai.generateText');
      expect(root?.parentSpanContext?.spanId).toBe(
        kind === 'unrelated' ? parentId : child.spanContext().spanId,
      );
    } finally {
      child.end();
    }
  });

  it.each(['Stream failed', undefined, null, false])(
    'drains an in-band error %s and retains the first diagnostic',
    async (error) => {
      send.mockResolvedValueOnce(
        stream(
          [...deltas('Partial'), { type: 'error', error }, { type: 'error', error: 'Later error' }],
          'error',
        ),
      );
      const p = provider(streaming);
      expect(await p.callApi(prompt, context)).toEqual({ error: 'API call error: ' + error });
      await tracing.forceFlush();
      const spans = exporter.getFinishedSpans();
      const outer = spans.find((span) => span.name === 'ai.streamText');
      const inner = spans.find((span) => span.name === 'ai.streamText.doStream');
      expect(outer?.parentSpanContext?.spanId).toBe(parentId);
      expect(inner?.parentSpanContext?.spanId).toBe(outer!.spanContext().spanId);

      send.mockResolvedValueOnce(stream(deltas('Fresh')));
      expect((await p.callApi(prompt)).output).toBe('Fresh');
    },
  );
});

describe('cancellation', () => {
  it('rejects an already cancelled call before a cached answer is read', async () => {
    const p = provider();
    send.mockResolvedValueOnce(reply());
    expect((await p.callApi(prompt)).output).toBe('Ready');
    const read = vi.spyOn(getCache(), 'get');
    expect(await p.callApi(prompt, undefined, { abortSignal: AbortSignal.abort() })).toEqual({
      error: 'Request aborted',
    });
    expect(send).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['text', {}],
    ['structured', structured],
    ['stream', streaming],
  ] as const)(
    'retains a fulfilled %s reply when cancellation arrives during SDK telemetry',
    async (mode, config) => {
      const caller = new AbortController();
      const reason = new Error('cancelled');
      // Cancel after the SDK has finished processing the reply, before promptfoo publishes it.
      vi.spyOn(processor, 'onEnd').mockImplementation((span) => {
        if (span.parentSpanContext?.spanId === parentId) {
          caller.abort(reason);
        }
      });
      send.mockResolvedValueOnce(
        config === streaming ? stream(deltas('Late')) : reply('{"answer":"Late"}'),
      );
      const write = vi.spyOn(getCache(), 'set');
      expect(
        await provider(config).callApi(prompt, context, { abortSignal: caller.signal }),
      ).toEqual({
        output:
          mode === 'text'
            ? '{"answer":"Late"}'
            : mode === 'structured'
              ? { answer: 'Late' }
              : 'Late',
        cost: undefined,
        finishReason: 'stop',
        tokenUsage,
      });
      expect(request().signal.reason).toBe(reason);
      expect(write).toHaveBeenCalledOnce();
    },
  );

  it('forwards the embedding abort reason and rejects with it', async () => {
    const caller = new AbortController();
    const reason = new Error('embedding cancelled');
    let forwarded: unknown;
    send.mockImplementationOnce(async ({ signal }) => {
      caller.abort(reason);
      forwarded = signal.reason;
      throw reason;
    });
    const p = new VercelAiEmbeddingProvider(model);
    const write = vi.spyOn(getCache(), 'set');
    expect(p.supportsEmbeddingCancellation).toBe(true);
    await expect(
      p.callEmbeddingApi(prompt, undefined, { abortSignal: caller.signal }),
    ).rejects.toBe(reason);
    expect(forwarded).toBe(reason);
    expect(write).not.toHaveBeenCalled();
  });

  it('aborts an embedding at its provider deadline with an uncancelled caller', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const caller = new AbortController();
    const started = createDeferred<AbortSignal>();
    send.mockImplementationOnce(({ signal }) => {
      started.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const write = vi.spyOn(getCache(), 'set');
    const p = new VercelAiEmbeddingProvider(model, { config: { timeout: 100, maxRetries: 0 } });
    const pending = p.callEmbeddingApi(prompt, undefined, { abortSignal: caller.signal });
    const signal = await started.promise;
    await vi.advanceTimersByTimeAsync(99);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(await pending).toEqual({ error: 'Request timed out after 100ms' });
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['caller abort', 'timeout'])(
    'preserves a completed structured refusal during %s',
    async (stop) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const caller = new AbortController();
      send.mockImplementationOnce(async () => {
        if (stop === 'caller abort') {
          caller.abort();
        } else {
          vi.advanceTimersByTime(100);
        }
        return reply('Declined', 'content-filter');
      });
      const p = provider({ ...structured, timeout: 100 });
      const write = vi.spyOn(getCache(), 'set');
      expect(await p.callApi(prompt, undefined, { abortSignal: caller.signal })).toEqual({
        output: 'Declined',
        cost: undefined,
        finishReason: 'content_filter',
        isRefusal: true,
        guardrails: { flagged: true },
        tokenUsage,
      });
      expect(write).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['timeout', 'caller abort'])(
    'retains the original stream error while stopping its held-open drain on %s',
    async (stop) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const caller = new AbortController();
      const reading = createDeferred<AbortSignal>();
      send.mockImplementationOnce(async ({ signal }) => {
        const body = new ReadableStream(
          {
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(frame({ type: 'error', error: 'Stream failed' })),
              );
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
            pull() {
              reading.resolve(signal);
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { headers: streamHeaders });
      });
      const p = provider({ ...streaming, timeout: 100 });
      const write = vi.spyOn(getCache(), 'set');
      const pending = p.callApi(prompt, undefined, { abortSignal: caller.signal });
      const signal = await reading.promise;
      await vi.advanceTimersByTimeAsync(99);
      expect(signal.aborted).toBe(false);
      if (stop === 'caller abort') {
        caller.abort();
      } else {
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(signal.aborted).toBe(true);
      expect(await pending).toEqual({
        error: 'API call error: Stream failed',
      });
      expect(write).not.toHaveBeenCalled();
    },
  );
});

describe('scheduled streams', () => {
  const { invoke } = scheduledCalls();

  it('recovers a rate limit from an established Vercel stream', async () => {
    send
      .mockResolvedValueOnce(
        stream([...deltas('Partial'), { type: 'error', error: 'Rate limit exceeded' }], 'error'),
      )
      .mockResolvedValueOnce(stream(deltas('recovered')));
    // scheduledCalls advances the clock by ten minutes while retries run.
    const result = await invoke(provider({ ...streaming, maxRetries: 1, timeout: 15 * 60_000 }));
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('recovered');
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('generation cache', () => {
  it.each([
    ['tool-calls', { output: '', finishReason: 'tool_calls' }],
    [
      'content-filter',
      {
        output: 'Content filtered by provider',
        finishReason: 'content_filter',
        isRefusal: true,
        guardrails: { flagged: true },
      },
    ],
  ] as const)('normalizes a saved %s reply', async (finishReason, expected) => {
    vi.spyOn(getCache(), 'get').mockResolvedValueOnce(
      JSON.stringify({ finishReason, output: '', tokenUsage }),
    );
    expect(await provider().callApi(prompt)).toEqual({ ...expected, tokenUsage, cached: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('retries saved and fresh partial replies ending in an error', async () => {
    vi.spyOn(getCache(), 'get').mockResolvedValueOnce(
      JSON.stringify({ output: 'Old', finishReason: 'error' }),
    );
    const write = vi.spyOn(getCache(), 'set');
    send.mockResolvedValueOnce(reply('Partial', 'error')).mockResolvedValueOnce(reply());
    const p = provider();
    expect((await p.callApi(prompt)).finishReason).toBe('error');
    expect(write).not.toHaveBeenCalled();
    expect((await p.callApi(prompt)).output).toBe('Ready');
    expect((await p.callApi(prompt)).cached).toBe(true);
  });

  it('bypasses uncapped entries, shares capped results across traces and honors bustCache', async () => {
    const key =
      'vercel:fixture/model:66dab383c61060b0301d3774d959f13a43ff2b121d9c9336262d8739ef2fb1ea';
    await getCache().set(
      key,
      JSON.stringify({ output: 'Old uncapped response', tokenUsage: { total: 99 } }),
    );
    const p = new VercelAiProvider(model, {
      config: { apiKey: 'fixture-key', baseUrl: 'https://example.invalid/ai', maxTokens: 1 },
    });
    const prompt = 'cache migration fixture';
    send
      .mockResolvedValueOnce(reply('Fresh', 'length', undefined, 1))
      .mockResolvedValueOnce(reply('Updated'));
    const fresh = {
      output: 'Fresh',
      finishReason: 'length',
      tokenUsage: { prompt: 7, completion: 1, total: 8, numRequests: 1 },
    };
    expect(await p.callApi(prompt)).toEqual(fresh);
    expect((await request().json()).maxOutputTokens).toBe(1);
    expect(await p.callApi(prompt, context)).toEqual({ ...fresh, cached: true });
    expect((await p.callApi(prompt, { ...context, bustCache: true })).output).toBe('Updated');
  });
});

describe.each(['generation', 'embedding'])('gateway credentials for %s', (mode) => {
  const call = (config?: VercelAiConfig, env = {}) =>
    mode === 'generation'
      ? new VercelAiProvider(model, { config, env }).callApi(prompt)
      : new VercelAiEmbeddingProvider(model, { config, env }).callEmbeddingApi(prompt);
  const authorization = () => request().headers.get('authorization');
  beforeEach(() => {
    send.mockImplementation(async () => (mode === 'generation' ? reply() : embedReply()));
  });

  it('separates tenants, hosts and rotated keys while sharing equivalent headers and credentials', async () => {
    const write = vi.spyOn(getCache(), 'set');
    const secret = 'private-key';
    const alias = 'CUSTOM_GATEWAY_KEY';
    vi.stubEnv(alias, 'other-key');
    const first = {
      apiKey: secret,
      apiKeyEnvar: alias,
      baseUrl: 'https://private-host.example/ai',
      headers: { 'X-Tenant': 'private-one', 'X-Region': 'east' },
    };
    for (const config of [
      first,
      { ...first, headers: { ...first.headers, 'X-Tenant': 'private-two' } },
      { ...first, baseUrl: 'https://private-new.example/ai' },
    ]) {
      const result = await call(config);
      expect(result.error).toBeUndefined();
      expect(result.cached).toBeUndefined();
      const { url, headers } = request();
      expect(url.startsWith(config.baseUrl + '/')).toBe(true);
      expect(headers.get('x-tenant')).toBe(config.headers['X-Tenant']);
      expect(authorization()).toBe('Bearer ' + secret);
    }
    const equivalent = {
      baseUrl: first.baseUrl,
      apiKeyEnvar: alias,
      headers: { 'x-region': 'east', 'x-tenant': 'private-one' },
    };
    vi.stubEnv(alias, secret);
    expect((await call(equivalent)).cached).toBe(true);
    vi.stubEnv(alias, 'private-rotated');
    expect((await call(equivalent)).cached).toBeUndefined();
    expect(authorization()).toBe('Bearer private-rotated');
    expect(write).toHaveBeenCalledTimes(4);
    expect(write.mock.calls.map(([key]) => key).join()).not.toContain('private');
  });

  it('pins ambient credentials throughout a cache miss and reuses the rotated account', async () => {
    vi.stubEnv('VERCEL_AI_GATEWAY_BASE_URL', undefined);
    vi.spyOn(getCache(), 'get').mockImplementationOnce(async () => {
      vi.stubEnv('AI_GATEWAY_API_KEY', 'rotated');
      return undefined;
    });
    expect((await call()).error).toBeUndefined();
    expect(new URL(request().url).origin).toBe('https://ai-gateway.vercel.sh');
    expect(authorization()).toBe('Bearer default-key');
    await call();
    expect(authorization()).toBe('Bearer rotated');
    expect((await call({ apiKey: undefined })).cached).toBe(true);
    vi.stubEnv('MISSING_GATEWAY_KEY', undefined);
    expect(
      (await call({ apiKeyEnvar: 'MISSING_GATEWAY_KEY' }, { VERCEL_AI_GATEWAY_API_KEY: 'unused' }))
        .cached,
    ).toBe(true);
    const scoped = await call({}, { VERCEL_AI_GATEWAY_API_KEY: 'scoped' });
    expect(scoped.error).toBeUndefined();
    expect(authorization()).toBe('Bearer scoped');
    expect((await call({ apiKey: 'scoped' })).cached).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('sends OIDC requests without caching across identities', async () => {
    const read = vi.spyOn(getCache(), 'get');
    const write = vi.spyOn(getCache(), 'set');
    for (const [token, ambient, env] of [
      [oidc, undefined, {}],
      [oidc + '2', 'other-key', { VERCEL_AI_GATEWAY_API_KEY: '' }],
    ] as const) {
      vi.stubEnv('AI_GATEWAY_API_KEY', ambient);
      vi.stubEnv('VERCEL_OIDC_TOKEN', token);
      expect((await call({}, env)).error).toBeUndefined();
      expect(authorization()).toBe('Bearer ' + token);
    }
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});

it.each([
  [undefined, 'registered-key'],
  ['explicit-key', 'explicit-key'],
  ['', oidc],
])(
  'resolves registered gateway credentials with explicit override %j',
  async (explicit, expected) => {
    const previous = getEnvOverridesProvider();
    setEnvOverridesProvider(
      (layer) =>
        layer === 'provider' ? { AI_GATEWAY_API_KEY: 'registered-key' } : previous?.(layer),
      { providerLayer: true },
    );
    onTestFinished(() => setEnvOverridesProvider(previous));
    const p = await loadApiProvider('vercel:' + model, {
      env: { VERCEL_AI_GATEWAY_API_KEY: 'suite-key' },
      options: { env: { VERCEL_AI_GATEWAY_API_KEY: explicit } },
    });
    send.mockResolvedValueOnce(reply());
    expect((await p.callApi(prompt)).error).toBeUndefined();
    expect(request().headers.get('authorization')).toBe('Bearer ' + expected);
  },
);

it.each(['text', 'stream', 'embedding'])(
  'returns the %s gateway diagnostic and clears the timer without caching it',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    send.mockResolvedValueOnce(
      Response.json(
        { error: { type: 'invalid_request_error', message: 'Invalid request fixture' } },
        { status: 400 },
      ),
    );
    const write = vi.spyOn(getCache(), 'set');
    const result =
      mode === 'embedding'
        ? await new VercelAiEmbeddingProvider(model).callEmbeddingApi(prompt)
        : await provider({ streaming: mode === 'stream' }).callApi(prompt);
    expect(result.error).toContain('Invalid request fixture');
    expect(vi.getTimerCount()).toBe(0);
    expect(write).not.toHaveBeenCalled();
  },
);

it.each([
  { model: 'openai/gpt-6.2-astra', streaming: false },
  { model: 'openai/gpt-6.2-sol', streaming: true },
])('passes $model options to the SDK with streaming=$streaming', async ({ model, streaming }) => {
  const openai = { reasoningEffort: 'high', serviceTier: 'ultrafast' };
  const providerOptions = {
    openai: { ...openai, unrelatedSetting: true },
    gateway: { unrelatedSetting: true },
  };
  const p = await loadApiProvider('vercel:' + model, {
    options: { config: { providerOptions, streaming } },
  });
  send.mockResolvedValueOnce(streaming ? stream(deltas('Ready')) : reply());
  expect((await p.callApi(prompt)).output).toBe('Ready');
  expect(request().headers.get('ai-language-model-id')).toBe(model);
  expect(request().headers.get('ai-language-model-streaming')).toBe(String(streaming));
  expect((await request().json()).providerOptions).toEqual({ openai });
});

it.each([
  { model: 'anthropic/claude-opus-5.6', streaming: false },
  { model: 'anthropic/claude-sonnet-5.6', streaming: true },
])(
  'sends $model effort without sampling with streaming=$streaming',
  async ({ model, streaming }) => {
    const config = {
      streaming,
      maxTokens: 4096,
      providerOptions: { anthropic: { effort: 'high', unrelatedSetting: true } },
    };
    const p = await loadApiProvider('vercel:' + model, {
      options: { config: { ...config, temperature: 0, topP: 0.5, topK: 40 } },
    });
    send.mockResolvedValueOnce(streaming ? stream(deltas('Ready')) : reply());
    expect((await p.callApi(prompt)).output).toBe('Ready');
    expect(request().headers.get('ai-language-model-id')).toBe(model);
    const body = await request().json();
    expect(body.providerOptions).toEqual({ anthropic: { effort: 'high' } });
    expect(body.maxOutputTokens).toBe(4096);
    for (const field of ['temperature', 'topP', 'topK']) {
      expect(body).not.toHaveProperty(field);
    }

    const same = await loadApiProvider('vercel:' + model, { options: { config } });
    expect((await same.callApi(prompt)).cached).toBe(true);
    const low = await loadApiProvider('vercel:' + model, {
      options: { config: { ...config, providerOptions: { anthropic: { effort: 'low' } } } },
    });
    send.mockResolvedValueOnce(streaming ? stream(deltas('Low')) : reply('Low'));
    expect((await low.callApi(prompt)).output).toBe('Low');
    expect(send).toHaveBeenCalledTimes(2);
  },
);

it('separates cache entries when OpenAI reasoning effort or service tier changes', async () => {
  for (const [openai, output] of [
    [{ reasoningEffort: 'low', serviceTier: 'default' }, 'low'],
    [{ reasoningEffort: 'high', serviceTier: 'default' }, 'high'],
    [{ reasoningEffort: 'high', serviceTier: 'ultrafast' }, 'fast'],
  ] as const) {
    const p = new VercelAiProvider('openai/gpt-6.2-sol', {
      config: { providerOptions: { openai } },
    });
    send.mockResolvedValueOnce(reply(output));
    expect((await p.callApi(prompt)).output).toBe(output);
  }
  const openai = { serviceTier: 'ultrafast', reasoningEffort: 'high' } as const;
  const p = new VercelAiProvider('openai/gpt-6.2-sol', { config: { providerOptions: { openai } } });
  expect(await p.callApi(prompt)).toMatchObject({ output: 'fast', cached: true });
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([false, true])('reads the billed gateway cost with streaming=%s', async (streaming) => {
  const provider = new VercelAiProvider('openai/gpt-6.2-sol', {
    config: { streaming },
  });
  for (const [cost, expected] of [
    [0.003, 0.003],
    ['0.0000123', 0.0000123],
    ['0', 0],
    [0, 0],
    [-1, undefined],
    ['', undefined],
    ['1.2 USD', undefined],
    ['1e999', undefined],
    [null, undefined],
  ] as const) {
    const meta = { gateway: { cost, marketCost: 1 } };
    send.mockResolvedValueOnce(
      streaming
        ? stream(deltas('Hello'), 'stop', meta)
        : reply('Hello', 'stop', undefined, undefined, meta),
    );
    const result = await withCacheEnabled(false, () => provider.callApi('Hello'));
    expect(result.output).toBe('Hello');
    expect(result.cost).toBe(expected);
  }
});
