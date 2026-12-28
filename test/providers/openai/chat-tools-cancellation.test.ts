import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as esm from '../../../src/esm';
import logger from '../../../src/logger';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import * as shared from '../../../src/providers/shared';
import { createDeferred } from '../../util/utils';
import { withoutCache } from './shared';

import type { OpenAiChatConfig } from '../../../src/providers/openai/config';

const calls = ['first', 'second'].map((name) => ({
  id: 'call-' + name,
  type: 'function',
  function: { name, arguments: '{}' },
}));
const both = { tool_calls: calls };

function provider(config: OpenAiChatConfig) {
  return new OpenAiChatCompletionProvider('fixture', {
    config: { apiKey: 'key', maxRetries: 0, ...config },
  });
}

function ask(target: OpenAiChatCompletionProvider, signal: AbortSignal, message: object = both) {
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(
    Response.json({
      choices: [{ message, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }),
  );
  return target.callApi('fixture', undefined, { abortSignal: signal });
}

function hold<T>() {
  const started = createDeferred<void>();
  const result = createDeferred<T>();
  return {
    start() {
      started.resolve();
      return result.promise;
    },
    started: started.promise,
    result: result.promise,
    resolve: result.resolve,
    reject: result.reject,
  };
}

async function cancel(controller: AbortController, pending: Promise<unknown>, cause: unknown) {
  controller.abort(cause);
  await expect(Promise.race([pending, nextTurn()])).rejects.toMatchObject({
    name: 'AbortError',
    cause,
  });
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
}

aroundEach(withoutCache);
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  vi.spyOn(logger, 'error').mockImplementation(() => logger);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Chat function callback cancellation', () => {
  it.each([
    [both, 'success'],
    [both, 'independent failure'],
    [{ tool_calls: [calls[0]] }, 'caller failure'],
    [{ function_call: calls[0].function }, 'success'],
  ] as const)('rejects before the callback in %j settles with %s', async (message, outcome) => {
    const first = hold<string>();
    const second = vi.fn();
    const target = provider({ functionToolCallbacks: { first: first.start, second } });
    const controller = new AbortController();
    const pending = ask(target, controller.signal, message);
    const cause = new Error('Stop callback');
    await first.started;
    try {
      await cancel(controller, pending, cause);
      if (outcome === 'independent failure') {
        first.reject(new Error('Late failure'));
      } else if (outcome === 'caller failure') {
        first.reject(cause);
      }
    } finally {
      first.resolve('Late success');
      await nextTurn();
    }
    expect(second).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])(
    'runs the callback only for the next caller after an abandoned import (late %s)',
    async (outcome) => {
      const module = hold<() => string>();
      const callback = vi.fn(() => 'Loaded');
      const load = vi
        .spyOn(esm, 'importModule')
        .mockImplementationOnce(module.start)
        .mockResolvedValue(callback);
      const target = provider({ functionToolCallbacks: { first: 'file://callback.js' } });
      const controller = new AbortController();
      const pending = ask(target, controller.signal);
      await module.started;
      try {
        await cancel(controller, pending, 'stop');
      } finally {
        if (outcome === 'success') {
          module.resolve(callback);
        } else {
          module.reject(new Error('late import failure'));
        }
        await nextTurn();
      }
      expect(callback).not.toHaveBeenCalled();
      expect((await ask(target, new AbortController().signal)).output).toBe('Loaded');
      expect(load).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 2);
      expect(logger.error).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledOnce();
    },
  );

  it.each(['resolve', 'reject'])(
    'honors cancellation initiated by a callback before %s',
    async (settlement) => {
      const controller = new AbortController();
      const reason = new Error('stopped');
      const second = vi.fn();
      const late = hold<string>();
      const first = () => {
        controller.abort(reason);
        return late.start();
      };
      const target = provider({ functionToolCallbacks: { first, second } });
      const pending = ask(target, controller.signal);
      await late.started;
      try {
        await expect(Promise.race([pending, nextTurn()])).rejects.toMatchObject({
          name: 'AbortError',
          message: reason.message,
          cause: reason,
        });
        if (settlement === 'reject') {
          late.reject(new Error('callback observed cancellation', { cause: reason }));
        }
      } finally {
        late.resolve('completed');
        await nextTurn();
      }
      expect(second).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it.each(['Error', 'AbortError', 'AbortException'])(
    'reports the independent %s when another observer aborts upon callback rejection',
    async (name) => {
      const controller = new AbortController();
      const first = hold<string>();
      const second = vi.fn();
      const failure = Object.assign(new Error('callback failed'), { name });
      const target = provider({ functionToolCallbacks: { first: first.start, second } });
      const pending = ask(target, controller.signal);
      await first.started;
      const abort = first.result.catch(() => controller.abort());
      first.reject(failure);
      await abort;
      expect(await pending).toMatchObject({
        error: expect.stringContaining(String(failure)),
        metadata: { errorOrigin: 'tool', http: { status: 200 } },
        tokenUsage: { total: 5 },
      });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(failure.message));
      expect(second).not.toHaveBeenCalled();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it('falls back to the original calls and stops dispatch after a callback-local abort', async () => {
    const first = vi.fn().mockRejectedValue(new DOMException('Local failure', 'AbortError'));
    const second = vi.fn();
    const controller = new AbortController();
    const result = await ask(
      provider({ functionToolCallbacks: { first, second } }),
      controller.signal,
    );
    expect(result).toMatchObject({ output: calls, metadata: { http: { status: 200 } } });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Local failure'));
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

const failed = { content: [{ type: 'text' as const, text: 'Denied' }], isError: true };
const succeeded = { content: [{ type: 'text' as const, text: 'Ready' }] };
const firstOutput = '[{"type":"text","text":"Denied"}]';
const secondOutput = '[{"type":"text","text":"Ready"}]';
const failureEntry = {
  id: 'call-first',
  name: 'first',
  input: {},
  output: firstOutput,
  is_error: true,
};

describe('Chat MCP tool cancellation', () => {
  let target: OpenAiChatCompletionProvider;
  beforeEach(() => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue();
    vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({
      tools: ['first', 'second'].map((name) => ({
        name,
        inputSchema: { type: 'object' as const },
      })),
    });
    target = provider({ mcp: { enabled: true, servers: [{ url: 'https://mcp.fixture.test' }] } });
  });
  afterEach(async () => {
    await target.cleanup();
  });

  it.each([
    [calls, 'success'],
    [calls, 'failure'],
    [[calls[0]], 'rejection'],
  ] as const)('cancels the SDK before %j settles with %s', async (tool_calls, outcome) => {
    const first = hold<typeof succeeded>();
    const call = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(first.start);
    const controller = new AbortController();
    const pending = ask(target, controller.signal, { tool_calls });
    await first.started;
    const signal = call.mock.calls[0][2]?.signal;
    try {
      expect(signal?.aborted).toBe(false);
      await cancel(controller, pending, 'stop');
      expect(signal?.aborted).toBe(true);
      if (outcome === 'rejection') {
        first.reject(new Error('Late SDK failure'));
      } else if (outcome === 'failure') {
        first.resolve(failed);
      }
    } finally {
      first.resolve(succeeded);
      await nextTurn();
    }
    expect(call).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([failed, new Error('SDK failed')])(
    'preserves an SDK failure selected just before the caller aborts (%j)',
    async (failure) => {
      const call = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(async () => {
        if (failure instanceof Error) {
          throw failure;
        }
        return failure;
      });
      const controller = new AbortController();
      // Interleave after the SDK wait has settled and before MCP consumes that result.
      const realWait = shared.waitForPromiseWithAbort;
      const stopAfterFailure = (value: unknown) => {
        if (value === failure) {
          controller.abort();
        }
      };
      vi.spyOn(shared, 'waitForPromiseWithAbort').mockImplementation(
        <T>(promise: PromiseLike<T>, signal?: AbortSignal | null) => {
          const wait = realWait(promise, signal);
          void wait.then(stopAfterFailure, stopAfterFailure);
          return wait;
        },
      );

      const result = await ask(target, controller.signal);
      expect(controller.signal.aborted).toBe(true);
      const output = failure instanceof Error ? 'SDK failed' : firstOutput;
      expect(result).toMatchObject({
        error: 'MCP Tool Error (first): ' + output,
        tokenUsage: { total: 5 },
        metadata: { http: { status: 200 }, toolCalls: [{ ...failureEntry, output }] },
      });
      expect(call).toHaveBeenCalledOnce();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it('continues after a tool failure for a live caller, recording each result', async () => {
    vi.spyOn(Client.prototype, 'callTool')
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(succeeded);
    const controller = new AbortController();
    const result = await ask(target, controller.signal);
    expect(result).toMatchObject({
      output:
        'MCP Tool Error (first): ' + firstOutput + '\nMCP Tool Result (second): ' + secondOutput,
      metadata: {
        http: { status: 200 },
        toolCalls: [
          failureEntry,
          { id: 'call-second', name: 'second', input: {}, output: secondOutput, is_error: false },
        ],
      },
      tokenUsage: { total: 5 },
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});
