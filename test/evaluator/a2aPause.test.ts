import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { A2AProvider } from '../../src/providers/a2a';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { type ProviderResponse, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

type Stage = 'request' | 'body' | 'stream' | 'poll';
const stages: Stage[] = ['request', 'body', 'stream', 'poll'];
const nativeFetch = globalThis.fetch;

function completedTask(output: string) {
  return {
    task: {
      id: 'completed-task',
      contextId: 'a2a-session',
      status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ parts: [{ text: output }] }],
    },
  };
}

function sendJson(response: ServerResponse, payload: unknown) {
  response.writeHead(200, { 'Content-Type': 'application/a2a+json' });
  response.end(JSON.stringify(payload));
}

function sendCompleted(response: ServerResponse, output: string, streaming: boolean) {
  const payload = completedTask(output);
  if (streaming) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(payload)}\n\n`);
  } else {
    sendJson(response, payload);
  }
}

describeCancellationEvaluator('A2A target pause accounting', () => {
  let server: Server;
  let url: string;
  let handleRequest: (request: IncomingMessage, response: ServerResponse, body: string) => void;
  let observeResponse: ((response: Response) => void) | undefined;

  beforeEach(async () => {
    disableCache();
    observeResponse = undefined;
    handleRequest = (_request, response) => sendJson(response, completedTask('completed target'));
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    // A local fake service keeps the real HTTP, A2A parsing, and evaluator paths intact.
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => handleRequest(request, response, body));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a loopback A2A address');
    }
    url = `http://127.0.0.1:${address.port}`;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      if (new URL(requestUrl).origin !== url) {
        throw new Error(`Unexpected non-fixture HTTP request: ${requestUrl}`);
      }
      const response = await nativeFetch(input, options);
      observeResponse?.(response);
      return response;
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

  it.each(
    stages.flatMap((stage) => [false, true].map((previousTurn) => ({ stage, previousTurn }))),
  )(
    'pauses unfinished $stage work (previous target: $previousTurn) and resumes correctly',
    async ({ stage, previousTurn }) => {
      const controller = new AbortController();
      const reason = new Error(`pause the in-flight A2A ${stage}`);
      const started = createDeferred<void>();
      let postCount = 0;
      let pollCount = 0;
      let interrupted = false;
      const messages: unknown[] = [];
      handleRequest = (request, response, body) => {
        if (request.method === 'GET') {
          pollCount += 1;
          expect(request.url).toBe('/tasks/pending-task');
          started.resolve();
          return;
        }
        postCount += 1;
        expect(request.url).toBe(stage === 'stream' ? '/message:stream' : '/message:send');
        expect(request.headers['a2a-version']).toBe('1.0');
        messages.push(JSON.parse(body).message);
        if (interrupted || (previousTurn && postCount === 1)) {
          sendCompleted(
            response,
            interrupted ? 'resumed target output' : 'completed first target',
            stage === 'stream',
          );
          return;
        }
        if (stage === 'request') {
          started.resolve();
        } else if (stage === 'poll') {
          sendJson(response, {
            task: { id: 'pending-task', status: { state: 'TASK_STATE_WORKING' } },
          });
        } else {
          response.writeHead(200, {
            'Content-Type': stage === 'stream' ? 'text/event-stream' : 'application/a2a+json',
            'X-Fixture-Pending': stage,
          });
          response.write(
            stage === 'stream'
              ? `data: ${JSON.stringify({ task: { id: 'pending-task', status: { state: 'TASK_STATE_WORKING' } } })}\n\n`
              : '{"task":',
          );
        }
      };
      observeResponse = (response) => {
        if (response.headers.get('X-Fixture-Pending') === 'body') {
          const read = response.text.bind(response);
          vi.spyOn(response, 'text').mockImplementation(() => {
            const pending = read();
            started.resolve();
            return pending;
          });
        } else if (response.headers.get('X-Fixture-Pending') === 'stream' && response.body) {
          const reader = response.body.getReader();
          const read = reader.read.bind(reader);
          let reads = 0;
          vi.spyOn(response.body, 'getReader').mockReturnValue(reader);
          vi.spyOn(reader, 'read').mockImplementation(() => {
            const pending = read();
            if (++reads === 2) {
              started.resolve();
            }
            return pending;
          });
        }
      };
      const target = new A2AProvider(`a2a:${url}`, {
        config: {
          mode: stage === 'stream' ? 'stream' : 'send',
          transformResponse: (_json: unknown, text: string) => ({
            output: text,
            cost: 0.25,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
          }),
        },
      });
      const targetCall = vi.spyOn(target, 'callApi');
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
        prompts: [toPrompt('A2A simulation fixture')],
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
        interrupted = true;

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
              sessionId: 'a2a-session',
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
        expect(targetCall).toHaveBeenCalledTimes(2);
        expect(simulationCall).toHaveBeenCalledTimes(previousTurn ? 1 : 2);
        expect(userCall).toHaveBeenCalledTimes(previousTurn ? 1 : 0);
        expect(postCount).toBe(2);
        expect(pollCount).toBe(stage === 'poll' ? 1 : 0);
        expect(messages).toEqual([
          expect.objectContaining({ role: 'ROLE_USER', parts: expect.any(Array) }),
          expect.objectContaining({ role: 'ROLE_USER', parts: expect.any(Array) }),
        ]);
      } finally {
        controller.abort(reason);
        await pending;
      }
    },
  );

  it('keeps direct caller cancellation as a resolved provider error', async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    handleRequest = () => started.resolve();
    const target = new A2AProvider(`a2a:${url}`);
    const pending = target.callApi('standalone request', undefined, {
      abortSignal: controller.signal,
    });
    await started.promise;
    controller.abort(new Error('standalone cancellation'));
    await expect(pending).resolves.toEqual({
      error: 'A2A Provider error: standalone cancellation',
    });
  });

  it.each(['Error', 'TimeoutError', 'AbortError'])(
    'keeps independent %s failures out of cancellation accounting',
    async (name) => {
      const controller = new AbortController();
      const failure = Object.assign(new Error('independent response failure'), { name });
      const target = new A2AProvider(`a2a:${url}`, {
        config: {
          transformResponse: () => {
            if (name !== 'AbortError') {
              controller.abort(new Error('concurrent pause'));
            }
            throw failure;
          },
        },
      });
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
          target.callApi('independent failure', undefined, { abortSignal: controller.signal }),
        ),
      ).resolves.toEqual({ error: 'A2A Provider error: independent response failure' });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('does not report an extra snapshot for a normally completed target', async () => {
    const target = new A2AProvider(`a2a:${url}`);
    const onTargetResponse = vi.fn();
    await expect(
      withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
        target.callApi('completed request'),
      ),
    ).resolves.toMatchObject({ output: 'completed target', sessionId: 'a2a-session' });
    expect(onTargetResponse).not.toHaveBeenCalled();
  });
});
