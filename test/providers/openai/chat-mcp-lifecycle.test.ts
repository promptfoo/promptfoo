import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { RateLimitRegistry, wrapProviderWithRateLimiting } from '../../../src/scheduler';
import { createDeferred } from '../../util/utils';
import { configure, connect, lookup, pauseConnection } from '../mcp/stdio';
import { mockHttp } from '../mockHttp';
import { withoutCache } from './shared';

function provider(...names: string[]) {
  const servers = names.map((name) => ({ name, command: 'fixture-mcp-' + name }));
  return new OpenAiChatCompletionProvider('fixture', {
    config: { apiKey: 'key', maxRetries: 0, mcp: { enabled: true, servers } },
  });
}

function expectClosed(count: number) {
  expect(connect).toHaveBeenCalledTimes(count);
  for (const [, server] of connect.mock.calls) {
    expect(server.isConnected()).toBe(false);
  }
}

aroundEach(withoutCache);
const http = mockHttp('OPENAI_');
beforeEach(() => {
  http.mockImplementation(async () =>
    Response.json({ choices: [{ message: { content: 'Ready' } }] }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Chat MCP lifetime', () => {
  it.each([
    ['active', 'success'],
    ['pre-aborted', 'failure'],
  ] as const)(
    'cleans up abandoned startup for the %s caller after late %s',
    async (timing, outcome) => {
      connect.mockResolvedValueOnce(undefined);
      const connection = pauseConnection();
      const target = provider('stable', 'late');
      const controller = new AbortController();
      await connection.started;
      if (timing === 'pre-aborted') {
        controller.abort();
      }
      const pending = target.callApi('fixture', undefined, { abortSignal: controller.signal });
      controller.abort();
      try {
        await expect(Promise.race([pending, nextTurn()])).rejects.toBe(controller.signal.reason);
        expect(await Promise.race([target.cleanup(), nextTurn('waiting')])).toBeUndefined();
        expect(await Promise.race([target.cleanup(), nextTurn('waiting')])).toBeUndefined();
        if (outcome === 'failure') {
          connection.reject(new Error('Failed connection'));
        } else {
          connection.resolve();
        }
        await nextTurn();
        expectClosed(2);
        expect(http).not.toHaveBeenCalled();
      } finally {
        connection.resolve();
        await nextTurn();
      }
    },
  );

  it('keeps the replacement client and tools when abandoned initialization finishes late', async () => {
    const old = pauseConnection();
    const target = provider('mcp');
    await old.started;
    const controller = new AbortController();
    const pending = target.callApi('old', undefined, { abortSignal: controller.signal });
    controller.abort();
    try {
      await expect(Promise.race([pending, nextTurn()])).rejects.toBe(controller.signal.reason);
      expect(await Promise.race([target.cleanup(), nextTurn('waiting')])).toBeUndefined();
      configure.mockImplementationOnce((server) => {
        server.registerTool('current', {}, lookup);
      });
      expect((await target.callApi('new')).output).toBe('Ready');
      old.resolve();
      await nextTurn();
      expect(connect.mock.calls[1][1].isConnected()).toBe(true);
      expect((await target.callApi('again')).output).toBe('Ready');
      expect(http).toHaveBeenCalledTimes(2);
      for (const [request] of http.mock.calls) {
        expect((await request.json()).tools).toMatchObject([{ function: { name: 'current' } }]);
      }
    } finally {
      old.resolve();
      await target.cleanup();
    }
    expectClosed(2);
  });

  it.each([false, true])(
    'releases a cancelled caller’s slot while a survivor waits on the same connection (signaled=%s)',
    async (signaled) => {
      const connection = pauseConnection();
      const target = provider('shared');
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      const wrapped = wrapProviderWithRateLimiting(target, registry);
      const controller = new AbortController();
      const cause = new Error('Stop waiting');
      const pending = wrapped.callApi('first', undefined, { abortSignal: controller.signal });
      await connection.started;
      const survivorSignal = signaled ? new AbortController().signal : undefined;
      const survivor = target.callApi('second', undefined, { abortSignal: survivorSignal });
      try {
        await nextTurn();
        expect(Object.values(registry.getMetrics())).toMatchObject([{ activeRequests: 1 }]);
        controller.abort(cause);
        await expect(Promise.race([pending, nextTurn()])).rejects.toMatchObject({
          name: 'AbortError',
          cause,
        });
        expect(Object.values(registry.getMetrics())).toMatchObject([
          { activeRequests: 0, failedRequests: 1 },
        ]);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        expect(await Promise.race([survivor, nextTurn('waiting')])).toBe('waiting');
        expect(http).not.toHaveBeenCalled();
        connection.resolve();
        expect((await survivor).output).toBe('Ready');
        expect(http).toHaveBeenCalledOnce();
        if (survivorSignal) {
          expect(getEventListeners(survivorSignal, 'abort')).toHaveLength(0);
        }
      } finally {
        connection.resolve();
        await target.cleanup();
        registry.dispose();
      }
      expectClosed(1);
    },
  );

  it('can join startup after a pre-aborted caller and awaits initialized cleanup after a later cancellation', async () => {
    const connection = pauseConnection();
    const close = createDeferred<void>();
    const target = provider('mcp');
    const signal = AbortSignal.abort();
    function stopped() {
      return target.callApi('cancelled', undefined, { abortSignal: signal });
    }
    try {
      await expect(Promise.race([stopped(), nextTurn()])).rejects.toBe(signal.reason);
      const live = target.callApi('live');
      connection.resolve();
      expect((await live).output).toBe('Ready');
      await expect(stopped()).rejects.toBe(signal.reason);
      const transport = connect.mock.calls[0][2];
      const release = transport.close.bind(transport);
      vi.spyOn(transport, 'close').mockImplementationOnce(async () => {
        await close.promise;
        await release();
        // The linked SDK peer calls close back during release. Count subsequent closes separately.
        vi.mocked(transport.close).mockClear();
      });
      const cleanup = target.cleanup();
      expect(await Promise.race([cleanup, nextTurn('waiting')])).toBe('waiting');
      expect(transport.close).toHaveBeenCalledOnce();
      close.resolve();
      await cleanup;
      await target.cleanup();
      expect(transport.close).not.toHaveBeenCalled();
      expectClosed(1);
      expect(http).toHaveBeenCalledOnce();
    } finally {
      connection.resolve();
      close.resolve();
      await nextTurn();
    }
  });

  it('observes failure of eager initialization with no remaining caller and surfaces it on reuse', async () => {
    const connection = pauseConnection();
    const target = provider('late');
    const signal = AbortSignal.abort();
    await expect(target.callApi('cancelled', undefined, { abortSignal: signal })).rejects.toBe(
      signal.reason,
    );
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await connection.started;
      connection.reject(new Error('Late failure'));
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
      await expect(target.callApi('retry')).rejects.toThrow('Late failure');
      expect(http).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    await expect(target.cleanup()).rejects.toThrow('Late failure');
    expectClosed(1);
  });

  it('releases both servers after partial initialization fails and preserves the selected error', async () => {
    connect
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Second server failed'));
    const target = provider('first', 'second');
    const pending = target.callApi('fixture');
    await expect(pending).rejects.toThrow('Second server failed');
    const failure = await pending.catch((error: unknown) => error);
    expect(connect.mock.calls[0][1].isConnected()).toBe(true);
    expect(connect.mock.calls[1][1].isConnected()).toBe(false);
    await expect(target.cleanup()).rejects.toBe(failure);
    await target.cleanup();
    expectClosed(2);
    expect(http).not.toHaveBeenCalled();
  });
});

it('records successful, malformed and rejected MCP calls in order', async ({ onTestFinished }) => {
  connect.mockImplementationOnce(async (_, server) => {
    server.server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
      lookup(params.arguments),
    );
  });
  const content = [{ type: 'text', text: 'Found' }];
  lookup.mockResolvedValueOnce({ content }).mockRejectedValueOnce(new Error('Offline'));
  const name = 'lookup';
  const input = { path: 'report' };
  const calls = [
    { id: 'ok', function: { name, arguments: JSON.stringify(input) } },
    { id: 'inline', function: { name: 'read', arguments: '{}' } },
    { call_id: 'broken', function: { name, arguments: '{oops' } },
    { id: 'offline', function: { name, arguments: '{}' } },
  ];
  http.mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: calls } }] }));
  const target = provider('files');
  onTestFinished(() => target.cleanup());
  const result = await target.callApi('Read', {
    prompt: { raw: 'Read', label: 'read', config: { functionToolCallbacks: { read: () => 'Ok' } } },
    vars: {},
  });
  const syntax = expect.stringContaining('SyntaxError');
  const failure = 'MCP error -32603: Offline';
  expect(lookup.mock.calls).toEqual([[input], [{}]]);
  expect(result.output).toContain('MCP Tool Error (lookup): ' + failure);
  expect(result.metadata?.toolCalls).toEqual([
    { id: 'ok', name, input, output: JSON.stringify(content), is_error: false },
    { id: 'inline', name: 'read', input: {}, output: 'Ok', is_error: false },
    { id: 'broken', name, input: '{oops', output: syntax, is_error: true },
    { id: 'offline', name, input: {}, output: failure, is_error: true },
  ]);
});

it('sends a call to the server whose tool the model chose', async ({ onTestFinished }) => {
  lookup.mockResolvedValue({ content: [] });
  const calls = ['backup_lookup', 'lookup'].map((name) => ({
    function: { name, arguments: '{}' },
  }));
  http.mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: calls } }] }));
  const target = provider('files', 'backup');
  onTestFinished(() => target.cleanup());
  await target.callApi('Read');
  const [files, backup] = connect.mock.calls.map(([, server]) => server);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup.mock.calls[0][2]).toBe(backup);
  expect(lookup.mock.calls[1][2]).toBe(files);
});
