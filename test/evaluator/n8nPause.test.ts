import { randomUUID } from 'crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { N8nProvider } from '../../src/providers/n8n';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { TestSuite } from '../../src/types/index';

const fetchMock = vi.fn<typeof fetch>();

describeCancellationEvaluator('n8n simulated-user pause propagation', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    disableCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each(['request', 'body'] as const)(
    'reexecutes the unfinished target after pausing its %s without a target delay',
    async (stage) => {
      const started = createDeferred<void>();
      // Keep n8n, fetchWithRetries, native Response readers, and evaluation real;
      // replace only the HTTP transport, including a fresh native abort error.
      fetchMock.mockImplementationOnce(async (_url, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected a caller cancellation signal');
        }
        if (stage === 'request') {
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new DOMException('Native request aborted', 'AbortError')),
              { once: true },
            );
            started.resolve();
          });
        }
        const response = new Response(
          new ReadableStream({
            start(body) {
              signal.addEventListener(
                'abort',
                () => body.error(new DOMException('Native body read aborted', 'AbortError')),
                { once: true },
              );
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
        const readText = response.text.bind(response);
        vi.spyOn(response, 'text').mockImplementation(() => {
          const pending = readText();
          started.resolve();
          return pending;
        });
        return response;
      });
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ output: 'completed n8n response after resume' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const target = Object.assign(new N8nProvider('https://n8n.example.com/webhook/agent'), {
        delay: 0,
      });
      const targetCall = vi.spyOn(target, 'callApi');
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 0,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('n8n simulated-user cancellation')],
        defaultTest: { provider: simulation },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const controller = new AbortController();
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Evaluation ended before the n8n request reached its pause point');
          }),
        ]);
        controller.abort(new Error(`pause the n8n ${stage}`));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        expect(targetCall).toHaveBeenCalledOnce();
        expect(fetchMock).toHaveBeenCalledOnce();

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain('completed n8n response after resume');
        expect(rows[0].response?.error).toBeUndefined();
        expect(targetCall).toHaveBeenCalledTimes(2);
        expect(simulationCall).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][1]?.body).toEqual(fetchMock.mock.calls[0][1]?.body);
      } finally {
        controller.abort();
        await pending;
      }
    },
  );
});
