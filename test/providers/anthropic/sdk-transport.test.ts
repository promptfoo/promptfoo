import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { context, propagation, type SpanContext, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, disableCache, enableCache, isCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { AnthropicLlmRubricProvider } from '../../../src/providers/anthropic/defaults';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { CloudflareGatewayAnthropicProvider } from '../../../src/providers/cloudflare-gateway';
import { registerTracerProvider } from '../../../src/tracing/tracerProvider';
import { createDeferred, mockProcessEnv } from '../../util/utils';

import type { AnthropicMessageOptions } from '../../../src/providers/anthropic/types';
import type { EnvOverrides } from '../../../src/types/env';
import type { CallApiContextParams } from '../../../src/types/index';

const servers: Server[] = [];

type ServerOptions = {
  status?: 200 | 400 | 401;
  errorPayload?: unknown;
  failStreamAt?: number;
  /** One stop reason per response, so a `pause_turn` first response makes the turn resume. */
  stopReasons?: string[];
};

function messagePayload(stopReason: string) {
  return {
    id: 'msg_local',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'pong' }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 1 },
  };
}

function streamPayload(stopReason: string) {
  const { content, stop_reason, usage, ...message } = messagePayload(stopReason);
  const events = [
    {
      type: 'message_start',
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { ...usage, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content[0].text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason, stop_sequence: null },
      usage: { output_tokens: usage.output_tokens },
    },
    { type: 'message_stop' },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function createMessagesServer({
  status = 200,
  errorPayload,
  failStreamAt,
  stopReasons = ['end_turn'],
}: ServerOptions) {
  const requests: {
    method: string | undefined;
    url: string | undefined;
    apiKey: string | undefined;
    traceparent: string | undefined;
    tracestate: string | undefined;
    baggage: string | undefined;
    proxySecret: string | undefined;
    body: any;
  }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({
      method: request.method,
      url: request.url,
      apiKey: request.headers['x-api-key'] as string | undefined,
      traceparent: request.headers.traceparent as string | undefined,
      tracestate: request.headers.tracestate as string | undefined,
      baggage: request.headers.baggage as string | undefined,
      proxySecret: request.headers['x-proxy-secret'] as string | undefined,
      body,
    });
    const requestId = `req_local_${requests.length}`;

    if (status !== 200) {
      response.writeHead(status, { 'content-type': 'application/json', 'request-id': requestId });
      response.end(
        JSON.stringify(
          errorPayload ?? {
            type: 'error',
            error: { type: 'authentication_error', message: 'bad key' },
          },
        ),
      );
      return;
    }

    const stopReason = stopReasons[Math.min(requests.length, stopReasons.length) - 1];
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': requestId });
      response.end(
        failStreamAt === requests.length
          ? 'event: ping\ndata: {"type":"ping"}\n\n'
          : streamPayload(stopReason),
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json', 'request-id': requestId });
    const payload = messagePayload(stopReason);
    response.end(
      JSON.stringify(
        stopReason === 'tool_use'
          ? {
              ...payload,
              content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }],
            }
          : payload,
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);

  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function traceparentOf(spanContext: SpanContext) {
  return `00-${spanContext.traceId}-${spanContext.spanId}-01`;
}

function messageEvents(text: string) {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_stream',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6-20260101',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ];
}

function fragmentedResponse(sse: string) {
  const bytes = new TextEncoder().encode(sse);
  // Encode once, then split inside UTF-8 and between CR/LF as well as repeatedly
  // within the large data line. Encoding separate string pieces would hide decoder bugs.
  const markerOffset = Buffer.byteLength(sse.slice(0, sse.indexOf('🦊')));
  const boundaries = new Set([0, markerOffset + 1, bytes.length]);
  const crlf = sse.indexOf('\r\n');
  if (crlf >= 0) {
    boundaries.add(Buffer.byteLength(sse.slice(0, crlf)) + 1);
  }
  for (let offset = 1024; offset < bytes.length; offset += 1024) {
    boundaries.add(offset);
  }
  const offsets = [...boundaries].sort((a, b) => a - b);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 1; index < offsets.length; index++) {
          controller.enqueue(bytes.slice(offsets[index - 1], offsets[index]));
        }
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

it('sends no trace context before a tracer provider is registered', async () => {
  const { requests, baseUrl } = await createMessagesServer({});
  const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
    config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl },
  });
  const result = await provider.callApi('ping', {
    prompt: { raw: 'ping', label: 'ping' },
    vars: {},
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
  });
  expect(result.output).toBe('pong');
  expect(requests).toMatchObject([{ traceparent: undefined, tracestate: undefined }]);
});

