import { setImmediate } from 'node:timers/promises';

import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import {
  OllamaChatProvider,
  OllamaCompletionProvider,
  OllamaEmbeddingProvider,
} from '../../src/providers/ollama';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import * as util from '../../src/util/index';
import { createDeferred } from '../util/utils';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

const http = mockHttp('OLLAMA_');
const request = () => http.mock.lastCall![0];
const model = 'llama3.3:8b';
const schema = { type: 'object', properties: { capital: { type: 'string' } } };

function reply(data: unknown, options?: ResponseInit) {
  http.mockResolvedValueOnce(
    typeof data === 'string' ? new Response(data, options) : Response.json(data, options),
  );
}

function stream(...chunks: object[]) {
  reply(chunks.map((chunk) => JSON.stringify(chunk)).join('\n') + '\n', {
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

aroundEach((run) => withFetchRetryContext(0, () => withCompletedCache(run)));
afterEach(() => vi.restoreAllMocks());

const host = 'https://ollama.example';
const proxy = host + '/proxy';
it.each([
  [host, host],
  [host + '/', host],
  [proxy, proxy],
  [proxy + '/', proxy],
  [proxy + '///', proxy],
])('addresses the three Ollama APIs under %s', async (base, expected) => {
  const options = { env: { OLLAMA_BASE_URL: base } };
  stream({ response: 'completion', done: true });
  expect((await new OllamaCompletionProvider(model, options).callApi('hi')).output).toBe(
    'completion',
  );
  stream({ message: { content: 'chat' }, done: true });
  expect((await new OllamaChatProvider(model, options).callApi('hi')).output).toBe('chat');
  reply({ embeddings: [[0.5]] });
  expect(
    (await new OllamaEmbeddingProvider(model, options).callEmbeddingApi('hi')).embedding,
  ).toEqual([0.5]);
  expect(http.mock.calls.map(([request]) => request.url)).toEqual([
    expected + '/api/generate',
    expected + '/api/chat',
    expected + '/api/embed',
  ]);
});

describe.each([
  {
    id: 'ollama:' + model,
    canonical: 'ollama:completion:' + model,
    endpoint: 'generate',
    operation: 'text_completion',
    cacheRead: 0,
    Provider: OllamaCompletionProvider,
    text: (response: unknown, thinking?: unknown) => ({ response, thinking }),
  },
  {
    id: 'ollama:chat:' + model,
    canonical: 'ollama:chat:' + model,
    endpoint: 'chat',
    operation: 'chat',
    cacheRead: 53,
    Provider: OllamaChatProvider,
    text: (content: unknown, thinking?: unknown) => ({ message: { content, thinking } }),
  },
])('Ollama /api/$endpoint', ({ id, canonical, endpoint, operation, cacheRead, Provider, text }) => {
  it('uses terminal usage after mixed frames and distinguishes a KV hit from a replay', async () => {
    const provider = await loadApiProvider(id);
    stream(
      { ...text('test'), done: false, prompt_eval_count: 8 },
      { ...text({ a: 1 }, [1, 2]), done: false },
      {
        ...text(' response', { a: 1 }),
        done: true,
        done_reason: 'length',
        prompt_eval_count: 54,
        prompt_eval_cached_count: cacheRead,
        eval_count: 25,
      },
    );
    const fresh = await provider.callApi('hi');
    const usage = {
      prompt: 54,
      completion: 25,
      total: 79,
      completionDetails: { cacheReadInputTokens: cacheRead },
    };
    expect(fresh).toEqual({
      output: 'test response',
      finishReason: 'length',
      cached: false,
      tokenUsage: { ...usage, numRequests: 1 },
    });
    const custom = await loadApiProvider(id, { options: { id: 'custom-id' } });
    const spans = installTracerSpy();
    const replay = await custom.callApi('hi', {
      prompt: { raw: 'hi', label: 'hi' },
      vars: {},
      test: { vars: { __testIdx: 99 } },
      testIdx: 7,
    });
    expect(replay).toEqual({
      output: 'test response',
      finishReason: 'length',
      cached: true,
      tokenUsage: { ...usage, cached: 79, numRequests: 0, incurredTokenUsage: {} },
    });
    expect(spans[0].name).toBe(operation + ' llama3.3:8b');
    expect(spans[0].attributes).toMatchObject({
      'gen_ai.provider.name': 'ollama',
      'gen_ai.operation.name': operation,
      'gen_ai.response.finish_reasons': ['length'],
      'gen_ai.usage.cache_read.input_tokens': cacheRead,
      'promptfoo.cache_hit': true,
      'promptfoo.test.index': 7,
      'promptfoo.provider.id': 'custom-id',
      'promptfoo.usage.cached_response_tokens': 79,
    });
    expect(http).toHaveBeenCalledOnce();
    expect(request().url).toBe('http://localhost:11434/api/' + endpoint);
    const body = await request().json();
    expect(body.model).toBe('llama3.3:8b');
    expect(provider.id()).toBe(canonical);
    expect(body).not.toHaveProperty('think');
  });

  it('keeps the first terminal usage and reads all text from its own channel', async () => {
    stream(
      {
        response: 'completion',
        message: { content: 'chat' },
        done: true,
        done_reason: 'length',
        eval_count: 4,
      },
      { ...text('!', 'thought'), done: true, done_reason: 'stop', eval_count: 50 },
    );
    expect(await new Provider(model).callApi('hi')).toEqual({
      output: 'Thinking: thought\n\n' + (endpoint === 'chat' ? 'chat!' : 'completion!'),
      cached: false,
      finishReason: 'length',
      tokenUsage: { prompt: 0, completion: 4, total: 4, numRequests: 1 },
    });
  });

  it('shows accumulated reasoning when the token budget expires before the answer', async () => {
    stream(
      { ...text('', 'Let me '), done: false },
      { ...text('', 'reason.'), done: false },
      { ...text(''), done: true, done_reason: 'length', eval_count: 32 },
    );
    expect(await new Provider('qwen3').callApi('hi')).toEqual({
      cached: false,
      output: 'Thinking: Let me reason.',
      finishReason: 'length',
      tokenUsage: { prompt: 0, completion: 32, total: 32, numRequests: 1 },
    });
  });

  it('shows thinking by default and can hide it on a replay of the same response', async () => {
    stream(
      { ...text('', 'Short.'), done: false },
      { ...text('Hi!'), done: true, done_reason: 'stop', prompt_eval_count: 26 },
    );
    expect(await new Provider('qwen3').callApi('hi')).toEqual({
      cached: false,
      output: 'Thinking: Short.\n\nHi!',
      finishReason: 'stop',
      tokenUsage: { prompt: 26, completion: 0, total: 26, numRequests: 1 },
    });

    const debug = vi.spyOn(logger, 'debug');
    const config = { showThinking: false, basePath: '/x' };
    const result = await new Provider('qwen3', { config }).callApi('hi');
    expect(result).toMatchObject({ output: 'Hi!', cached: true });
    expect(http).toHaveBeenCalledOnce();
    expect(debug.mock.calls.map(([msg]) => msg)).not.toContainEqual(
      expect.stringContaining('Ignoring unsupported config keys'),
    );
  });

  it('returns empty text when none of the text fields are readable', async () => {
    stream({ ...text({ a: 1 }, [1, 2]), done: true });
    expect(await new Provider('qwen3').callApi('hi')).toEqual({ output: '', cached: false });
  });

  it('skips a request canceled before dispatch', async () => {
    const fetch = vi.spyOn(cache, 'fetchWithCache');
    const abortSignal = AbortSignal.abort(new Error('canceled before dispatch'));
    await expect(new Provider(model).callApi('hi', undefined, { abortSignal })).rejects.toThrow(
      'canceled before dispatch',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('propagates cancellation to the active request', async () => {
    const controller = new AbortController();
    const reason = new Error('canceled during dispatch');
    const held = holdRequest(http);
    const fetch = vi.spyOn(cache, 'fetchWithCache');
    const call = cache.withCacheEnabled(false, () =>
      new Provider(model).callApi('hi', undefined, { abortSignal: controller.signal }),
    );
    const signal = await held.started;
    controller.abort(reason);
    await expect(call).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(fetch.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(signal.aborted).toBe(true);
    expect(http).toHaveBeenCalledOnce();
  });

  function pauseAfterDelivery() {
    const controller = new AbortController();
    const fetch = cache.fetchWithCache;
    vi.spyOn(cache, 'fetchWithCache').mockImplementationOnce(async (...args) => {
      const result = await fetch(...args);
      controller.abort(new Error('pause after delivery'));
      return result;
    });
    return controller.signal;
  }

  it('reports a successful target exactly once', async () => {
    const provider = new Provider(model);
    const onTargetResponse = vi.fn();
    stream({ ...text('answer'), done: true, prompt_eval_count: 2, eval_count: 3 });
    const result = await withProviderCallExecutionContext({ onTargetResponse }, () =>
      callTargetProvider(provider, 'hi', undefined, { abortSignal: new AbortController().signal }),
    );
    expect(result).toMatchObject({ output: 'answer', tokenUsage: { total: 5, numRequests: 1 } });
    expect(onTargetResponse).toHaveBeenCalledOnce();
    expect(onTargetResponse).toHaveBeenCalledWith('hi', result);
  });

  it.each([true, false])(
    'records delivered generation only for its own target (%s)',
    async (target) => {
      const provider = new Provider(model);
      const abortSignal = pauseAfterDelivery();
      const onTargetResponse = vi.fn();
      stream({ ...text('answer'), done: true, prompt_eval_count: 2, eval_count: 3 });
      const call = withProviderCallExecutionContext(
        { targetProvider: target ? provider : undefined, onTargetResponse },
        () => provider.callApi('hi', undefined, { abortSignal }),
      );
      await expect(call).rejects.toMatchObject({
        name: 'AbortError',
        message: 'pause after delivery',
      });
      if (target) {
        expect(onTargetResponse).toHaveBeenCalledOnce();
        expect(onTargetResponse).toHaveBeenCalledWith(
          'hi',
          expect.objectContaining({
            output: 'answer',
            tokenUsage: expect.objectContaining({ total: 5 }),
          }),
        );
      } else {
        expect(onTargetResponse).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['partial', 'empty'])(
    'does not record %s output as a completed generation',
    async (kind) => {
      const provider = new Provider(model);
      const onTargetResponse = vi.fn();
      const partial = kind === 'partial';
      reply(partial ? JSON.stringify({ ...text('start'), done: false }) : '');
      const abortSignal = pauseAfterDelivery();
      const call = withProviderCallExecutionContext(
        { targetProvider: provider, onTargetResponse },
        () => provider.callApi('hi', undefined, { abortSignal }),
      );
      await expect(call).rejects.toMatchObject({
        name: 'AbortError',
        message: 'pause after delivery',
      });
      expect((await provider.callApi('hi')).output).toBe(partial ? 'start' : '');
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('honors cancellation as the response arrives', async () => {
    const controller = new AbortController();
    const reason = new Error('canceled on delivery');
    vi.spyOn(cache, 'fetchWithCache').mockImplementationOnce(async () => {
      controller.abort(reason);
      return {
        data: JSON.stringify({ ...text('hi'), done: true }),
        cached: false,
        status: 200,
        statusText: 'OK',
      };
    });
    await expect(
      new Provider(model).callApi('hi', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
  });

  it('stops waiting for cache eviction after cancellation', async () => {
    const controller = new AbortController();
    const reason = new Error('canceled during cache eviction');
    const eviction = createDeferred<void>();
    const remove = vi.fn(() => eviction.promise);
    vi.spyOn(cache, 'fetchWithCache').mockResolvedValueOnce({
      data: '{"error":"generation failed"}',
      cached: false,
      status: 200,
      statusText: 'OK',
      deleteFromCache: remove,
    });
    const call = new Provider(model).callApi('hi', undefined, { abortSignal: controller.signal });
    try {
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      controller.abort(reason);
      await expect(Promise.race([call, setImmediate()])).rejects.toMatchObject({
        name: 'AbortError',
        cause: reason,
      });
    } finally {
      eviction.resolve();
    }
  });

  it('reports transport failures', async () => {
    http.mockRejectedValueOnce(new Error('unreachable'));
    expect((await new Provider('qwen3').callApi('hi')).error).toContain('unreachable');
  });

  it('rejects invalid JSON', async () => {
    reply('invalid json');
    expect((await new Provider('qwen3').callApi('hi')).error).toContain(
      'Ollama API response error',
    );
  });

  it('recovers on an identical request after an error interrupts an HTTP 200 stream', async () => {
    const provider = new Provider('qwen3');
    stream({ ...text('Partial'), done: false }, { error: 'transient failure' });
    stream({ ...text('recovered'), done: true });
    expect(await provider.callApi('hi')).toEqual({ error: 'Ollama error: transient failure' });
    expect(await provider.callApi('hi')).toEqual({ cached: false, output: 'recovered' });
  });

  it('surfaces the HTTP status and JSON error detail', async () => {
    reply('{"error":"unknown model"}', { status: 404, statusText: 'Not Found' });
    expect(await new Provider('qwen3').callApi('hi')).toEqual({
      error: 'Ollama API error: 404 Not Found: unknown model',
    });
  });

  it('places thinking, truncation and a schema outside the model options', async () => {
    const warn = vi.spyOn(logger, 'warn');
    stream(
      { ...text('{"capital":'), done: false, prompt_eval_count: 8 },
      { ...text('"Lima"}'), done: true, prompt_eval_count: 26, eval_count: 259 },
    );
    const controls = { think: false, truncate: true, format: schema, keep_alive: '5m' };
    const config = { ...controls, temperature: 0.5 };
    expect(await new Provider('qwen3', { config }).callApi('hi')).toEqual({
      output: '{"capital":"Lima"}',
      cached: false,
      tokenUsage: { prompt: 26, completion: 259, total: 285, numRequests: 1 },
    });
    const body = await request().json();
    expect(body).toMatchObject(controls);
    expect(body.options).toEqual({ temperature: 0.5 });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('Ollama completion', () => {
  it.each([
    [300, 'Multiple Choices', '', 'Ollama API error: 300 Multiple Choices'],
    [
      502,
      'Bad Gateway',
      '<html>offline</html>',
      'Ollama API error: 502 Bad Gateway: <html>offline</html>',
    ],
  ] as const)('reports HTTP %i with a non-JSON body', async (status, statusText, data, error) => {
    reply(data, { status, statusText });
    const provider = new OllamaCompletionProvider('qwen3');
    const result = await cache.withCacheEnabled(false, () => provider.callApi('hi'));
    expect(result.error).toBe(error);
  });

  it('places generate-only controls alongside the prompt', async () => {
    stream({ response: 'hi', done: true });
    const config = {
      think: true,
      truncate: false,
      format: 'json' as const,
      suffix: 'return result',
      system: 'Be terse.',
      template: '{{ .Prompt }}',
      raw: true,
    };
    const provider = await loadApiProvider('ollama:completion:' + model, { options: { config } });
    await provider.callApi('hi');
    const body = await request().json();
    expect(body).toMatchObject({ model, prompt: 'hi', stream: false, ...config });
    expect(provider.id()).toBe('ollama:completion:llama3.3:8b');
    expect(body.options ?? {}).toEqual({});
  });
});

describe('Ollama chat', () => {
  it('stops waiting for tool definitions before sending a request', async () => {
    const controller = new AbortController();
    const loader = vi
      .spyOn(util, 'maybeLoadToolsFromExternalFile')
      .mockReturnValueOnce(new Promise(() => {}));
    const provider = new OllamaChatProvider(model, { config: { tools: [] } });
    const call = provider.callApi('hi', undefined, { abortSignal: controller.signal });
    await vi.waitFor(() => expect(loader).toHaveBeenCalledWith([], undefined, controller.signal));
    controller.abort(new Error('canceled tool loader'));
    await expect(call).rejects.toThrow('canceled tool loader');
    expect(http).not.toHaveBeenCalled();
  });

  it('merges passthrough options and preserves top-level passthrough fields', async () => {
    stream({ message: { content: 'hi' } });
    const provider = new OllamaChatProvider('qwen3', {
      config: {
        temperature: 0.5,
        num_predict: 64,
        think: 'max',
        truncate: false,
        format: schema,
        passthrough: { format: 'json', options: { temperature: 0, min_p: 0.1 } },
      },
    });
    await provider.callApi('hi');
    const body = await request().json();
    expect(body).toMatchObject({ think: 'max', truncate: false, format: 'json' });
    expect(body.options).toEqual({ temperature: 0, num_predict: 64, min_p: 0.1 });
  });

  it('forwards current and legacy native options while filtering unknown keys', async () => {
    stream({ message: { content: 'hi' } });
    const warn = vi.spyOn(logger, 'warn');
    const config = {
      suffix: 'X',
      system: 'terse',
      raw: true,
      think: true,
      format: 'json' as const,
      min_p: 0.05,
      draft_num_predict: 4,
      mirostat: 2,
      tfs_z: 1,
      useNUMA: true,
      max_tokens: 99,
    };
    await new OllamaChatProvider('qwen3', { config }).callApi('hi');
    const body = await request().json();
    expect(body).toEqual({
      model: 'qwen3',
      messages: [{ role: 'user', content: 'hi' }],
      think: true,
      format: 'json',
      options: { min_p: 0.05, draft_num_predict: 4, mirostat: 2, tfs_z: 1 },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/chat endpoint does not accept.*suffix/),
    );
  });

  it.each([
    { messages: [] },
    { messages: 42 },
    { messages: { role: 'user', content: 'hi' } },
    {
      messages: [
        null,
        'malformed',
        42,
        { tool_calls: 'nope' },
        { tool_calls: [null, { function: null }, { function: { name: 'f' } }] },
      ],
    },
    {
      messages: [
        {
          role: 'assistant',
          tool_calls: ['[1,2]', 'null', '42', '{oops', '', { city: 'Paris' }].map((args) => ({
            function: { name: 'f', arguments: args },
          })),
        },
      ],
    },
  ])('passes unsupported input through for server validation: $messages', async ({ messages }) => {
    stream({ message: { content: 'hi' } });
    await new OllamaChatProvider('qwen3').callApi(JSON.stringify(messages));
    expect((await request().json()).messages).toEqual(messages);
  });

  it('collects streamed calls and restores native argument objects on the following turn', async () => {
    const amsterdam = { function: { name: 'weather', arguments: { city: 'Amsterdam' } } };
    const paris = { function: { name: 'forecast', arguments: '{"city":"Paris"}' } };
    stream(
      { message: { content: 'Checking ', tool_calls: [amsterdam] }, done: false },
      { message: { content: 'weather.', tool_calls: [paris] }, done: false },
      { message: { content: '' }, done: true, prompt_eval_count: 10, eval_count: 20 },
    );
    const provider = new OllamaChatProvider('qwen3');
    const user = { role: 'user', content: 'Compare the weather' };
    const { output, tokenUsage } = await provider.callApi(user.content);
    expect(tokenUsage).toEqual({ prompt: 10, completion: 20, total: 30, numRequests: 1 });
    expect(output).toEqual({
      content: 'Checking weather.',
      tool_calls: [{ function: { name: 'weather', arguments: '{"city":"Amsterdam"}' } }, paris],
    });

    const tool = { role: 'tool', tool_name: 'forecast', content: 'Rain in Paris.' };
    // Include an already native call next to the string returned by the model.
    const history = [
      user,
      { role: 'assistant', content: output.content, tool_calls: [amsterdam, output.tool_calls[1]] },
      tool,
    ];
    stream({ message: { content: 'Bring an umbrella.' }, done: true });
    expect((await provider.callApi(JSON.stringify(history))).output).toBe('Bring an umbrella.');
    expect((await request().json()).messages).toEqual([
      user,
      {
        role: 'assistant',
        content: 'Checking weather.',
        tool_calls: [amsterdam, { function: { name: 'forecast', arguments: { city: 'Paris' } } }],
      },
      tool,
    ]);
  });

  it('keeps tool-only output structured with thinking, malformed siblings and absent arguments', async () => {
    const tools = ['clock', 'date'].map((name) => ({
      type: 'function',
      function: { name, parameters: { type: 'object', properties: {} } },
    }));
    stream(
      { message: { thinking: 'Deciding.' }, done: false },
      { message: { tool_calls: [null, { function: { name: 'clock' } }] }, done: false },
      { message: { tool_calls: [{ function: { name: 'date', arguments: null } }] }, done: false },
      { done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 20 },
    );
    const provider = new OllamaChatProvider('qwen3', {
      config: { tools, passthrough: { tools: [] } },
    });
    const result = await provider.callApi('Check the time and date');
    expect(result.output).toEqual([
      { function: { name: 'clock', arguments: '{}' } },
      { function: { name: 'date', arguments: '{}' } },
    ]);
    expect(result.finishReason).toBe('stop');
    expect(result.tokenUsage).toEqual({ prompt: 10, completion: 20, total: 30, numRequests: 1 });
    const body = await request().json();
    expect(body.tools).toEqual(tools);
    expect(body.options).not.toHaveProperty('tools');
  });

  it('returns plain content when there are no readable tool calls', async () => {
    stream(
      { message: { content: 'hel', tool_calls: { a: 1 } } },
      {
        message: {
          content: 'lo',
          tool_calls: [null, {}, { function: null }, { function: { arguments: {} } }],
        },
        done: true,
      },
    );
    expect(await new OllamaChatProvider('qwen3').callApi('hi')).toEqual({
      output: 'hello',
      cached: false,
    });
  });
});

describe('Ollama embeddings', () => {
  it('uses /api/embed with truncation disabled and accounts for fresh and replayed requests', async () => {
    reply({ embeddings: [[0.1, 0.2]], prompt_eval_count: 4 });
    const provider = await loadApiProvider('ollama:embeddings:all-minilm:l6');
    const result = await provider.callEmbeddingApi!('test text');
    expect(request().url).toBe('http://localhost:11434/api/embed');
    expect(await request().json()).toMatchObject({
      model: 'all-minilm:l6',
      input: 'test text',
      truncate: false,
    });
    expect(result).toEqual({
      cached: false,
      embedding: [0.1, 0.2],
      tokenUsage: { prompt: 4, total: 4, numRequests: 1 },
    });

    expect(await provider.callEmbeddingApi!('test text')).toEqual({
      cached: true,
      embedding: [0.1, 0.2],
      tokenUsage: { prompt: 4, cached: 4, total: 4, numRequests: 0, incurredTokenUsage: {} },
    });
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('sends supported embedding controls and warns about format', async () => {
    const warn = vi.spyOn(logger, 'warn');
    reply({ embeddings: [[0.1]] });
    const controls = { truncate: true, dimensions: 128, keep_alive: '5m' };
    const config = { ...controls, num_ctx: 2048, format: 'json' as const };
    const provider = await loadApiProvider('ollama:embedding:all-minilm:l6', {
      options: { config },
    });
    await provider.callEmbeddingApi!('hi');
    expect(await request().json()).toEqual({
      model: 'all-minilm:l6',
      input: 'hi',
      ...controls,
      options: { num_ctx: 2048 },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/embedding endpoint does not accept.*format/),
    );
  });

  it('explains how to fix a context-length error', async () => {
    reply(
      { error: 'the input length exceeds the context length' },
      { status: 400, statusText: 'Bad Request' },
    );
    const result = await new OllamaEmbeddingProvider('all-minilm').callEmbeddingApi('hi');
    expect(result.error).toContain(
      'Ollama API error: 400 Bad Request: the input length exceeds the context length',
    );
    expect(result.error).toContain('num_ctx');
    expect(result.error).toContain('truncate');
    expect(result.embedding).toBeUndefined();
  });

  it('retains a JSON diagnostic without a native error field', async () => {
    reply({ message: 'invalid token' }, { status: 401, statusText: 'Unauthorized' });
    const result = await new OllamaEmbeddingProvider('all-minilm').callEmbeddingApi('hi');
    expect(result.error).toBe('Ollama API error: 401 Unauthorized: {"message":"invalid token"}');
  });

  it('reports transport failures', async () => {
    http.mockRejectedValueOnce(new Error('unreachable'));
    const result = await new OllamaEmbeddingProvider('all-minilm').callEmbeddingApi('hi');
    expect(result.error).toContain('unreachable');
  });

  it('reports a missing embedding', async () => {
    reply({});
    const result = await new OllamaEmbeddingProvider('all-minilm').callEmbeddingApi('hi');
    expect(result.error).toContain('No embedding found');
  });
});
