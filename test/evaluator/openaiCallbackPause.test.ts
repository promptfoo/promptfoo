import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { type ApiProvider, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

const nativeFetch = globalThis.fetch;

function completedToolCall() {
  return {
    id: 'chatcmpl-callback-fixture',
    object: 'chat.completion',
    model: 'gpt-4o-mini',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call-write',
              type: 'function',
              function: { name: 'write_record', arguments: '{"value":"stored"}' },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
}

describeCancellationEvaluator('OpenAI callback pause accounting', () => {
  let server: Server;
  let url: string;
  let requests: number;
  let handleRequest: (request: IncomingMessage, response: ServerResponse, body: string) => void;

  beforeEach(async () => {
    disableCache();
    requests = 0;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    handleRequest = (request, response, body) => {
      expect(request.url).toBe('/v1/chat/completions');
      expect(JSON.parse(body).tools[0].function.name).toBe('write_record');
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(completedToolCall()));
    };
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        requests += 1;
        handleRequest(request, response, body);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a loopback OpenAI address');
    }
    url = `http://127.0.0.1:${address.port}`;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      if (new URL(requestUrl).origin !== url) {
        throw new Error(`Unexpected non-fixture HTTP request: ${requestUrl}`);
      }
      return nativeFetch(input, options);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    enableCache();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  function targetWithCallback(callback: (args: string) => string | Promise<string>) {
    return new OpenAiChatCompletionProvider('gpt-4o-mini', {
      config: {
        apiBaseUrl: `${url}/v1`,
        apiKey: 'fixture-key',
        cost: 0.05,
        tools: [
          {
            type: 'function',
            function: {
              name: 'write_record',
              parameters: { type: 'object', properties: { value: { type: 'string' } } },
            },
          },
        ],
        // The runtime adapter also accepts synchronous callbacks.
        functionToolCallbacks: { write_record: callback as (args: string) => Promise<string> },
      },
    });
  }

  function suiteFor(
    target: ApiProvider,
    provider: ApiProvider = new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'seeded question' }] },
    }),
  ): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('OpenAI callback pause fixture')],
      defaultTest: { provider },
      tests: [{}],
    };
  }

  it.each([
    { asyncCallback: false, calls: 1 },
    { asyncCallback: true, calls: 1 },
    { asyncCallback: false, calls: 2 },
  ])(
    'retains completed callbacks and paid model response without replay (async: $asyncCallback, calls: $calls)',
    async ({ asyncCallback, calls }) => {
      const controller = new AbortController();
      const reason = new Error('pause as the callback completes');
      const writes: string[] = [];
      const complete = (args: string) => {
        writes.push(JSON.parse(args).value);
        if (writes.length === calls) {
          controller.abort(reason);
        }
        return 'record stored';
      };
      if (calls > 1) {
        handleRequest = (_request, response) => {
          const data = completedToolCall();
          data.choices[0].message.tool_calls.push({
            ...data.choices[0].message.tool_calls[0],
            id: 'call-write-second',
          });
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(data));
        };
      }
      const callback = vi.fn(asyncCallback ? async (args: string) => complete(args) : complete);
      const target = targetWithCallback(callback);
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(writes).toEqual(Array(calls).fill('stored'));
      expect(callback).toHaveBeenCalledTimes(calls);
      expect(requests).toBe(1);
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        cost: 0.25,
        response: {
          output: Array(calls).fill('record stored').join('\n'),
          cost: 0.25,
          incurredCost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(writes).toEqual(Array(calls).fill('stored'));
      expect(callback).toHaveBeenCalledTimes(calls);
      expect(requests).toBe(1);
    },
  );

  it.each(['model request', 'callback'] as const)(
    'keeps an unfinished first %s resumable and ignores its late result',
    async (stage) => {
      const controller = new AbortController();
      const reason = new Error(`pause unfinished ${stage}`);
      const started = createDeferred<void>();
      const release = createDeferred<string>();
      let resuming = false;
      const completedRequest = handleRequest;
      if (stage === 'model request') {
        handleRequest = (request, response, body) => {
          if (resuming) {
            completedRequest(request, response, body);
          } else {
            started.resolve();
          }
        };
      }
      const callback = vi.fn(() => {
        if (stage === 'callback' && !resuming) {
          started.resolve();
          return release.promise;
        }
        return 'record stored';
      });
      const target = targetWithCallback(callback);
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await started.promise;
        controller.abort(reason);
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        expect(callback).toHaveBeenCalledTimes(stage === 'callback' ? 1 : 0);
        release.resolve('late callback result');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await record.getResults()).toHaveLength(0);
        resuming = true;
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain('record stored');
        expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
        expect(callback).toHaveBeenCalledTimes(stage === 'callback' ? 2 : 1);
        expect(requests).toBe(2);
      } finally {
        controller.abort(reason);
        release.resolve('late callback result');
        await pending;
      }
    },
  );

  it.each(['Error', 'TimeoutError'])(
    'preserves an independent callback %s during cancellation',
    async (name) => {
      const controller = new AbortController();
      const failure = Object.assign(new Error('independent callback failure'), { name });
      const callback = vi.fn(() => {
        controller.abort(new Error('simultaneous caller pause'));
        throw failure;
      });
      const suite = suiteFor(targetWithCallback(callback));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(false);
      expect(rows[0].response?.error).toContain(`${name}: independent callback failure`);
      expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(callback).toHaveBeenCalledOnce();
      expect(requests).toBe(1);
    },
  );

  it('does not record an auxiliary OpenAI callback as target work', async () => {
    const controller = new AbortController();
    const reason = new Error('pause a completed auxiliary callback');
    const callback = vi.fn(() => {
      controller.abort(reason);
      return 'auxiliary result';
    });
    const target = targetWithCallback(callback);
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-openai-operation',
      callApi: (prompt, context, options) => target.callApi(prompt, context, options),
    };
    const suite = suiteFor(target, auxiliary);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(callback).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });

  it('keeps normal callback completion unchanged', async () => {
    const callback = vi.fn(() => 'record stored');
    const target = targetWithCallback(callback);
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(true);
    expect(rows[0].response?.output).toContain('record stored');
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(callback).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });
});
