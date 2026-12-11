import { randomUUID } from 'crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { ElevenLabsAgentsProvider } from '../../src/providers/elevenlabs/agents';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { TestSuite } from '../../src/types/index';

const fetchMock = vi.fn<typeof fetch>();
const endpoint = 'https://elevenlabs.example.test/v1/convai/agents/fixture/simulate-conversation';

function createTarget() {
  return Object.assign(
    new ElevenLabsAgentsProvider('elevenlabs:agents', {
      config: {
        apiKey: 'fixture',
        agentId: 'fixture',
        baseUrl: 'https://elevenlabs.example.test/v1',
        retries: 0,
      },
    }),
    { delay: 0 },
  );
}

function completedResponse() {
  return new Response(
    JSON.stringify({
      conversation_id: 'completed-conversation',
      status: 'completed',
      simulated_conversation: [
        { role: 'user', content: 'seeded question' },
        { role: 'agent', content: 'completed ElevenLabs answer' },
      ],
      analysis: {
        call_successful: true,
        transcript_summary: 'completed ElevenLabs answer',
      },
      llm_usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, model: 'fixture' },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function pendingTransport(
  stage: 'request' | 'body',
  started: ReturnType<typeof createDeferred<void>>,
) {
  fetchMock.mockImplementationOnce(async (url, options) => {
    expect(url).toBe(endpoint);
    const signal = options?.signal;
    if (!signal) {
      throw new Error('Expected the actual ElevenLabs client request signal');
    }
    // Keep the client, provider, native Response reader and evaluator real.
    // Only HTTP transport is replaced, including a fresh native abort error.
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
            () => body.error(new DOMException('Native response body aborted', 'AbortError')),
            { once: true },
          );
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
    const readJson = response.json.bind(response);
    vi.spyOn(response, 'json').mockImplementation(() => {
      const pending = readJson();
      started.resolve();
      return pending;
    });
    return response;
  });
}

describeCancellationEvaluator('ElevenLabs Agents simulated-user pause propagation', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each(['request', 'body'] as const)(
    'resumes an unfinished target after pausing its %s without a target delay',
    async (stage) => {
      const started = createDeferred<void>();
      pendingTransport(stage, started);
      fetchMock.mockResolvedValueOnce(completedResponse());
      const target = createTarget();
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
        prompts: [toPrompt('ElevenLabs simulated-user cancellation')],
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
            throw new Error(
              'Evaluation ended before the ElevenLabs request reached its pause point',
            );
          }),
        ]);
        controller.abort(new Error(`pause the ElevenLabs ${stage}`));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        expect(targetCall).toHaveBeenCalledOnce();
        expect(fetchMock).toHaveBeenCalledOnce();

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain('completed ElevenLabs answer');
        expect(rows[0].response?.error).toBeUndefined();
        expect(rows[0].response?.tokenUsage).toMatchObject({ prompt: 2, completion: 3, total: 5 });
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

  it.each(['request', 'body'] as const)(
    'keeps standalone %s cancellation as the original resolved provider error',
    async (stage) => {
      const started = createDeferred<void>();
      pendingTransport(stage, started);
      const target = createTarget();
      const controller = new AbortController();
      const pending = target.callApi('standalone question', undefined, {
        abortSignal: controller.signal,
      });
      try {
        await started.promise;
        controller.abort(new Error('standalone cancellation'));
        await expect(pending).resolves.toEqual({
          error: 'ElevenLabs Agents simulation error: standalone cancellation',
          metadata: { latency: expect.any(Number) },
        });
        expect(fetchMock).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
        await pending;
      }
    },
  );

  it.each(['Error', 'TimeoutError', 'AbortError'])(
    'keeps an independent %s failure as a provider error',
    async (name) => {
      const target = createTarget();
      const controller = new AbortController();
      const failure = Object.assign(new Error('independent transport failure'), { name });
      fetchMock.mockRejectedValueOnce(failure);
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
          target.callApi('independent failure', undefined, { abortSignal: controller.signal }),
        ),
      ).resolves.toEqual({
        error: 'ElevenLabs Agents simulation error: independent transport failure',
        metadata: { latency: expect.any(Number) },
      });
      expect(controller.signal.aborted).toBe(false);
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('preserves an earlier provider cleanup abort when the caller cancels afterward', async () => {
    const target = createTarget();
    const caller = new AbortController();
    const started = createDeferred<void>();
    let ownerReason: unknown;
    fetchMock.mockImplementationOnce(async (_url, options) => {
      const signal = options?.signal;
      if (!signal) {
        throw new Error('Expected the actual ElevenLabs client request signal');
      }
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            ownerReason = signal.reason;
            caller.abort(new Error('later caller cancellation'));
            reject(ownerReason);
          },
          { once: true },
        );
        started.resolve();
      });
    });
    const onTargetResponse = vi.fn();
    const pending = withProviderCallExecutionContext(
      { targetProvider: target, onTargetResponse },
      () => target.callApi('provider cleanup', undefined, { abortSignal: caller.signal }),
    );
    await started.promise;
    await target.cleanup();
    await expect(pending).resolves.toEqual({
      error: `ElevenLabs Agents simulation error: ${(ownerReason as Error).message}`,
      metadata: { latency: expect.any(Number) },
    });
    expect(ownerReason).not.toBe(caller.signal.reason);
    expect(caller.signal.aborted).toBe(true);
    expect(onTargetResponse).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('retains a fulfilled simulation response when cancellation arrives with its parsed body', async () => {
    const target = createTarget();
    const controller = new AbortController();
    const response = completedResponse();
    const readJson = response.json.bind(response);
    vi.spyOn(response, 'json').mockImplementation(async () => {
      const result = await readJson();
      controller.abort(new Error('cancel after the completed body'));
      return result;
    });
    fetchMock.mockResolvedValueOnce(response);
    const onTargetResponse = vi.fn();
    await expect(
      withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
        target.callApi('completed simulation', undefined, { abortSignal: controller.signal }),
      ),
    ).resolves.toMatchObject({
      output: 'completed ElevenLabs answer',
      cached: false,
      tokenUsage: { prompt: 2, completion: 3, total: 5 },
      metadata: { conversationId: 'completed-conversation' },
    });
    expect(controller.signal.aborted).toBe(true);
    expect(onTargetResponse).not.toHaveBeenCalled();
  });
});
