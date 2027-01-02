import { randomUUID } from 'crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { type ApiProvider, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

const fetchMock = vi.fn<typeof fetch>();

describeCancellationEvaluator('Hosted simulated-user pause accounting', () => {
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

  it.each(['request', 'body'] as const)(
    'preserves the completed target when pausing the simulated-user %s',
    async (stage) => {
      const controller = new AbortController();
      const reason = new Error(`pause during simulated-user ${stage}`);
      const started = createDeferred<void>();
      // Keep the hosted provider and fetch wrapper real, replacing only the HTTP transport.
      fetchMock.mockImplementationOnce(async (_url, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected simulated-user request cancellation signal');
        }
        if (stage === 'request') {
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            started.resolve();
          });
        }
        const response = new Response(
          new ReadableStream({
            start(body) {
              signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
            },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
        const readJson = response.json.bind(response);
        vi.spyOn(response, 'json').mockImplementation(() => {
          const pending = readJson();
          started.resolve();
          return pending;
        });
        return response;
      });
      const targetCall = vi.fn<ApiProvider['callApi']>().mockResolvedValue({
        output: 'completed target before user generation',
        cost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      });
      const target: ApiProvider = { id: () => 'completed-target', callApi: targetCall };
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 1,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const userCall = vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi');
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Hosted simulated-user fixture')],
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
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          cost: 0.25,
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'completed target before user generation',
            cost: 0.25,
            incurredCost: 0.25,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
            metadata: { interruptedStrategy: true },
          },
        });
        expect(rows[0].response?.metadata?.completedTargetResponses).toEqual([
          expect.objectContaining({
            response: expect.objectContaining({
              output: 'completed target before user generation',
              cost: 0.25,
            }),
          }),
        ]);
        expect(fetchMock.mock.calls[0][0]).toBe('https://api.promptfoo.app/api/v1/task');
        expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
          task: 'tau',
          history: [
            { role: 'assistant', content: 'seeded question' },
            { role: 'user', content: 'completed target before user generation' },
          ],
        });

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const resumedRows = await record.getResults();
        expect(resumedRows).toHaveLength(1);
        expect(resumedRows[0].response).toEqual(rows[0].response);
        expect(targetCall).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(simulationCall).toHaveBeenCalledTimes(1);
        expect(userCall).toHaveBeenCalledTimes(1);
      } finally {
        controller.abort(reason);
        await pending;
        simulationCall.mockRestore();
        userCall.mockRestore();
      }
    },
  );
});
