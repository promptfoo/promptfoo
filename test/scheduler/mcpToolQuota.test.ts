import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';

import { context, propagation, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { MCPClient } from '../../src/providers/mcp/client';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { createDeferred } from '../util/utils';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

const origin = 'https://quota.example.test';
const message = 'downstream service 429 rate limit';
const unavailable = 'downstream unavailable';
const accounting = {
  cost: 1.25,
  cached: false,
  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
};
const diagnostic = {
  returned: '[{"type":"text","text":"downstream service 429 rate limit"}]',
  protocol: 'MCP error -32603: downstream service 429 rate limit',
  thrown: 'Error: downstream service 429 rate limit',
};
type Outcome = keyof typeof diagnostic | 'success';
const modelResponse = {
  choices: [
    {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"item":"A"}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
};
const quota = { 'ratelimit-limit': '100', 'ratelimit-remaining': '0', 'ratelimit-reset': '2s' };
let controller: AbortController;
let registry: RateLimitRegistry;
let raw: OpenAiChatCompletionProvider;
let tracer: TracerProvider;
let finish: ReturnType<typeof createDeferred<void>>;
const stop = Object.assign(new Error('caller stopped'), { name: 'AbortError' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
  vi.stubEnv('OPENAI_ORGANIZATION', undefined);
  controller = new AbortController();
  finish = createDeferred<void>();
});
afterEach(async () => {
  controller.abort(stop);
  finish.resolve();
  await setImmediate();
  await raw?.cleanup();
  registry?.dispose();
  await tracer?.shutdown();
  trace.disable();
  context.disable();
  propagation.disable();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function start(outcome: Outcome, { cancel = true, throttle = false } = {}) {
  const toolMessage = throttle ? unavailable : message;
  const events: string[] = [];
  const entered = createDeferred<void>();
  const spans: ReadableSpan[] = [];
  tracer = new TracerProvider({
    spanProcessors: [
      {
        onStart() {},
        async forceFlush() {},
        async shutdown() {},
        onEnd(span) {
          if (span.name === 'execute_tool lookup') {
            events.push('span');
            spans.push(span);
            if (cancel) {
              void Promise.resolve().then(() => {
                events.push('abort');
                controller.abort(stop);
              });
            }
          }
        },
      },
    ],
  });
  registerTracerProvider(tracer);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const request = new Request(input, options);
    if (request.method === 'GET') {
      return new Response(null, { status: 405 });
    }
    if (request.method === 'DELETE') {
      return new Response(null);
    }
    const body = await request.json();
    if (request.url === origin + '/v1/chat/completions') {
      if (body.messages[0].content === 'next') {
        events.push('next');
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'other' }, finish_reason: 'stop' }],
        });
      }
      events.push('model');
      return Response.json(modelResponse, {
        headers: { 'x-request-id': 'target', ...(throttle ? quota : {}) },
      });
    }
    if (request.url !== origin + '/mcp') {
      throw new Error(request.url);
    }
    const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result });
    switch (body.method) {
      case 'initialize':
        return rpc({
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' },
        });
      case 'notifications/initialized':
        return new Response(null, { status: 202 });
      case 'tools/list':
        return rpc({
          tools: [
            {
              name: 'lookup',
              inputSchema: { type: 'object', properties: { item: { type: 'string' } } },
            },
          ],
        });
      case 'tools/call': {
        expect(body.params).toEqual({ name: 'lookup', arguments: { item: 'A' } });
        events.push('tool');
        entered.resolve();
        await finish.promise;
        if (outcome === 'protocol') {
          return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message } });
        }
        return rpc({
          content: [{ type: 'text', text: toolMessage }],
          isError: outcome !== 'success',
        });
      }
      default:
        throw new Error('Unexpected MCP request ' + body.method);
    }
  });
  if (outcome === 'thrown') {
    // Simulate a public client rejection after a completed RPC.
    const call = MCPClient.prototype.callTool;
    vi.spyOn(MCPClient.prototype, 'callTool').mockImplementation(async function (
      this: MCPClient,
      ...args
    ) {
      await call.apply(this, args);
      throw new Error(toolMessage);
    });
  }
  raw = new OpenAiChatCompletionProvider('gpt-4o-mini', {
    config: {
      apiKey: 'fixture',
      cost: 0.25,
      apiBaseUrl: origin + '/v1',
      maxRetries: 0,
      mcp: { enabled: true, servers: [{ url: origin + '/mcp' }] },
    },
  });
  registry = new RateLimitRegistry({ maxConcurrency: 1 });
  const wrapped = wrapProviderWithRateLimiting(raw, registry);
  const namespace = randomUUID();
  const call = (prompt: string, abortSignal?: AbortSignal) =>
    withCacheNamespace(namespace, () =>
      withCacheEnabled(true, () => wrapped.callApi(prompt, undefined, { abortSignal })),
    );
  const result = trace.getTracer('fixture').startActiveSpan('caller', async (span) => {
    try {
      return await call('first', controller.signal);
    } finally {
      span.end();
    }
  });
  void result.catch(() => {});
  const dispatched = Promise.race([
    entered.promise,
    result.then((value) => {
      throw new Error('No tool request: ' + value.error);
    }),
  ]);
  return { result, dispatched, events, spans, next: () => call('next') };
}
const metrics = () => Object.values(registry.getMetrics())[0];

