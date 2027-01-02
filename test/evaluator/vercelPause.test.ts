import { randomUUID } from 'crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { VercelAiProvider } from '../../src/providers/vercel';
import telemetry from '../../src/telemetry';
import { type ProviderResponse, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

const fetchMock = vi.fn<typeof fetch>();

// Exercise the real AI SDK and Gateway adapter; only their HTTP transport is replaced.
function completedGatewayResponse(text: string, streaming: boolean) {
  const usage = {
    inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
  };
  const finishReason = { unified: 'stop', raw: 'stop' };
  const providerMetadata = { gateway: { cost: 0.25 } };
  if (!streaming) {
    return Response.json({
      content: [{ type: 'text', text }],
      finishReason,
      usage,
      providerMetadata,
      warnings: [],
    });
  }
  const parts = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: text },
    { type: 'text-end', id: 'text' },
    { type: 'finish', finishReason, usage, providerMetadata },
  ];
  return new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describeCancellationEvaluator('Vercel target pause accounting', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    disableCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(telemetry.record).mockRestore();
    enableCache();
  });

  it.each([
    { streaming: false, previousTurn: false },
    { streaming: true, previousTurn: false },
    { streaming: false, previousTurn: true },
    { streaming: true, previousTurn: true },
  ])(
    'pauses only unfinished work (streaming: $streaming, previous target: $previousTurn)',
    async ({ streaming, previousTurn }) => {
      const controller = new AbortController();
      const reason = new Error('pause the in-flight Vercel target');
      const started = createDeferred<void>();
      if (previousTurn) {
        fetchMock.mockResolvedValueOnce(
          completedGatewayResponse('completed first target', streaming),
        );
      }
      fetchMock.mockImplementationOnce((_url, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected Gateway request cancellation signal');
        }
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Gateway request aborted', 'AbortError')),
            { once: true },
          );
          started.resolve();
        });
      });
      fetchMock.mockImplementation(async () =>
        completedGatewayResponse('resumed target output', streaming),
      );
      const target = new VercelAiProvider('fixture/model', {
        config: {
          apiKey: 'fixture-key',
          baseUrl: 'https://gateway.example.test/v1/ai',
          maxRetries: 0,
          streaming,
        },
      });
      const simulation = new SimulatedUser({
        config: {
          maxTurns: previousTurn ? 1 : 0,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const userCall = vi
        .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
        .mockResolvedValue({ output: 'follow-up question' });
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Vercel simulation fixture')],
        defaultTest: { provider: simulation },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await started.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(previousTurn ? 1 : 0);
        if (previousTurn) {
          expect(rows[0]).toMatchObject({
            cost: 0.25,
            success: false,
            failureReason: ResultFailureReason.ERROR,
            response: {
              output: 'completed first target',
              cost: 0.25,
              incurredCost: 0.25,
              tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 2 },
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
                output: 'completed first target',
                cost: 0.25,
                tokenUsage: expect.objectContaining({ total: 5, numRequests: 1 }),
              }),
            }),
          ]);
          expect(
            snapshots.filter((snapshot) => snapshot.accountingOnly).map(({ response }) => response),
          ).toEqual([
            {
              cached: false,
              tokenUsage: expect.objectContaining({
                prompt: 0,
                completion: 0,
                total: 0,
                numRequests: 1,
              }),
            },
          ]);
        }

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const resumedRows = await record.getResults();
        expect(resumedRows).toHaveLength(1);
        expect(resumedRows[0].response?.output).toContain(
          previousTurn ? 'completed first target' : 'resumed target output',
        );
        if (previousTurn) {
          expect(resumedRows).toEqual(rows);
        }
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(simulationCall).toHaveBeenCalledTimes(previousTurn ? 1 : 2);
        expect(userCall).toHaveBeenCalledTimes(previousTurn ? 1 : 0);
      } finally {
        controller.abort(reason);
        await pending;
        simulationCall.mockRestore();
        userCall.mockRestore();
      }
    },
  );
});
