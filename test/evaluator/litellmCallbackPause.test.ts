import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { type ApiProvider, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

const nativeFetch = globalThis.fetch;

function completedToolCall(value = 'stored') {
  return {
    id: 'chatcmpl-litellm-callback-fixture',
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
              function: { name: 'write_record', arguments: JSON.stringify({ value }) },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
}

describeCancellationEvaluator('LiteLLM callback target ownership', () => {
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
      throw new Error('Expected a loopback LiteLLM address');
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
    return createLiteLLMProvider('litellm:gpt-4o-mini', {
      providerOptions: {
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
          functionToolCallbacks: { write_record: callback },
        },
      },
    });
  }

  function simulation(initialMessage = 'seeded question') {
    return new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: initialMessage }] },
    });
  }

  function suiteFor(target: ApiProvider, provider: ApiProvider = simulation()): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('LiteLLM callback pause fixture')],
      defaultTest: { provider },
      tests: [{}],
    };
  }

  it.each([false, true])(
    'retains a completed callback and paid request without replay (async: %s)',
    async (asyncCallback) => {
      const controller = new AbortController();
      const reason = new Error('pause as the LiteLLM callback completes');
      const writes: string[] = [];
      const complete = (args: string) => {
        writes.push(JSON.parse(args).value);
        controller.abort(reason);
        return 'record stored';
      };
      const callback = vi.fn(asyncCallback ? async (args: string) => complete(args) : complete);
      const target = targetWithCallback(callback);
      expect(target.id()).toBe('litellm:gpt-4o-mini');
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(writes).toEqual(['stored']);
      expect(callback).toHaveBeenCalledOnce();
      expect(requests).toBe(1);
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        cost: 0.25,
        response: {
          output: 'record stored',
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
      expect(writes).toEqual(['stored']);
      expect(callback).toHaveBeenCalledOnce();
      expect(requests).toBe(1);
    },
  );

  it('keeps an unfinished callback resumable and ignores its late completion', async () => {
    const controller = new AbortController();
    const reason = new Error('pause an unfinished LiteLLM callback');
    const started = createDeferred<void>();
    const release = createDeferred<string>();
    let resuming = false;
    const callback = vi.fn(() => {
      if (!resuming) {
        started.resolve();
        return release.promise;
      }
      return 'record stored';
    });
    const suite = suiteFor(targetWithCallback(callback));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    try {
      await started.promise;
      controller.abort(reason);
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      expect(callback).toHaveBeenCalledOnce();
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
      expect(callback).toHaveBeenCalledTimes(2);
      expect(requests).toBe(2);
    } finally {
      controller.abort(reason);
      release.resolve('late callback result');
      await pending;
    }
  });

  it('preserves an independent callback failure during caller cancellation', async () => {
    const controller = new AbortController();
    const callback = vi.fn(() => {
      controller.abort(new Error('simultaneous caller pause'));
      throw new Error('independent LiteLLM callback failure');
    });
    const suite = suiteFor(targetWithCallback(callback));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(false);
    expect(rows[0].response?.error).toContain('Error: independent LiteLLM callback failure');
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(callback).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });

  it('does not promote an auxiliary LiteLLM call to target work', async () => {
    const controller = new AbortController();
    const callback = vi.fn(() => {
      controller.abort(new Error('pause a completed auxiliary callback'));
      return 'auxiliary result';
    });
    const target = targetWithCallback(callback);
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-litellm-operation',
      callApi: (prompt, context, options) => target.callApi(prompt, context, options),
    };
    const suite = suiteFor(target, auxiliary);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(callback).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });

  it('keeps standalone completion and LiteLLM identity unchanged', async () => {
    const callback = vi.fn(() => 'record stored');
    const target = targetWithCallback(callback);
    const response = await target.callApi('standalone LiteLLM call');
    expect(target.id()).toBe('litellm:gpt-4o-mini');
    expect(response).toMatchObject({
      output: 'record stored',
      cost: 0.25,
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
    });
    expect(response.error).toBeUndefined();
    expect(response.metadata?.interruptedStrategy).toBeUndefined();
    expect(callback).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });

  it('isolates simultaneous invocations of the same LiteLLM instance', async () => {
    const controller = new AbortController();
    const reason = new Error('pause only the first LiteLLM invocation');
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const releaseFirst = createDeferred<void>();
    const releaseSecond = createDeferred<void>();
    const writes: string[] = [];
    handleRequest = (_request, response, body) => {
      const value = JSON.parse(body).messages.at(-1).content;
      expect(['first', 'second']).toContain(value);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(completedToolCall(value)));
    };
    const callback = vi.fn(async (args: string) => {
      const value = JSON.parse(args).value;
      writes.push(value);
      if (value === 'first') {
        firstStarted.resolve();
        await releaseFirst.promise;
        controller.abort(reason);
      } else {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      return `stored ${value}`;
    });
    const target = targetWithCallback(callback);
    const firstSuite = suiteFor(target, simulation('first'));
    const secondSuite = suiteFor(target, simulation('second'));
    const firstRecord = await Eval.create({}, firstSuite.prompts, { id: randomUUID() });
    const secondRecord = await Eval.create({}, secondSuite.prompts, { id: randomUUID() });
    const first = evaluate(firstSuite, firstRecord, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    await firstStarted.promise;
    const second = evaluate(secondSuite, secondRecord, { maxConcurrency: 1 });
    try {
      await secondStarted.promise;
      releaseFirst.resolve();
      await first;
      releaseSecond.resolve();
      await second;
      expect(writes).toEqual(['first', 'second']);
      expect(requests).toBe(2);
      const secondRows = await secondRecord.getResults();
      expect(secondRows).toHaveLength(1);
      expect(secondRows[0]).toMatchObject({
        success: true,
        response: { tokenUsage: { total: 5, numRequests: 1 } },
      });
      expect(secondRows[0].response?.output).toContain('stored second');
      expect(secondRows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      const firstRows = await firstRecord.getResults();
      expect(firstRows).toHaveLength(1);
      expect(firstRows[0]).toMatchObject({
        success: false,
        cost: 0.25,
        response: {
          output: 'stored first',
          cost: 0.25,
          incurredCost: 0.25,
          tokenUsage: { total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        },
      });
      expect(firstRows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      cliState.resume = true;
      await evaluate(firstSuite, firstRecord, { maxConcurrency: 1 });
      expect(await firstRecord.getResults()).toHaveLength(1);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(requests).toBe(2);
    } finally {
      controller.abort(reason);
      releaseFirst.resolve();
      releaseSecond.resolve();
      await Promise.all([first, second]);
    }
  });
});