it.each(['returned', 'protocol', 'thrown'] as const)(
  'preserves a completed %s tool error across cancellation and unblocks the same pool',
  async (mode) => {
    const run = start(mode);
    await run.dispatched;
    const next = run.next();
    await setImmediate();
    expect(metrics()).toMatchObject({ queueDepth: 1, activeRequests: 1 });
    finish.resolve();
    const result = await run.result;
    expect(result).toMatchObject({
      error:
        mode === 'thrown'
          ? expect.stringContaining(diagnostic[mode])
          : 'MCP Tool Error (lookup): ' + diagnostic[mode],
      ...accounting,
      metadata: {
        errorOrigin: 'tool',
        http: { status: 200, headers: { 'x-request-id': 'target' } },
      },
    });
    if (mode !== 'thrown') {
      expect(result.metadata?.toolCalls).toMatchObject([
        {
          id: 'call1',
          name: 'lookup',
          input: { item: 'A' },
          is_error: true,
          output: diagnostic[mode],
        },
      ]);
    }
    if (mode === 'returned') {
      expect(run.spans[0].attributes).toMatchObject({
        'tool.is_error': true,
        'error.type': 'tool_error',
      });
    }
    expect((await next).output).toBe('other');
    expect(run.events).toEqual(['model', 'tool', 'span', 'abort', 'next']);
    expect(metrics()).toMatchObject({
      rateLimitHits: 0,
      failedRequests: 1,
      completedRequests: 1,
      activeRequests: 0,
      retriedRequests: 0,
      queueDepth: 0,
    });
  },
);

it.each(['returned', 'thrown'] as const)(
  'keeps an uncancelled %s tool error in output',
  async (mode) => {
    const run = start(mode, { cancel: false });
    await run.dispatched;
    finish.resolve();
    const value = await run.result;
    expect(value).toMatchObject(accounting);
    expect(value.output).toBe('MCP Tool Error (lookup): ' + diagnostic[mode]);
    expect(value.error).toBeUndefined();
    expect(metrics()).toMatchObject({ rateLimitHits: 0, completedRequests: 1 });
  },
);

it.each(['returned', 'thrown'] as const)(
  'keeps genuine model quota after a %s tool error',
  async (mode) => {
    const run = start(mode, { throttle: true });
    await run.dispatched;
    const next = run.next();
    finish.resolve();
    expect(await run.result).toMatchObject({
      ...accounting,
      error: expect.stringContaining(unavailable),
      metadata: { errorOrigin: 'tool', http: { status: 200 } },
    });
    expect(metrics()).toMatchObject({ queueDepth: 1, activeRequests: 0 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(run.events).not.toContain('next');
    await vi.advanceTimersByTimeAsync(1);
    expect((await next).output).toBe('other');
  },
);

it.each(['returned', 'thrown'] as const)(
  'preserves the %s diagnostic with adaptive scheduling disabled',
  async (mode) => {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
    const run = start(mode);
    await run.dispatched;
    finish.resolve();
    expect(await run.result).toMatchObject({
      ...accounting,
      error: expect.stringContaining(message),
      metadata: { errorOrigin: 'tool', http: { status: 200 } },
    });
    expect(registry.getMetrics()).toEqual({});
  },
);

it.each(['pending error', 'completed success'] as const)(
  'returns cancellation for %s',
  async (phase) => {
    const run = start(phase === 'pending error' ? 'returned' : 'success');
    await run.dispatched;
    if (phase === 'pending error') {
      controller.abort(stop);
    } else {
      finish.resolve();
    }
    await expect(run.result).rejects.toBe(stop);
    finish.resolve();
    await setImmediate();
    expect(metrics()).toMatchObject({ rateLimitHits: 0, failedRequests: 1, activeRequests: 0 });
    expect(run.events.filter((x) => x === 'tool')).toHaveLength(1);
  },
);
