import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { FireworksProvider } from '../../src/providers/fireworks/chat';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { TestSuite } from '../../src/types/index';

type CacheSource = 'header' | 'usage' | 'mixed';

function completedChat(source: CacheSource = 'header') {
  return {
    id: 'fireworks-paid-reply',
    object: 'chat.completion',
    model: 'accounts/fireworks/models/fixture',
    choices: [
      { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'paid answer' } },
    ],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      ...(source !== 'header' && {
        prompt_tokens_details: { cached_tokens: source === 'mixed' ? 40 : 80 },
      }),
    },
  };
}

class DeliveryPausingFireworks extends FireworksProvider {
  onParsed?: () => void;

  protected override parseChatResponse(data: unknown, body: Record<string, unknown>) {
    const parsed = super.parseChatResponse(data, body);
    this.onParsed?.();
    return parsed;
  }
}

describeCancellationEvaluator('Fireworks completed response billing during pause', () => {
  let requests: number;

  beforeEach(() => {
    cache.disableCache();
    requests = 0;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    respondWith(completedChat());
  });

  afterEach(() => {
    cache.enableCache();
  });

  function respondWith(data: ReturnType<typeof completedChat>, source: CacheSource = 'header') {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe('https://fireworks.fixture.test/v1/chat/completions');
      requests++;
      return Response.json(data, {
        headers: source === 'usage' ? {} : { 'Fireworks-Cached-Prompt-Tokens': '80' },
      });
    });
  }

  function targetWithPause(onParsed?: () => void) {
    const target = new DeliveryPausingFireworks('accounts/fireworks/models/fixture', {
      config: {
        apiBaseUrl: 'https://fireworks.fixture.test/v1',
        apiKey: 'fixture-key',
        inputCost: 0.001,
        outputCost: 0.002,
        cacheReadInputCost: 0.0001,
        maxRetries: 0,
      },
    });
    target.onParsed = onParsed;
    return target;
  }

  function suiteFor(target: FireworksProvider, simulated = false): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('Fireworks question')],
      ...(simulated && {
        defaultTest: {
          provider: new SimulatedUser({
            config: {
              maxTurns: 0,
              initialMessages: [{ role: 'user', content: 'seeded question' }],
            },
          }),
        },
      }),
      tests: [{}],
    };
  }

  async function expectRetainedCost(record: Eval, expected: number) {
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: { metadata: { interruptedStrategy: true } },
    });
    expect(rows[0].cost).toBeCloseTo(expected, 10);
    expect(rows[0].response?.cost).toBeCloseTo(expected, 10);
    expect(rows[0].response?.incurredCost).toBeCloseTo(expected, 10);
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: { cost?: number };
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response.cost).toBeCloseTo(expected, 10);
    return rows;
  }

  it.each(
    (['header', 'usage', 'mixed'] as const).flatMap((source) =>
      [false, true].map((simulated) => ({ source, simulated })),
    ),
  )(
    'retains the normal discounted $source price (simulation: $simulated)',
    async ({ source, simulated }) => {
      respondWith(completedChat(source), source);
      const controller = new AbortController();
      const target = targetWithPause();
      const suite = suiteFor(target, simulated);
      const normal = await target.callApi('Fireworks question');
      // 20 fresh input + 80 discounted input + 10 output tokens.
      expect(normal.cost).toBeCloseTo(0.048, 10);
      target.onParsed = () => controller.abort(new Error('pause after Fireworks reply delivery'));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

      const rows = await expectRetainedCost(record, 0.048);
      expect(rows[0].response).toMatchObject({
        output: 'paid answer',
        cached: false,
        tokenUsage: { prompt: 100, completion: 10, total: 110, numRequests: 1 },
      });
      expect(requests).toBe(2);
      cliState.resume = true;
      target.onParsed = undefined;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(requests).toBe(2);
    },
  );

  it('applies prompt billing overrides before retaining the completed response', async () => {
    const controller = new AbortController();
    const target = targetWithPause();
    const suite = suiteFor(target);
    suite.prompts[0].config = { inputCost: 0.002, outputCost: 0.004, cacheReadInputCost: 0.0002 };
    const normal = await target.callApi('Fireworks question', {
      vars: {},
      prompt: suite.prompts[0],
    });
    expect(normal.cost).toBeCloseTo(0.096, 10);
    target.onParsed = () => controller.abort(new Error('pause with prompt billing overrides'));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

    await expectRetainedCost(record, 0.096);
    expect(requests).toBe(2);
  });

  it('retains a local-cache replay with no new charge or provider request', async () => {
    const controller = new AbortController();
    const target = targetWithPause();
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await cache.withCacheNamespace(randomUUID(), () =>
      cache.withCacheEnabled(true, async () => {
        expect((await target.callApi('Fireworks question')).cost).toBeCloseTo(0.048, 10);
        target.onParsed = () => controller.abort(new Error('pause after cached Fireworks reply'));
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const rows = await expectRetainedCost(record, 0);
        expect(rows[0].response).toMatchObject({ output: 'paid answer', cached: true });
        expect(requests).toBe(1);
        cliState.resume = true;
        target.onParsed = undefined;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(requests).toBe(1);
      }),
    );
  });

  it('keeps the discounted model charge when a completed callback pauses the evaluation', async () => {
    const controller = new AbortController();
    let pauseCallback = false;
    const callback = vi.fn(async () => {
      if (pauseCallback) {
        controller.abort(new Error('pause after the callback completed'));
      }
      return 'stored';
    });
    const data = completedChat();
    data.choices[0].finish_reason = 'tool_calls';
    Object.assign(data.choices[0].message, {
      content: null,
      tool_calls: [
        { id: 'call-store', type: 'function', function: { name: 'store', arguments: '{}' } },
      ],
    });
    respondWith(data);
    const target = targetWithPause();
    target.config.tools = [
      { type: 'function', function: { name: 'store', parameters: { type: 'object' } } },
    ];
    target.config.functionToolCallbacks = { store: callback };
    const suite = suiteFor(target);
    const normal = await target.callApi('Fireworks question');
    expect(normal.cost).toBeCloseTo(0.048, 10);
    expect(normal.output).toBe('stored');
    pauseCallback = true;
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

    const rows = await expectRetainedCost(record, 0.048);
    expect(rows[0].response?.output).toBe('stored');
    expect(callback).toHaveBeenCalledTimes(2);
    expect(requests).toBe(2);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(callback).toHaveBeenCalledTimes(2);
    expect(requests).toBe(2);
  });
});
