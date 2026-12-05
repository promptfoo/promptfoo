import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disableCache, enableCache, isCacheEnabled } from '../../../src/cache';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { registerTracerProvider } from '../../../src/tracing/tracerProvider';
import { mockProcessEnv } from '../../util/utils';

const servers: Server[] = [];

async function createMessagesServer(
  status: 200 | 400 | 401,
  errorPayload?: unknown,
  text = 'pong',
) {
  const requests: {
    method: string | undefined;
    url: string | undefined;
    apiKey: string | undefined;
    body: unknown;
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
      body,
    });

    const payload =
      status === 200
        ? {
            id: 'msg_local',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 1 },
          }
        : (errorPayload ?? {
            type: 'error',
            error: { type: 'authentication_error', message: 'bad key' },
          });
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);

  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function messageEvents(text: string) {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_stream',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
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

describe('Anthropic Messages SDK transport', () => {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
  });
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

  it('resolves native output settings and aliases per field through the SDK', async () => {
    const answer = { name: 'John' };
    const text = JSON.stringify(answer);
    const { baseUrl, requests } = await createMessagesServer(200, undefined, text);
    const format = {
      type: 'json_schema' as const,
      schema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        additionalProperties: false,
      },
    };
    const provider = new AnthropicMessagesProvider('claude-opus-5', {
      config: {
        apiKey: 'local-qa-key',
        apiBaseUrl: baseUrl,
        output_config: { format, effort: 'medium' },
        effort: 'low',
        thinking: { type: 'disabled' },
      },
    });
    const call = (config: Record<string, unknown>) =>
      provider.callApi('Extract a name', {
        prompt: { raw: 'Extract a name', label: 'test', config },
        vars: {},
      });
    expect((await call({})).output).toEqual(answer);
    expect(requests[0].body).toMatchObject({ output_config: { format, effort: 'medium' } });

    expect((await call({ effort: 'high' })).output).toEqual(answer);
    expect(requests[1].body).toMatchObject({ output_config: { format, effort: 'high' } });

    expect((await call({ output_config: { effort: 'max' } })).output).toEqual(answer);
    expect(requests[2].body).toMatchObject({ output_config: { format, effort: 'max' } });
    expect(requests[2].body).not.toHaveProperty('thinking');

    expect((await call({ output_config: { format: null } })).output).toBe(text);
    expect(requests[3].body).toMatchObject({ output_config: { format: null, effort: 'medium' } });

    expect(
      (await call({ output_format: undefined, extra_body: { output_config: { format } } })).output,
    ).toEqual(answer);
    expect(requests[4].body).toHaveProperty('output_config', { format });
  });

  it('sends a request and parses a response through the installed SDK', async () => {
    const { baseUrl, requests } = await createMessagesServer(200);
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl },
    });

    const result = await provider.callApi('ping');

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
    await tracerProvider.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      {
        name: 'chat claude-sonnet-4-6',
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: {
          'promptfoo.provider.id': provider.id(),
          'gen_ai.usage.input_tokens': 3,
          'gen_ai.usage.output_tokens': 1,
        },
        status: { code: SpanStatusCode.OK },
      },
    ]);
  });

  it('returns an authentication error from the installed SDK', async () => {
    const { baseUrl, requests } = await createMessagesServer(401);
    const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
      config: { apiKey: 'local-qa-key', apiBaseUrl: baseUrl },
    });

    const result = await provider.callApi('ping');

    expect(requests).toHaveLength(1);
    expect(result.error).toContain('bad key');
    expect(result.error).not.toContain('local-qa-key');
    expect(result.output).toBeUndefined();
    await tracerProvider.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      {
        name: 'chat claude-sonnet-4-6',
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: {
          'promptfoo.provider.id': provider.id(),
          'error.type': 'provider_error',
        },
        status: { code: SpanStatusCode.ERROR },
      },
    ]);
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
    expect(result.error).toBeUndefined();
    expect(result.cached).not.toBe(true);
    expect(result.tokenUsage).toMatchObject({ prompt: 3, completion: 5, total: 8 });
    await tracerProvider.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      {
        instrumentationScope: { name: 'promptfoo.providers' },
        attributes: { 'gen_ai.usage.input_tokens': 3, 'gen_ai.usage.output_tokens': 5 },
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
    const { baseUrl, requests } = await createMessagesServer(400, {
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
