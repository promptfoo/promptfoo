import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { CohereChatCompletionProvider } from '../../src/providers/cohere';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import { VertexChatProvider } from '../../src/providers/google/vertex';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import {
  type ApiProvider,
  type ProviderResponse,
  ResultFailureReason,
  type TestSuite,
} from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

function completedChat() {
  return {
    id: 'chatcmpl-plain-pause',
    object: 'chat.completion',
    model: 'gpt-4o-mini',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: 'paid plain answer' },
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
}

// The real transport calls this parser only after consuming the complete body.
// Pause there to deterministically precede the provider's await continuation.
class DeliveryPausingChat extends OpenAiChatCompletionProvider {
  onParsed?: () => void;

  protected override parseChatResponse(data: unknown, body: Record<string, unknown>) {
    const parsed = super.parseChatResponse(data, body);
    this.onParsed?.();
    return parsed;
  }
}

describeCancellationEvaluator('plain chat delivery pause', () => {
  let requests = 0;

  beforeEach(() => {
    cache.disableCache();
    requests = 0;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi').mockResolvedValue({
      output: 'generated plain question',
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe('https://plain-chat.fixture.test/v1/chat/completions');
      requests++;
      return new Response(JSON.stringify(completedChat()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cache.enableCache();
  });

  function targetWithPause(onParsed?: () => void) {
    const target = new DeliveryPausingChat('gpt-4o-mini', {
      config: {
        apiBaseUrl: 'https://plain-chat.fixture.test/v1',
        apiKey: 'fixture-key',
        cost: 0.05,
        maxRetries: 0,
      },
    });
    target.onParsed = onParsed;
    return target;
  }

  function suiteFor(
    target: ApiProvider,
    provider: ApiProvider = new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'plain question' }] },
    }),
  ): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('plain chat pause fixture')],
      defaultTest: { provider },
      tests: [{}],
    };
  }

  it.each(['seeded simulation', 'generated simulation', 'direct target'] as const)(
    'persists a received paid answer without replay through %s',
    async (driver) => {
      const controller = new AbortController();
      const reason = new Error('pause after the plain response was parsed');
      const target = targetWithPause(() => controller.abort(reason));
      const activeProvider =
        driver === 'direct target'
          ? target
          : driver === 'generated simulation'
            ? new SimulatedUser({ config: { maxTurns: 1 } })
            : undefined;
      const suite = suiteFor(target, activeProvider);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

      expect(requests).toBe(1);
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        cost: 0.25,
        response: {
          output: 'paid plain answer',
          cached: false,
          cost: 0.25,
          incurredCost: 0.25,
          finishReason: 'stop',
          tokenUsage: {
            prompt: 2,
            completion: 3,
            total: 5,
            numRequests: driver === 'generated simulation' ? 2 : 1,
          },
          metadata: { interruptedStrategy: true },
        },
      });
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
        response: ProviderResponse;
        accountingOnly?: true;
      }[];
      expect(snapshots.filter((snapshot) => !snapshot.accountingOnly)).toEqual([
        expect.objectContaining({
          response: expect.objectContaining({
            output: 'paid plain answer',
            cost: 0.25,
            tokenUsage: expect.objectContaining({ total: 5, numRequests: 1 }),
          }),
        }),
      ]);
      expect(
        snapshots.filter((snapshot) => snapshot.accountingOnly).map(({ response }) => response),
      ).toEqual(
        driver === 'generated simulation'
          ? [
              {
                cached: false,
                tokenUsage: expect.objectContaining({
                  prompt: 0,
                  completion: 0,
                  total: 0,
                  numRequests: 1,
                }),
              },
            ]
          : [],
      );
      cliState.resume = true;
      target.onParsed = undefined;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(requests).toBe(1);
    },
  );

  function pauseAfterBody(controller: AbortController, rejectDuringPublication = false) {
    const transport = cache.fetchWithCache;
    return vi.spyOn(cache, 'fetchWithCache').mockImplementation(async (...args) => {
      const response = await transport(...args);
      controller.abort(new Error('pause after body delivery'));
      if (rejectDuringPublication) {
        // Model the transport rejecting the caller's wait after onResponsePrepared.
        args[1]?.signal?.throwIfAborted();
      }
      return response;
    });
  }

  it.each([
    {
      model: 'command-r',
      body: {
        text: 'paid answer',
        token_count: { prompt_tokens: 2, response_tokens: 3, total_tokens: 5 },
      },
      expected: { output: 'paid answer' },
    },
    {
      model: 'command-a-plus-05-2026',
      body: {
        finish_reason: 'COMPLETE',
        message: { content: [{ type: 'text', text: 'paid answer' }] },
        usage: { tokens: { input_tokens: 2, output_tokens: 3 } },
      },
      expected: { output: 'paid answer', finishReason: 'stop' },
    },
    {
      model: 'command-a-plus-05-2026',
      body: {
        finish_reason: 'MAX_TOKENS',
        message: { content: [] },
        usage: { tokens: { input_tokens: 2, output_tokens: 3 } },
      },
      expected: { error: expect.stringContaining('did not contain text'), finishReason: 'length' },
    },
    {
      model: 'north-mini-code-1-0',
      body: {
        finish_reason: 'TIMEOUT',
        usage: { billed_units: { input_tokens: 2, output_tokens: 3 } },
      },
      expected: { error: expect.stringContaining('TIMEOUT'), finishReason: 'timeout' },
    },
  ])(
    'retains delivered Cohere work from $model without replay (%#)',
    async ({ model, body, expected }) => {
      const target = new CohereChatCompletionProvider(model, { config: { apiKey: 'fixture-key' } });
      const controller = new AbortController();
      const suite = suiteFor(target);
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json(body));
      const spy = pauseAfterBody(controller);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      spy.mockRestore();

      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      const tokenUsage = { prompt: 2, completion: 3, total: 5, numRequests: 1 };
      expect(rows[0].response).toMatchObject({
        tokenUsage,
        metadata: {
          interruptedStrategy: true,
          completedTargetResponses: [{ response: { ...expected, cached: false, tokenUsage } }],
        },
      });
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('retries a Cohere timeout without reported work after resume', async () => {
    const target = new CohereChatCompletionProvider('command-a-plus-05-2026', {
      config: { apiKey: 'fixture-key' },
    });
    const controller = new AbortController();
    const suite = suiteFor(target);
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(Response.json({ finish_reason: 'TIMEOUT' }))
      .mockResolvedValueOnce(
        Response.json({ message: { content: [{ type: 'text', text: 'retry' }] } }),
      );
    const spy = pauseAfterBody(controller);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    spy.mockRestore();
    expect(await record.getResults()).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toMatchObject([{ success: true }]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  function geminiTarget(
    interactions: boolean,
    callback?: () => Promise<string>,
    count = 1,
    vertex = false,
  ) {
    const model = interactions ? 'gemini-3.8-flash' : 'gemini-2.5-flash';
    const endpoint = vertex
      ? 'https://plain-chat.fixture.test/v1/publishers/google/models/gemini-2.5-flash:generateContent'
      : interactions
        ? 'https://generativelanguage.googleapis.com/v1beta/interactions'
        : 'https://plain-chat.fixture.test/v1beta/models/gemini-2.5-flash:generateContent';
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe(endpoint);
      requests++;
      const part = callback
        ? { functionCall: { name: 'send', args: {} } }
        : { text: 'paid plain answer' };
      return Response.json(
        interactions
          ? {
              status: 'completed',
              steps: [
                { type: 'model_output', content: [{ type: 'text', text: 'paid plain answer' }] },
              ],
              usage: { total_input_tokens: 2, total_output_tokens: 3, total_tokens: 5 },
            }
          : {
              candidates: [
                { content: { role: 'model', parts: Array.from({ length: count }, () => part) } },
              ],
              usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
            },
      );
    });
    const config = {
      apiKey: 'fixture-key',
      cost: 0.05,
      ...(!interactions && { apiHost: 'plain-chat.fixture.test' }),
      ...(callback && { functionToolCallbacks: { send: callback } }),
    };
    return vertex
      ? new VertexChatProvider(model, { config: { ...config, expressMode: true } })
      : new AIStudioChatProvider(model, { preferInteractions: interactions, config });
  }

  function responsesTarget() {
    return new OpenAiResponsesProvider('gpt-4o-mini', {
      preserveChatDefaults: true,
      config: {
        apiKey: 'fixture-key',
        cost: 0.05,
        apiBaseUrl: 'https://plain-chat.fixture.test/v1',
      },
    });
  }

  it.each(['Gemini', 'Gemini publication', 'Gemini Interactions', 'Responses-to-Chat'] as const)(
    'retains a delivered %s target exactly once when the simulation pauses',
    async (route) => {
      const controller = new AbortController();
      const target =
        route === 'Responses-to-Chat'
          ? responsesTarget()
          : geminiTarget(route === 'Gemini Interactions');
      const suite = suiteFor(target);
      if (route === 'Responses-to-Chat') {
        // Only the prompt-level override selects the Chat fallback.
        suite.prompts[0].config = { seed: 42 };
      }
      const spy = pauseAfterBody(controller, route === 'Gemini publication');
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      spy.mockRestore();
      expect(requests).toBe(1);
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      const completed = {
        output: 'paid plain answer',
        cost: 0.25,
        cached: false,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      };
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        cost: 0.25,
        response: {
          ...completed,
          incurredCost: 0.25,
          metadata: {
            interruptedStrategy: true,
            completedTargetResponses: [{ response: completed }],
          },
        },
      });
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(requests).toBe(1);
    },
  );

  it('does not run or mark a pending Gemini callback as complete after cancellation', async () => {
    const controller = new AbortController();
    const callback = vi.fn(async () => 'sent');
    const suite = suiteFor(geminiTarget(false, callback));
    pauseAfterBody(controller);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(requests).toBe(1);
    expect(callback).not.toHaveBeenCalled();
    expect(await record.getResults()).toHaveLength(0);
  });

  it.each(
    ['AI Studio', 'Vertex'].flatMap((provider) =>
      ['rejects', 'stays pending', 'succeeds'].map((outcome) => ({ provider, outcome })),
    ),
  )(
    'retains the paid $provider callback prefix once when the next callback $outcome during pause',
    async ({ provider, outcome }) => {
      const controller = new AbortController();
      const release = createDeferred<string>();
      const callback = vi
        .fn(async () => 'unexpected replay')
        .mockResolvedValueOnce('first write')
        .mockImplementationOnce(async () => {
          controller.abort(new Error('pause during the second callback'));
          if (outcome === 'rejects') {
            throw new Error('second callback failed');
          }
          return outcome === 'succeeds' ? 'second write' : release.promise;
        });
      const target = geminiTarget(false, callback, 3, provider === 'Vertex');
      const call = vi.spyOn(target, 'callApi');
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      try {
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const rows = await record.getResults();
        const completed = {
          output: outcome === 'succeeds' ? 'first write\nsecond write' : 'first write',
          cost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5 },
        };
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          cost: 0.25,
          response: {
            ...completed,
            incurredCost: 0.25,
            metadata: { completedTargetResponses: [{ response: completed }] },
          },
        });
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(callback).toHaveBeenCalledTimes(2);
        expect(requests).toBe(1);
        release.resolve('late result');
        await Promise.resolve(call.mock.results[0].value).catch(() => {});
        expect(await record.getResults()).toEqual(rows);
      } finally {
        release.resolve('late result');
      }
    },
  );

  it('does not publish auxiliary Responses-to-Chat calls as the active target', async () => {
    const controller = new AbortController();
    const auxiliary = responsesTarget();
    const suite = suiteFor(targetWithPause(), {
      id: () => 'auxiliary-responses',
      callApi: (prompt, context, options) => auxiliary.callApi(prompt, context, options),
    });
    suite.prompts[0].config = { seed: 42 };
    pauseAfterBody(controller);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(requests).toBe(1);
    expect(await record.getResults()).toHaveLength(0);
  });

  it.each(['reasoning', 'audio'] as const)(
    'retains normalized %s fields when delivery races with pause',
    async (kind) => {
      const controller = new AbortController();
      const data = completedChat();
      const audio = {
        id: 'audio-fixture',
        expires_at: 1234,
        data: 'YXVkaW8=',
        transcript: 'paid spoken answer',
      };
      Object.assign(
        data.choices[0].message,
        kind === 'audio' ? { audio } : { reasoning: 'planned answer' },
      );
      Object.assign(data.choices[0], {
        logprobs: { content: [{ token: 'paid', logprob: -0.2 }] },
      });
      vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
        requests++;
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      const target = targetWithPause(() => controller.abort(new Error('pause normalized reply')));
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        output:
          kind === 'audio' ? audio.transcript : 'Thinking: planned answer\n\npaid plain answer',
        cost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        logProbs: [-0.2],
        finishReason: 'stop',
        guardrails: { flagged: false },
        metadata: { interruptedStrategy: true, http: { status: 200 } },
        ...(kind === 'audio'
          ? {
              audio: {
                id: audio.id,
                expiresAt: audio.expires_at,
                data: audio.data,
                transcript: audio.transcript,
                format: 'wav',
              },
            }
          : {}),
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      expect(requests).toBe(1);
    },
  );

  it.each([false, true])(
    'retains only completed work while cache publication is pending (tool=%s)',
    async (tool) => {
      const controller = new AbortController();
      const parsed = createDeferred<void>();
      const writing = createDeferred<void>();
      const release = createDeferred<void>();
      const callback = vi.fn(async () => 'tool completed after resume');
      const target = targetWithPause(() => parsed.resolve());
      if (tool) {
        const data = completedChat();
        data.choices[0].finish_reason = 'tool_calls';
        Object.assign(data.choices[0].message, {
          content: null,
          tool_calls: [
            {
              id: 'call-store',
              type: 'function',
              function: { name: 'store', arguments: '{}' },
            },
          ],
        });
        target.config.tools = [
          { type: 'function', function: { name: 'store', parameters: { type: 'object' } } },
        ];
        target.config.functionToolCallbacks = { store: callback };
        vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
          requests++;
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        });
      }
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      // fetchWithCache publishes to the backing store using an already-scoped key.
      const backing = cache.getCache();
      const set = backing.set.bind(backing);
      let publicationWrite: Promise<unknown> | undefined;
      vi.spyOn(backing, 'set').mockImplementationOnce((...args) => {
        const pending = release.promise.then(() => set(...args));
        publicationWrite = pending;
        writing.resolve();
        return pending;
      });

      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const pending = evaluate(suite, record, {
            maxConcurrency: 1,
            pauseSignal: controller.signal,
          });
          try {
            await Promise.race([
              Promise.all([parsed.promise, writing.promise]),
              pending.then(() => {
                throw new Error('Evaluation finished before its cache publication was held');
              }),
            ]);
            controller.abort(new Error('pause after delivery while cache publication is pending'));
            await pending;
            expect(callback).not.toHaveBeenCalled();
            const rows = await record.getResults();
            expect(rows).toHaveLength(tool ? 0 : 1);
            if (!tool) {
              expect(rows[0]).toMatchObject({
                success: false,
                failureReason: ResultFailureReason.ERROR,
                cost: 0.25,
                response: {
                  output: 'paid plain answer',
                  cached: false,
                  cost: 0.25,
                  incurredCost: 0.25,
                  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
                  metadata: { interruptedStrategy: true, http: { status: 200 } },
                },
              });
              expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
            }
            expect(requests).toBe(1);
            release.resolve();
            await publicationWrite;
            expect(await record.getResults()).toEqual(rows);
            target.onParsed = undefined;
            cliState.resume = true;
            // A retained plain answer must not depend on a cache hit to avoid replay.
            await cache.withCacheEnabled(tool, () =>
              evaluate(suite, record, { maxConcurrency: 1 }),
            );
            const resumed = await record.getResults();
            expect(resumed).toHaveLength(1);
            expect(requests).toBe(1);
            expect(callback).toHaveBeenCalledTimes(tool ? 1 : 0);
            if (tool) {
              expect(resumed[0].success).toBe(true);
              expect(resumed[0].response?.output).toContain('tool completed after resume');
            }
          } finally {
            release.resolve();
            controller.abort();
            await pending;
            await publicationWrite;
          }
        }),
      );
    },
  );

  it('keeps normal plain completion unchanged', async () => {
    const target = targetWithPause();
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(true);
    expect(rows[0].response?.output).toContain('paid plain answer');
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(requests).toBe(1);
  });

  it('keeps standalone cancellation linked to the caller reason', async () => {
    const controller = new AbortController();
    const reason = new Error('standalone caller stopped');
    const target = targetWithPause(() => controller.abort(reason));
    await expect(
      target.callApi('plain question', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(requests).toBe(1);
  });

  it('does not retain an auxiliary plain answer as target work', async () => {
    const controller = new AbortController();
    const target = targetWithPause(() => controller.abort(new Error('pause auxiliary chat')));
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-plain-chat',
      callApi: (prompt, context, options) => target.callApi(prompt, context, options),
    };
    const suite = suiteFor(target, auxiliary);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(requests).toBe(1);
  });

  it('does not let a late provider continuation mutate a finished paused row', async () => {
    const controller = new AbortController();
    const prepared = createDeferred<void>();
    const release = createDeferred<void>();
    const returned = createDeferred<void>();
    const fetchWithCache = cache.fetchWithCache;
    vi.spyOn(cache, 'fetchWithCache').mockImplementation(async (...args) => {
      const result = await fetchWithCache(...args);
      prepared.resolve();
      await release.promise;
      return result;
    });
    const target = targetWithPause();
    const original = target.callApi.bind(target);
    vi.spyOn(target, 'callApi').mockImplementation(async (...args) => {
      try {
        return await original(...args);
      } finally {
        returned.resolve();
      }
    });
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await Promise.race([
        prepared.promise,
        pending.then(() => {
          throw new Error('Evaluation finished before the transport prepared its response');
        }),
      ]);
      controller.abort(new Error('stop waiting before the provider returns'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      release.resolve();
      await returned.promise;
      expect(await record.getResults()).toHaveLength(0);
      expect(requests).toBe(1);
    } finally {
      release.resolve();
      controller.abort();
      await pending;
    }
  });
});
