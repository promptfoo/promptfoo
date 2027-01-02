import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { BedrockRuntimeChatProvider } from '../../src/providers/bedrock/runtimeOpenai';
import telemetry from '../../src/telemetry';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { TestSuite } from '../../src/types/index';

const billedFailure = {
  error: { message: 'Service failed' },
  usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  },
  service_tier: 'default',
};

// The real transport calls this parser after consuming the complete response body.
// Runtime uses JSON here and bypasses the response cache; no cache wait is added.
class DeliveryPausingRuntime extends BedrockRuntimeChatProvider {
  onParsed?: () => void;

  protected override parseChatResponse(data: unknown, body: Record<string, unknown>) {
    const parsed = super.parseChatResponse(data, body);
    this.onParsed?.();
    return parsed;
  }
}

describeCancellationEvaluator('Bedrock Runtime paid error pause', () => {
  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  afterEach(() => {
    enableCache();
  });

  it.each(
    [false, true].flatMap((pause) => [
      { pause, created: '2026-11-30T23:59:59Z', cost: 0.0007216 },
      { pause, created: '2026-12-01T00:00:00Z', cost: 0.001012 },
    ]),
  )(
    'retains billed Runtime JSON errors at $created (pause=$pause)',
    async ({ pause, created, cost }) => {
      const controller = new AbortController();
      let requests = 0;
      let parsed = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        expect(url).toBe(
          'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions',
        );
        requests++;
        return Response.json({ ...billedFailure, created: Date.parse(created) / 1000 });
      });
      const target = Object.assign(
        new DeliveryPausingRuntime('us.openai.gpt-5.6-sol', {
          config: { apiKey: 'fixture', region: 'us-east-1', stream: false, maxRetries: 0 },
        }),
        { delay: 0 },
      );
      target.onParsed = () => {
        parsed++;
        if (pause) {
          controller.abort(new Error('Pause after the billed Runtime JSON body is parsed'));
        }
      };
      const call = vi.spyOn(target, 'callApi');
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Bedrock terminal-error pause fixture')],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await pending;
        expect(requests).toBe(1);
        expect(parsed).toBe(1);
        expect(controller.signal.aborted).toBe(pause);
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          response: {
            error: expect.stringContaining('Service failed'),
            cached: false,
            tokenUsage: {
              total: 120,
              prompt: 100,
              completion: 20,
              numRequests: 1,
              completionDetails: { cacheReadInputTokens: 40, cacheCreationInputTokens: 0 },
            },
            metadata: { http: { status: 200 } },
          },
        });
        expect(rows[0].response?.output).toBeUndefined();
        expect(rows[0].cost).toBeCloseTo(cost, 12);
        expect(rows[0].response?.cost).toBeCloseTo(cost, 12);
        target.onParsed = undefined;
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(requests).toBe(1);
      } finally {
        await pending;
        await Promise.resolve(call.mock.results[0]?.value).catch(() => {});
      }
    },
  );
});