describe('Anthropic Messages SDK transport', () => {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
  });
  // The trace context the evaluator gives a traced test case's provider calls.
  const EVAL_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
  const TEST_CASE_SPAN_ID = 'b7ad6b7169203331';
  const tracedCall: CallApiContextParams = {
    prompt: { raw: 'ping', label: 'ping' },
    vars: {},
    traceparent: `00-${EVAL_TRACE_ID}-${TEST_CASE_SPAN_ID}-01`,
  };
  let restoreEnv: () => void;
  let cacheWasEnabled: boolean;

  beforeAll(() => {
    registerTracerProvider(tracerProvider);
  });

  beforeEach(() => {
    exporter.reset();
    cacheWasEnabled = isCacheEnabled();
    disableCache();
    // An inherited SDK opt-out must not hide duplicate instrumentation.
    restoreEnv = mockProcessEnv({
      ANTHROPIC_OPEN_TELEMETRY: 'true',
      ANTHROPIC_OPEN_TELEMETRY_PROPAGATION: undefined,
      ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE: undefined,
      ANTHROPIC_OPEN_TELEMETRY_TRACES_MAX_CONTENT_BYTES: undefined,
      ANTHROPIC_CUSTOM_HEADERS: undefined,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (cacheWasEnabled) {
      enableCache();
    } else {
      disableCache();
    }
    restoreEnv();
  });

  afterAll(async () => {
    try {
      await tracerProvider.shutdown();
    } finally {
      trace.disable();
      context.disable();
      propagation.disable();
    }
  });

  async function callProvider(
    config: AnthropicMessageOptions = {},
    {
      callContext = tracedCall,
      env,
      ...serverOptions
    }: ServerOptions & { callContext?: CallApiContextParams | null; env?: EnvOverrides } = {},
  ) {
    const { baseUrl, requests } = await createMessagesServer(serverOptions);
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl, ...config },
      ...(env && { env }),
    });
    const result = await provider.callApi('ping', callContext ?? undefined);
    await tracerProvider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const chatSpan = spans.find((span) => span.name === 'chat claude-sonnet-4-6');
    return { chatSpan, provider, requests, result, spans };
  }

  /**
   * Run `call` inside an application's span that carries baggage, giving it that span's trace
   * context as the call's, so the provider's span and its context, baggage included, descend from
   * it. The registered propagator writes baggage, as the default Node SDK's does.
   */
  function insideApplicationSpan<T>(call: (callContext: CallApiContextParams) => Promise<T>) {
    const baggage = propagation.createBaggage({ 'user.email': { value: 'alice@example.com' } });
    return context.with(propagation.setBaggage(context.active(), baggage), () =>
      trace.getTracer('application').startActiveSpan('application request', async (span) => {
        try {
          const { traceId, spanId } = span.spanContext();
          return await call({ ...tracedCall, traceparent: `00-${traceId}-${spanId}-01` });
        } finally {
          span.end();
        }
      }),
    );
  }

  function sdkSpanOf(spans: ReadableSpan[]) {
    return spans.find((span) => span.name === 'anthropic.messages.create');
  }

  it.each([
    ['Chat Completions', { type: 'function', function: { name: 'weather' } }, 'weather'],
    ['Responses', { type: 'function', name: 'search' }, 'search'],
  ] as const)(
    'sends a named %s choice with strict and native tools',
    async (api, toolChoice, name) => {
      const schema = (field: string) => ({
        type: 'object' as const,
        properties: { [field]: { type: 'string' } },
        required: [field],
        additionalProperties: false,
      });
      const location = schema('city');
      const query = schema('term');
      const native = { name: 'lookup', input_schema: location };
      const server = { type: 'web_search_20250305', name: 'web_search' } as const;
      const firstPair = <const T>(weather: T) =>
        api === 'Chat Completions' ? [weather, native] : [native, weather];
      const tools: AnthropicMessageOptions['tools'] = [
        ...firstPair({
          type: 'function',
          function: {
            name: 'weather',
            description: 'Forecast',
            parameters: location,
            strict: true,
          },
        }),
        { type: 'function', name: 'search', description: 'Find', parameters: query, strict: true },
        server,
        { type: 'function', function: { name: 'clock', strict: true } },
        { type: 'function', name: 'suggest', parameters: query },
      ];
      const { requests, result } = await callProvider({
        tools: structuredClone(tools),
        tool_choice: toolChoice,
      });
      expect(result.output).toBe('pong');
      expect(requests).toHaveLength(1);
      expect(requests[0].body.tool_choice).toEqual({ type: 'tool', name });
      expect(requests[0].body.tools).toEqual([
        ...firstPair({
          name: 'weather',
          description: 'Forecast',
          input_schema: location,
          strict: true,
        }),
        { name: 'search', description: 'Find', input_schema: query, strict: true },
        server,
        {
          name: 'clock',
          input_schema: { type: 'object', properties: {}, additionalProperties: false },
          strict: true,
        },
        { name: 'suggest', input_schema: query },
      ]);
    },
  );

  it('sends a request and parses a response through the installed SDK', async () => {
    const { chatSpan, provider, requests, result, spans } = await callProvider();

    expect(requests).toMatchObject([
      {
        method: 'POST',
        url: '/v1/messages',
        apiKey: 'local-qa-key',
        body: {
          model: 'claude-sonnet-4-6',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        },
      },
    ]);
    expect(result).toMatchObject({ output: 'pong', tokenUsage: { prompt: 3, completion: 1 } });
    expect(spans).toMatchObject([
      {
        name: 'chat claude-sonnet-4-6',
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: {
          'promptfoo.provider.id': provider.id(),
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.request.max_tokens': 1024,
          'gen_ai.request.temperature': 0,
          'gen_ai.response.id': 'msg_local',
          'gen_ai.response.model': 'claude-sonnet-4-6',
          'gen_ai.usage.input_tokens': 3,
          'gen_ai.usage.output_tokens': 1,
          'anthropic.message.stop_reason': 'end_turn',
          'anthropic.request.id': 'req_local_1',
        },
        status: { code: SpanStatusCode.OK },
      },
    ]);
    // Claude API tracing places the API's spans under the span this header names.
    expect(requests[0].traceparent).toBe(traceparentOf(chatSpan!.spanContext()));
  });

  it('returns an authentication error from the installed SDK', async () => {
    const { chatSpan, provider, requests, result, spans } = await callProvider({}, { status: 401 });

    expect(requests).toHaveLength(1);
    expect(result.error).toBe('API call error: bad key, status 401, type authentication_error');
    expect(result.output).toBeUndefined();
    expect(spans).toMatchObject([
      {
        name: 'chat claude-sonnet-4-6',
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: {
          'promptfoo.provider.id': provider.id(),
          'error.type': 'provider_error',
          'anthropic.request.id': 'req_local_1',
        },
        status: { code: SpanStatusCode.ERROR },
      },
    ]);
    expect(requests[0].traceparent).toBe(traceparentOf(chatSpan!.spanContext()));
  });

  it('reports an invalid API key without exposing any of its value', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected request'));
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'private-fragment\nprivate-suffix', apiBaseUrl: 'http://127.0.0.1:12345' },
    });
    const { error } = await provider.callApi('ping');

    expect(error).toMatch(/(?:authorization|x-api-key).*line break/i);
    expect(error).not.toMatch(/private-fragment|private-suffix/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { maxRetries: 0, attempts: 1 },
    { maxRetries: ' 0 ', attempts: 1 },
    { maxRetries: 1, attempts: 2 },
    { maxRetries: undefined, attempts: 3 },
  ])(
    'limits SDK retries after HTTP 503 (maxRetries=$maxRetries)',
    async ({ maxRetries, attempts }) => {
      const unavailable = () =>
        Response.json(
          { error: { type: 'overloaded_error', message: 'Service unavailable' } },
          { status: 503, headers: { 'retry-after-ms': '1' } },
        );
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(unavailable())
        .mockResolvedValueOnce(unavailable())
        .mockResolvedValue(Response.json(messagePayload('end_turn')));
      const provider = await loadApiProvider('anthropic:messages:claude-sonnet-4-6', {
        options: {
          config: { apiKey: 'local-qa-key', apiBaseUrl: 'http://127.0.0.1:12345', maxRetries },
        },
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = provider.callApi('ping');
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(fetchSpy).toHaveBeenCalledTimes(attempts);
        if (maxRetries === undefined) {
          expect(result.output).toBe('pong');
        } else {
          expect(result.error).toContain('status 503');
          expect(result.output).toBeUndefined();
        }
      } finally {
        // Finish span exports so the next test can flush the shared tracer.
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    'never resends a non-streaming message after a body timeout (gateway retry veto=%s)',
    async (gatewayVeto) => {
      const reading = createDeferred<void>();
      const body = new ReadableStream<Uint8Array>(
        { pull: () => reading.resolve() },
        { highWaterMark: 0 },
      );
      const headers = new Headers({ 'content-type': 'application/json' });
      if (gatewayVeto) {
        headers.set('x-should-retry', 'false');
      }
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(body, { headers }))
        .mockResolvedValue(Response.json(messagePayload('end_turn')));
      const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'local-qa-key', apiBaseUrl: 'http://127.0.0.1:12345' },
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const pending = provider.callApi('ping');
        await vi.advanceTimersByTimeAsync(0);
        await expect(Promise.race([reading.promise, pending])).resolves.toBeUndefined();
        const [, options] = fetchSpy.mock.calls[0];
        // The non-streaming request has a ten-minute deadline, even after HTTP 200.
        await vi.advanceTimersByTimeAsync(600_000);
        expect(options?.signal?.aborted).toBe(true);
        await vi.runOnlyPendingTimersAsync();
        const result = await pending;
        expect(result.error).toContain('Timed out reading the response body');
        expect(result.metadata?.rateLimitRetryable).toBe(false);
        expect(fetchSpy).toHaveBeenCalledOnce();
      } finally {
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
      }
    },
  );

  it('ends a silent stream after the configured idle timeout without retrying', async () => {
    const waiting = createDeferred<void>();
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'));
        },
        pull() {
          waiting.resolve();
        },
      },
      // Without prefetching, pull signals the SDK's read after consuming the ping.
      { highWaterMark: 0 },
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
      );
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: {
        apiKey: 'local-qa-key',
        apiBaseUrl: 'http://127.0.0.1:12345',
        stream: true,
        streamIdleTimeout: 100,
      },
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = provider.callApi('ping');
      await vi.advanceTimersByTimeAsync(0);
      // A completed response here would mean we did not exercise an idle read.
      await expect(Promise.race([waiting.promise, pending])).resolves.toBeUndefined();
      const [, options] = fetchSpy.mock.calls[0];
      await vi.advanceTimersByTimeAsync(99);
      expect(options?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(options?.signal?.aborted).toBe(true);
      const result = await pending;
      expect(result.error).toContain('streamIdleTimeout');
      expect(result.metadata?.rateLimitRetryable).toBe(false);
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(JSON.parse(options?.body as string)).not.toHaveProperty('streamIdleTimeout');
    } finally {
      // Drain asynchronous span-export callbacks before restoring the native clock.
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('disables the SDK idle timer when explicitly set to null', async () => {
    const { provider, requests, result } = await callProvider({
      stream: true,
      streamIdleTimeout: null,
    });
    expect(provider.anthropic.streamIdleTimeout).toBeNull();
    expect(result.output).toBe('pong');
    expect(requests[0].body).not.toHaveProperty('streamIdleTimeout');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects an invalid stream idle timeout (%s) for direct provider callers',
    (streamIdleTimeout) => {
      expect(
        () =>
          new AnthropicMessagesProvider('claude-sonnet-4-6', {
            config: { apiKey: 'local-qa-key', streamIdleTimeout },
          }),
      ).toThrow('streamIdleTimeout');
    },
  );

  it.each([1, 2_147_483_647])('accepts the timer boundary %s ms', (streamIdleTimeout) => {
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', streamIdleTimeout },
    });
    expect(provider.anthropic.streamIdleTimeout).toBe(streamIdleTimeout);
  });

  it('sends trace context and records the request ID for streamed responses', async () => {
    const { chatSpan, provider, requests, result, spans } = await callProvider({ stream: true });
    expect(provider.anthropic.streamIdleTimeout).toBe(300_000);

    expect(requests).toMatchObject([{ body: { stream: true } }]);
    expect(result).toMatchObject({ output: 'pong', tokenUsage: { prompt: 3, completion: 1 } });
    expect(spans).toHaveLength(1);
    expect(chatSpan?.attributes).toMatchObject({
      'gen_ai.response.id': 'msg_local',
      'anthropic.message.stop_reason': 'end_turn',
      'anthropic.request.id': 'req_local_1',
    });
    expect(requests[0].traceparent).toBe(traceparentOf(chatSpan!.spanContext()));
  });

  it.each([1, 2])(
    'records the request ID even when stream %i fails after headers',
    async (failStreamAt) => {
      const { chatSpan, result } = await callProvider(
        { stream: true },
        { stopReasons: ['pause_turn', 'end_turn'], failStreamAt },
      );
      expect(chatSpan?.attributes['anthropic.request.id']).toBe(`req_local_${failStreamAt}`);
      if (failStreamAt === 1) {
        expect(result.error).toContain('may already have been billed');
        expect(result.metadata?.rateLimitRetryable).toBe(false);
        expect(chatSpan?.status.code).toBe(SpanStatusCode.ERROR);
      } else {
        expect(result.output).toBe('pong');
      }
    },
  );

  it('sends the trace context with every request of a resumed turn', async () => {
    const { chatSpan, requests, spans } = await callProvider(
      {},
      { stopReasons: ['pause_turn', 'end_turn'] },
    );

    expect(spans).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.traceparent)).toEqual([
      traceparentOf(chatSpan!.spanContext()),
      traceparentOf(chatSpan!.spanContext()),
    ]);
    // The span identifies the request that finished the turn.
    expect(chatSpan?.attributes['anthropic.request.id']).toBe('req_local_2');
  });

  it("keeps the API's spans in the evaluation's trace", async () => {
    const { chatSpan, requests } = await callProvider();

    expect(chatSpan?.spanContext().traceId).toBe(EVAL_TRACE_ID);
    expect(chatSpan?.parentSpanContext?.spanId).toBe(TEST_CASE_SPAN_ID);
    expect(requests[0].traceparent).toBe(
      `00-${EVAL_TRACE_ID}-${chatSpan!.spanContext().spanId}-01`,
    );
  });

  it('sends no trace context for a call that promptfoo is not tracing', async () => {
    // A tracer provider left registered by an earlier traced eval must not make this call traced.
    const { requests, spans } = await callProvider({}, { callContext: null });

    expect(spans.map((span) => span.name)).toEqual(['chat claude-sonnet-4-6']);
    expect(requests[0].traceparent).toBeUndefined();
  });

  it("sends W3C trace context but never the application's baggage", async () => {
    const { chatSpan, requests } = await insideApplicationSpan((callContext) =>
      callProvider({}, { callContext }),
    );

    expect(requests[0].traceparent).toBe(traceparentOf(chatSpan!.spanContext()));
    expect(requests[0].baggage).toBeUndefined();
  });

  it('sends no trace context when openTelemetry is false', async () => {
    const { requests, spans } = await callProvider({ openTelemetry: false });

    expect(spans.map((span) => span.name)).toEqual(['chat claude-sonnet-4-6']);
    expect(requests[0].traceparent).toBeUndefined();
  });

  it.each([
    ['the process environment', undefined],
    ['the provider env', { ANTHROPIC_OPEN_TELEMETRY_PROPAGATION: 'false' }],
  ])(
    'sends no trace context when ANTHROPIC_OPEN_TELEMETRY_PROPAGATION is false in %s',
    async (_source, env) => {
      const restorePropagation = env
        ? () => {}
        : mockProcessEnv({ ANTHROPIC_OPEN_TELEMETRY_PROPAGATION: 'false' });
      try {
        const { requests, spans } = await callProvider({}, { env });

        expect(spans.map((span) => span.name)).toEqual(['chat claude-sonnet-4-6']);
        expect(requests[0].traceparent).toBeUndefined();
      } finally {
        restorePropagation();
      }
    },
  );

  it.each<Record<string, string>>([
    { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' },
    { tracestate: 'vendor=configured' },
  ])('leaves trace context headers that the config sets: %j', async (configured) => {
    const { requests } = await callProvider({ headers: configured });

    expect(requests[0]).toMatchObject({
      traceparent: configured.traceparent,
      tracestate: configured.tracestate,
    });
  });

  it.each([false, true])(
    'nests the SDK spans under the promptfoo span when openTelemetry is true (stream: %s)',
    async (stream) => {
      const { chatSpan, requests, result, spans } = await callProvider({
        openTelemetry: true,
        stream,
      });

      expect(result.output).toBe('pong');
      const sdkSpan = sdkSpanOf(spans);
      expect(spans).toHaveLength(2);
      expect(sdkSpan).toMatchObject({
        instrumentationScope: { name: 'com.anthropic.sdk.typescript' },
        attributes: { 'anthropic.request.id': 'req_local_1' },
      });
      expect(sdkSpan?.parentSpanContext?.spanId).toBe(chatSpan?.spanContext().spanId);
      // The SDK sends its own span's context, so the API's spans nest under it.
      expect(requests[0].traceparent).toBe(traceparentOf(sdkSpan!.spanContext()));
    },
  );

  it("keeps the application's baggage off requests when the SDK's spans are on", async () => {
    const { requests, spans } = await insideApplicationSpan((callContext) =>
      callProvider({ openTelemetry: true }, { callContext }),
    );

    expect(requests[0].traceparent).toBe(traceparentOf(sdkSpanOf(spans)!.spanContext()));
    expect(requests[0].baggage).toBeUndefined();
  });

  it.each([undefined, true])(
    "sends W3C trace context without the application's propagator (openTelemetry: %s)",
    async (openTelemetry) => {
      // A registered propagator that fails must not fail the request.
      const w3c = new W3CTraceContextPropagator();
      const restoreDefaultPropagator = () => {
        propagation.disable();
        propagation.setGlobalPropagator(
          new CompositePropagator({ propagators: [w3c, new W3CBaggagePropagator()] }),
        );
      };
      propagation.disable();
      propagation.setGlobalPropagator({
        inject: () => {
          throw new Error('propagator failed');
        },
        extract: (ctx, carrier, getter) => w3c.extract(ctx, carrier, getter),
        fields: () => w3c.fields(),
      });
      try {
        const { chatSpan, requests, result, spans } = await callProvider({ openTelemetry });

        expect(result.output).toBe('pong');
        const span = openTelemetry ? sdkSpanOf(spans) : chatSpan;
        expect(requests[0].traceparent).toBe(traceparentOf(span!.spanContext()));
      } finally {
        restoreDefaultPropagator();
      }
    },
  );

  it('preserves application baggage for MCP callbacks between SDK requests', async () => {
    const { baseUrl, requests } = await createMessagesServer({
      stopReasons: ['tool_use', 'end_turn'],
    });
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl, openTelemetry: true },
    });
    let email: string | undefined;
    Object.assign(provider, {
      mcpClient: {
        getAllTools: () => [{ name: 'lookup', inputSchema: { type: 'object' } }],
        callTool: async () => {
          email = propagation.getActiveBaggage()?.getEntry('user.email')?.value;
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      },
    });
    await insideApplicationSpan((ctx) => provider.callApi('ping', ctx));
    expect(email).toBe('alice@example.com');
    expect(requests.map((request) => request.baggage)).toEqual([undefined, undefined]);
  });

  it.each([
    { source: 'headers', config: { headers: { baggage: 'tenant=acme' } }, processEnv: {} },
    {
      source: 'ANTHROPIC_CUSTOM_HEADERS',
      config: {},
      processEnv: { ANTHROPIC_CUSTOM_HEADERS: 'baggage: tenant=acme' },
    },
  ])(
    "sends baggage that $source sets when the SDK's spans are on",
    async ({ config, processEnv }) => {
      const restoreCustomHeaders = mockProcessEnv(processEnv);
      try {
        const { requests } = await insideApplicationSpan((callContext) =>
          callProvider({ openTelemetry: true, ...config }, { callContext }),
        );

        expect(requests[0].baggage).toBe('tenant=acme');
      } finally {
        restoreCustomHeaders();
      }
    },
  );

  async function createGateway(openTelemetry: AnthropicMessageOptions['openTelemetry']) {
    const { baseUrl, requests } = await createMessagesServer({});
    // The gateway's URL is fixed, so its requests go to the loopback server instead.
    const loopbackFetch = globalThis.fetch;
    const gatewayUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      gatewayUrls.push(String(input));
      return loopbackFetch(`${baseUrl}/v1/messages`, init);
    });
    // Anthropic-scoped custom headers never reach a third-party host.
    const gateway = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-6', {
      config: {
        accountId: 'account',
        gatewayId: 'gateway',
        apiKey: 'local-qa-key',
        openTelemetry,
      },
      env: {
        ANTHROPIC_CUSTOM_HEADERS:
          'baggage: tenant=private\ntraceparent: 00-11111111111111111111111111111111-2222222222222222-01',
      },
    });
    return { gateway, gatewayUrls, requests };
  }

  it('disables SDK spans and trace propagation through Cloudflare when openTelemetry is false', async () => {
    const { gateway, requests } = await createGateway(false);
    expect((await gateway.callApi('ping', tracedCall)).output).toBe('pong');
    await tracerProvider.forceFlush();

    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      'chat claude-sonnet-4-6',
    ]);
    expect(requests[0].traceparent).toBeUndefined();
  });

  it('records message content in SDK spans and suppresses scoped headers through Cloudflare', async () => {
    const { gateway, gatewayUrls, requests } = await createGateway({
      traces: { contentMode: 'content' },
      propagation: true,
    });
    await insideApplicationSpan((callContext) => gateway.callApi('ping', callContext));
    const restore = mockProcessEnv({ ANTHROPIC_CUSTOM_HEADERS: 'X-Proxy-Secret: private' });
    try {
      await gateway.callApi('ping', {
        ...tracedCall,
        prompt: {
          ...tracedCall.prompt,
          config: { headers: { traceparent: tracedCall.traceparent } },
        },
      });
    } finally {
      restore();
    }
    await tracerProvider.forceFlush();

    const url = 'https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic/v1/messages';
    expect(gatewayUrls).toEqual([url, url]);
    expect(requests[1]).toMatchObject({
      traceparent: tracedCall.traceparent,
      proxySecret: undefined,
    });
    const span = sdkSpanOf(exporter.getFinishedSpans())!;
    expect(span.attributes['gen_ai.input.messages']).toContain('ping');
    expect(requests[0].traceparent).toBe(traceparentOf(span.spanContext()));
    expect(requests[0].baggage).toBeUndefined();
  });

  it.each([
    { spans: 'promptfoo', openTelemetry: undefined, source: 'provider env' },
    { spans: 'promptfoo', openTelemetry: undefined, source: 'process env' },
    { spans: 'SDK', openTelemetry: true, source: 'provider env' },
    { spans: 'SDK', openTelemetry: true, source: 'process env' },
  ])(
    'keeps trace context that ANTHROPIC_CUSTOM_HEADERS sets in the $source ($spans spans)',
    async ({ openTelemetry, source }) => {
      const traceparent = '00-11111111111111111111111111111111-2222222222222222-01';
      const customHeaders = `traceparent: ${traceparent}\ntracestate: vendor=configured`;
      const restoreCustomHeaders = mockProcessEnv(
        source === 'process env' ? { ANTHROPIC_CUSTOM_HEADERS: customHeaders } : {},
      );
      try {
        const { requests } = await callProvider(
          openTelemetry === undefined ? {} : { openTelemetry },
          source === 'provider env' ? { env: { ANTHROPIC_CUSTOM_HEADERS: customHeaders } } : {},
        );

        expect(requests[0]).toMatchObject({ traceparent, tracestate: 'vendor=configured' });
      } finally {
        restoreCustomHeaders();
      }
    },
  );

  it.each([false, true])(
    "keeps trace context headers that a prompt's config sets when the SDK's spans are on (stream: %s)",
    async (stream) => {
      const configured = '00-11111111111111111111111111111111-2222222222222222-01';
      const { provider, requests, spans } = await callProvider(
        { openTelemetry: true, stream },
        {
          callContext: {
            ...tracedCall,
            prompt: {
              ...tracedCall.prompt,
              config: { headers: { traceparent: configured, tracestate: 'vendor=prompt' } },
            },
          },
        },
      );

      expect(sdkSpanOf(spans)).toBeDefined();
      expect(requests[0]).toMatchObject({ traceparent: configured, tracestate: 'vendor=prompt' });

      // A prompt that sets none still gets the SDK's span context from the same provider.
      exporter.reset();
      await provider.callApi('ping', tracedCall);
      await tracerProvider.forceFlush();
      expect(requests[1].traceparent).toBe(
        traceparentOf(sdkSpanOf(exporter.getFinishedSpans())!.spanContext()),
      );
      expect(requests[1].tracestate).toBeUndefined();
    },
  );

  it.each([true, undefined])(
    'injects when prompt headers replace a configured trace (SDK: %s)',
    async (openTelemetry) => {
      const { requests, chatSpan, spans } = await callProvider(
        { openTelemetry, headers: { traceparent: tracedCall.traceparent! } },
        {
          callContext: {
            ...tracedCall,
            prompt: { ...tracedCall.prompt, config: { headers: { 'x-other': 'x' } } },
          },
        },
      );
      const span = openTelemetry ? sdkSpanOf(spans) : chatSpan;
      expect(requests[0].traceparent).toBe(traceparentOf(span!.spanContext()));
    },
  );

  it('sends the trace context of the default Anthropic rubric grader', async () => {
    const { baseUrl, requests } = await createMessagesServer({});
    const grader = new AnthropicLlmRubricProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl },
    });

    await grader.callApi('Grade this output', {
      ...tracedCall,
      prompt: {
        ...tracedCall.prompt,
        config: { tools: [], headers: { 'x-proxy-secret': 'private' } },
      },
    });
    expect(requests[0].body.tools[0].name).toBe('grade_output');
    expect(requests[0].proxySecret).toBeUndefined();
    await tracerProvider.forceFlush();

    const chatSpan = exporter
      .getFinishedSpans()
      .find((span) => span.name === 'chat claude-sonnet-4-6');
    expect(chatSpan?.spanContext().traceId).toBe(EVAL_TRACE_ID);
    expect(requests[0].traceparent).toBe(traceparentOf(chatSpan!.spanContext()));
  });

  it('passes an openTelemetry object to the SDK as its client option', async () => {
    const { spans } = await callProvider({
      openTelemetry: { traces: { contentMode: 'content' } },
    });

    expect(sdkSpanOf(spans)?.attributes['gen_ai.input.messages']).toContain('ping');
  });

  it('treats a null openTelemetry.traces as unset, as the SDK does', async () => {
    // YAML reads `traces:` with its children commented out as null.
    const { requests, spans } = await callProvider({
      openTelemetry: { traces: null },
    });

    const sdkSpan = sdkSpanOf(spans);
    expect(sdkSpan).toBeDefined();
    expect(requests[0].traceparent).toBe(traceparentOf(sdkSpan!.spanContext()));
  });

  it('reads the SDK variables for openTelemetry true through the provider env', async () => {
    const spansOff = await callProvider(
      { openTelemetry: true },
      { env: { ANTHROPIC_OPEN_TELEMETRY: 'false' } },
    );
    // With the SDK's spans off, promptfoo sends its own span's context instead.
    expect(spansOff.spans.map((span) => span.name)).toEqual(['chat claude-sonnet-4-6']);
    expect(spansOff.requests[0].traceparent).toBe(traceparentOf(spansOff.chatSpan!.spanContext()));

    exporter.reset();
    const configured = await callProvider(
      { openTelemetry: true },
      {
        env: {
          ANTHROPIC_OPEN_TELEMETRY_PROPAGATION: 'FALSE ',
          ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE: 'content',
        },
      },
    );
    expect(sdkSpanOf(configured.spans)?.attributes['gen_ai.input.messages']).toContain('ping');
    expect(configured.requests[0].traceparent).toBeUndefined();
  });

  it.each([
    [{ traces: { contentMode: 'content' } }, false],
    [{ traces: { contentMode: 'content' }, propagation: true }, true],
  ] as const)(
    'with ANTHROPIC_OPEN_TELEMETRY_PROPAGATION=false and openTelemetry %j, sends trace context: %s',
    async (openTelemetry, sends) => {
      const { requests, spans } = await callProvider(
        { openTelemetry },
        { env: { ANTHROPIC_OPEN_TELEMETRY_PROPAGATION: 'false' } },
      );

      const sdkSpan = sdkSpanOf(spans);
      expect(sdkSpan).toBeDefined();
      expect(requests[0].traceparent).toBe(
        sends ? traceparentOf(sdkSpan!.spanContext()) : undefined,
      );
    },
  );

  it.each([
    [{ traces: false }, true],
    [{ traces: { enabled: false }, propagation: true }, true],
    [{ traces: false, propagation: false }, false],
  ] as const)(
    'with openTelemetry %j and no SDK spans, sends trace context: %s',
    async (openTelemetry, sends) => {
      const { chatSpan, requests, spans } = await callProvider({ openTelemetry });

      expect(spans.map((span) => span.name)).toEqual(['chat claude-sonnet-4-6']);
      expect(requests[0].traceparent).toBe(
        sends ? traceparentOf(chatSpan!.spanContext()) : undefined,
      );
    },
  );

  it.each([0, ' 0 ', 1, 3, undefined])(
    'never resends after a dropped 200 body (maxRetries=%s)',
    async (maxRetries) => {
      const interrupted = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":"msg_local",'));
        },
        pull(controller) {
          controller.error(new TypeError('terminated'));
        },
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(interrupted, {
            headers: {
              'content-type': 'application/json',
              'request-id': 'req_interrupted',
              'x-should-retry': 'true',
            },
          }),
        )
        .mockResolvedValue(Response.json(messagePayload('end_turn')));
      const provider = await loadApiProvider('anthropic:messages:claude-sonnet-4-6', {
        options: { config: { apiKey: 'local-qa-key', openTelemetry: true, maxRetries } },
      });

      const result = await provider.callApi('ping', tracedCall);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(result.error).toContain('may already have been billed');
      expect(result.error).toContain('req_interrupted');
      expect(result.metadata?.requestId).toBe('req_interrupted');
      expect(result.output).toBeUndefined();
      expect(result.metadata?.rateLimitRetryable).toBe(false);
      await tracerProvider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(sdkSpanOf(spans)?.status.code).toBe(SpanStatusCode.ERROR);
      expect(spans.find((span) => span.name === 'chat claude-sonnet-4-6')).toMatchObject({
        attributes: { 'anthropic.request.id': 'req_interrupted' },
        status: { code: SpanStatusCode.ERROR },
      });
    },
  );

  it.each([
    'Bearer gateway-secret',
    'sk-ant-api03-gateway-secret',
    'local-qa-key',
    'a'.repeat(300),
  ])('omits unsafe request IDs after an interrupted response (%#)', async (requestId) => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError('terminated'));
      },
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(body, {
          headers: { 'request-id': requestId, 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValue(Response.json(messagePayload('end_turn')));
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key' },
    });
    const result = await provider.callApi('ping', tracedCall);
    expect(result.error).toContain('may already have been billed');
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(requestId);
    await tracerProvider.forceFlush();
    const chatSpan = exporter
      .getFinishedSpans()
      .find((span) => span.name === 'chat claude-sonnet-4-6');
    expect(chatSpan?.attributes['anthropic.request.id']).toBeUndefined();
  });

  it('still retries connection failures before headers and transient HTTP failures', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(
        new Response(null, { status: 503, headers: { 'retry-after-ms': '1' } }),
      )
      .mockResolvedValue(Response.json(messagePayload('end_turn')));
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key' },
    });

    expect(await provider.callApi('ping')).toMatchObject({ output: 'pong' });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('keeps trace context out of the response cache key and records cached responses', async () => {
    enableCache();
    const { baseUrl, requests } = await createMessagesServer({});
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      label: 'sdk-transport-cache-key',
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl },
    });
    try {
      const first = await provider.callApi('ping', tracedCall);
      exporter.reset();
      const second = await provider.callApi('ping', {
        ...tracedCall,
        traceparent: '00-1af7651916cd43dd8448eb211c80319c-c7ad6b7169203331-01',
      });

      expect(first.cached).toBeFalsy();
      expect(second).toMatchObject({ output: 'pong', cached: true });
      expect(requests).toHaveLength(1);
      await tracerProvider.forceFlush();
      expect(exporter.getFinishedSpans()).toMatchObject([
        {
          attributes: {
            'gen_ai.response.id': 'msg_local',
            'gen_ai.response.model': 'claude-sonnet-4-6',
            'anthropic.message.stop_reason': 'end_turn',
          },
        },
      ]);
    } finally {
      await clearCache();
    }
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('decodes fragmented large SSE messages with %s framing', async (_name, lineEnding) => {
    const output = `${'a'.repeat(64 * 1024)}🦊${'b'.repeat(64 * 1024)}`;
    const sse = messageEvents(output)
      .map(
        (event) =>
          `event: ${event.type}${lineEnding}data: ${JSON.stringify(event)}${lineEnding}${lineEnding}`,
      )
      .join('');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fragmentedResponse(sse));
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      id: 'customer:reviewer',
      config: {
        apiKey: 'local-qa-key',
        apiBaseUrl: 'http://127.0.0.1:12345',
        stream: true,
        max_tokens: 16,
      },
    });

    const result = await provider.callApi('ping');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, options] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('http://127.0.0.1:12345/v1/messages');
    expect(options?.method).toBe('POST');
    expect(JSON.parse(options?.body as string)).toMatchObject({
      model: 'claude-sonnet-4-6',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    });
    expect(result.output).toBe(output);
    expect(result.metadata).toEqual({ model: 'claude-sonnet-4-6-20260101' });
    expect(result.error).toBeUndefined();
    expect(result.cached).not.toBe(true);
    expect(result.tokenUsage).toMatchObject({ prompt: 3, completion: 5, total: 8 });
    await tracerProvider.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      {
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: {
          'promptfoo.provider.id': 'customer:reviewer',
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.usage.input_tokens': 3,
          'gen_ai.usage.output_tokens': 5,
        },
        status: { code: SpanStatusCode.OK },
      },
    ]);
  });

  it.each(['malformed JSON', 'API error'])(
    'rejects partial streamed output after %s',
    async (kind) => {
      const partial = messageEvents('partial 🦊 output')
        .slice(0, 3)
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join('');
      const failure =
        kind === 'malformed JSON'
          ? 'event: content_block_delta\ndata: {invalid JSON\n\n'
          : `event: error\ndata: ${JSON.stringify({
              type: 'error',
              error: { type: 'api_error', message: 'local SSE fixture rejected' },
            })}\n\n`;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(fragmentedResponse(partial + failure));
      const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'local-qa-key', apiBaseUrl: 'http://127.0.0.1:12345', stream: true },
      });

      const result = await provider.callApi('ping');

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(result.error).toBeTruthy();
      if (kind === 'API error') {
        expect(result.error).toContain('local SSE fixture rejected');
      }
      expect(result.error).not.toContain('local-qa-key');
      expect(result.output).toBeUndefined();
      expect(result.cached).not.toBe(true);
      await tracerProvider.forceFlush();
      expect(exporter.getFinishedSpans()).toMatchObject([
        {
          instrumentationScope: { name: 'promptfoo.providers' },
          attributes: { 'error.type': 'provider_error' },
          status: { code: SpanStatusCode.ERROR },
        },
      ]);
    },
  );

  it('normalizes a typed image-dimension error from the installed SDK', async () => {
    const { baseUrl, requests } = await createMessagesServer({
      status: 400,
      errorPayload: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'local image fixture rejected',
          details: {
            error_code: 'image_dimensions_too_large',
            max_side_length_pixels: 8000,
            paths: ['messages.0.content.0'],
          },
        },
      },
    });
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl },
    });

    const result = await provider.callApi('ping');

    expect(requests).toHaveLength(1);
    expect(result.error).toBe(
      'API call error: local image fixture rejected, status 400, type invalid_request_error',
    );
    expect(result.output).toBeUndefined();
    expect(result.cached).not.toBe(true);
    await tracerProvider.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      {
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: { 'error.type': 'provider_error' },
        status: { code: SpanStatusCode.ERROR },
      },
    ]);
  });
});
