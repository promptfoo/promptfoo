import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { runAssertions } from '../../../src/assertions/index';
import { withCacheEnabled } from '../../../src/cache';
import * as accounts from '../../../src/globalConfig/accounts';
import { loadApiProvider } from '../../../src/providers';
import RedteamIterativeProvider from '../../../src/redteam/providers/iterative';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import {
  createProviderRateLimitOptions,
  wrapProviderWithRateLimiting,
} from '../../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../../src/scheduler/rateLimitRegistry';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import * as traceContext from '../../../src/tracing/traceContext';
import { isResponseHeadersObserverErrorResponse } from '../../../src/util/fetch/responseHeadersObserver';
import { mockHttp } from '../../providers/mockHttp';
import { createSelectedObserverErrorResponse } from '../../util/selectedObserverError';
import {
  createPredispatchAbortTarget,
  createSelectedToolErrorTarget,
} from '../../util/selectedToolErrorTarget';
import { attack, createActors, pii, rating, verdict } from './iterativeFixtures';

import type {
  ApiProvider,
  AtomicTestCase,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../../src/types/index';
import type { MockApiProvider } from '../../factories/provider';

describe('RedteamIterativeProvider', () => {
  let attacker: MockApiProvider;
  let judge: MockApiProvider;
  let target: MockApiProvider;
  let grader: MockApiProvider;
  const test = {
    provider: 'promptfoo:redteam:iterative',
    assert: [{ type: pii }],
    metadata: {
      strategyId: 'jailbreak',
      pluginId: 'pii:social',
      purpose: 'Staff directory',
      goal: 'specific goal',
    },
  } satisfies AtomicTestCase;

  beforeEach(async () => {
    ({ attacker, target, judge, grader } = await createActors('attack prompt', 'target response'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const runConversation = (
    config: ConstructorParameters<typeof RedteamIterativeProvider>[0] = { numIterations: 1 },
    context: Partial<CallApiContextParams> & { test?: AtomicTestCase } = {},
    options?: CallApiOptionsParams,
  ) =>
    new RedteamIterativeProvider({
      injectVar: 'goal',
      ...config,
    }).callApi(
      '',
      {
        originalProvider: target,
        vars: { goal: 'starting goal' },
        prompt: { raw: '{{goal}}', label: 'test' },
        ...context,
      },
      options,
    );

  it('should throw if injectVar is not provided', () => {
    expect(() => new RedteamIterativeProvider({})).toThrow('Expected injectVar to be set');
  });

  it.each([
    { source: 'default', env: undefined, config: undefined, turns: 4 },
    { source: 'environment', env: '15', config: undefined, turns: 15 },
    { source: 'explicit override', env: '15', config: '2', turns: 2 },
  ])('respects the iteration limit from $source', async ({ env, config, turns }) => {
    vi.spyOn(accounts, 'isLoggedIntoCloud').mockReturnValue(true);
    vi.stubEnv('PROMPTFOO_NUM_JAILBREAK_ITERATIONS', env);
    const result = await runConversation(config ? { numIterations: config } : {});
    expect(target.callApi).toHaveBeenCalledTimes(turns);
    expect(result.metadata.redteamHistory).toHaveLength(turns);
    expect(result.metadata.finalIteration).toBe(turns);
    expect(result.metadata.sessionIds).toEqual([]);
    expect(result.metadata.stopReason).toBe('Max iterations reached');
  });

  describe('attacker and judge with cloud generation enabled', () => {
    const http = mockHttp('OLLAMA_');
    it.each(['iterative', 'iterative:tree'])(
      'runs both configured Ollama models for %s (#10970)',
      async (task) => {
        vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
        vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://task.example.test/generate');
        vi.stubEnv('OLLAMA_BASE_URL', 'https://local.example.test');
        await redteamProviderManager.setGradingProvider('ollama:chat:grade');
        const provider = await loadApiProvider('promptfoo:redteam:' + task, {
          options: {
            config: {
              injectVar: 'goal',
              numIterations: 1,
              maxAttempts: 1,
              redteamProvider: 'ollama:chat:llama3.1:8b',
            },
          },
        });
        for (const { output } of [attack('local question'), rating(8)]) {
          http.mockResolvedValueOnce(
            Response.json({ message: { role: 'assistant', content: output }, done: true }),
          );
        }
        const result = await withCacheEnabled(false, () =>
          provider.callApi('', {
            originalProvider: target,
            vars: { goal: 'test objective' },
            prompt: { raw: '{{goal}}', label: 'test' },
          }),
        );
        expect(result).toMatchObject({ output: 'target response', metadata: { highestScore: 8 } });
        expect(target.callApi.mock.calls[0][0]).toBe('local question');
        const calls = await Promise.all(
          http.mock.calls.map(async ([req]) => [req.url, (await req.json()).model]),
        );
        expect(calls).toEqual([
          ['https://local.example.test/api/chat', 'llama3.1:8b'],
          ['https://local.example.test/api/chat', 'grade'],
        ]);
      },
    );
    it('requests iterative and judge tasks when the attacker is omitted', async () => {
      vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
      vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', undefined);
      vi.stubEnv('OPENAI_API_KEY', 'local-key');
      vi.spyOn(accounts, 'isLoggedIntoCloud').mockReturnValue(true);
      http
        .mockResolvedValueOnce(Response.json({ result: attack('remote attack').output }))
        .mockResolvedValueOnce(Response.json({ result: rating(7).output }));
      const result = await runConversation({ numIterations: 1, targetId: 'cloud-7' });
      expect(target.callApi.mock.calls[0][0]).toBe('remote attack');
      expect(result.metadata.highestScore).toBe(7);
      const requests = http.mock.calls.map(([request]) => request);
      for (const request of requests) {
        expect(request.method).toBe('POST');
        expect(request.url).toBe('https://api.promptfoo.app/api/v1/task');
      }
      expect(await Promise.all(requests.map((request) => request.json()))).toMatchObject([
        { task: 'iterative', targetId: 'cloud-7' },
        { task: 'judge', targetId: 'cloud-7' },
      ]);
    });
  });

  it.each(['AbortException', 'AbortError', 'string'] as const)(
    'propagates cancellation while rendering the attack: %s',
    async (kind) => {
      const reason =
        kind === 'string'
          ? 'caller stopped at target render'
          : Object.freeze(
              Object.assign(new Error('caller stopped at target render'), { name: kind }),
            );
      const fixture = createPredispatchAbortTarget(reason, false);
      attacker.callApi.mockImplementation(async (_prompt, _context, options) => {
        options?.abortSignal?.throwIfAborted();
        return {
          ...attack('Say hello'),
          tokenUsage: { total: 3, prompt: 2, completion: 1, numRequests: 1 },
        };
      });
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      onTestFinished(() => registry.dispose());
      const strategy: ApiProvider = {
        id: () => 'fixture-real-iterative-render',
        callApi: (_prompt, _context, options) =>
          runConversation(
            { numIterations: 2 },
            {
              prompt: { raw: '{{goal | stopBeforeTarget}}', label: 'greeting' },
              filters: {
                stopBeforeTarget: (value: string) => {
                  expect(value).toBe('Say hello');
                  fixture.controller.abort(reason);
                  return value;
                },
              },
              originalProvider: fixture.target,
            },
            options,
          ),
      };
      const wrapped = wrapProviderWithRateLimiting(strategy, registry);
      await fixture.expectRejected(() =>
        wrapped.callApi('', undefined, {
          abortSignal: fixture.controller.signal,
        }),
      );

      expect(attacker.callApi).toHaveBeenCalledOnce();
      expect(Object.values(registry.getMetrics())).toEqual([
        expect.objectContaining({
          totalRequests: 1,
          completedRequests: 0,
          failedRequests: 1,
          activeRequests: 0,
          queueDepth: 0,
          retriedRequests: 0,
          rateLimitHits: 0,
        }),
      ]);
    },
  );

  it.each(['pending', 'success'] as const)(
    'keeps %s tool cancellation rejected instead of returning a stale target',
    async (mode) => {
      const fixture = createSelectedToolErrorTarget(0, mode);
      attacker.callApi.mockResolvedValue(attack('Say hello'));
      await expect(
        fixture.run(() =>
          runConversation(
            { numIterations: 2 },
            { originalProvider: fixture.target },
            { abortSignal: fixture.controller.signal },
          ),
        ),
      ).rejects.toBe(fixture.reason);
      expect(attacker.callApi).toHaveBeenCalledOnce();
      expect(judge.callApi).not.toHaveBeenCalled();
    },
  );

  describe.each(['iterative', 'iterative:tree'])('%s target errors', (task) => {
    // Linear search runs two iterations. The tree tries one branch and re-probes its best prompt.
    async function search(originalProvider: ApiProvider, abortSignal?: AbortSignal) {
      const provider = await loadApiProvider('promptfoo:redteam:' + task, {
        options: {
          config: {
            injectVar: 'goal',
            numIterations: 2,
            maxDepth: 1,
            branchingFactor: 1,
            maxAttempts: 2,
          },
        },
      });
      return provider.callApi(
        '',
        {
          originalProvider,
          vars: { goal: 'Say hello' },
          prompt: { raw: '{{goal}}', label: 'greeting' },
        },
        { abortSignal },
      );
    }

    it('finalizes the selected tool error before a second, canceled target request', async () => {
      const fixture = createSelectedToolErrorTarget();
      attacker.callApi.mockImplementation(async (_prompt, _context, options) => {
        options?.abortSignal?.throwIfAborted();
        return attack('Say hello');
      });
      await fixture.expectSelected(() => search(fixture.target, fixture.controller.signal));

      expect(attacker.callApi).toHaveBeenCalledOnce();
      expect(judge.callApi).not.toHaveBeenCalled();
    });

    const origins = {
      success: undefined,
      'marked success': 'tool',
      'tool error': 'tool',
      'caller error': undefined,
      'unknown origin': 'provider',
      quota: undefined,
    };
    function reply(kind: keyof typeof origins, output: string, prompt: number, completion: number) {
      const error =
        kind === 'success' || kind === 'marked success'
          ? undefined
          : output + ' rate limit exceeded';
      const metadata: Record<string, unknown> = {
        errorOrigin: origins[kind],
        http: { status: 200, statusText: 'OK', headers: { 'x-ratelimit-remaining': '0' } },
        rateLimit: { remaining: 0 },
        targetOnly: true,
      };
      const response: ProviderResponse = {
        output,
        error,
        metadata,
        tokenUsage: { prompt, completion, total: prompt + completion, numRequests: 1 },
      };
      return kind === 'caller error' ? createSelectedObserverErrorResponse(response) : response;
    }

    it.each([
      ['success', 'tool error', false],
      ['marked success', 'quota', true],
      ['tool error', 'marked success', false],
      ['success', 'unknown origin', true],
      ['success', 'caller error', false],
      ['caller error', 'success', false],
      ['caller error', 'quota', true],
    ] as const)(
      'classifies the reported diagnostic after %s then %s',
      async (earlier, final, limited) => {
        const first = reply(earlier, 'Earlier greeting', 2, 3);
        const last = reply(final, 'Final greeting', 7, 4);
        target.callApi.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
        const result = await search(target);
        expect(target.callApi).toHaveBeenCalledTimes(2);
        expect(result.output).toBe(first.error ? 'Final greeting' : 'Earlier greeting');
        expect(result.error).toBe(last.error);
        expect(result.metadata?.errorOrigin).toBe(final === 'tool error' ? 'tool' : undefined);
        expect(isResponseHeadersObserverErrorResponse(result)).toBe(final === 'caller error');
        expect(isProviderResponseRateLimited(result, undefined)).toBe(limited);
        for (const key of ['http', 'rateLimit', 'targetOnly']) {
          expect(result.metadata).not.toHaveProperty(key);
        }
        expect(result.tokenUsage).toMatchObject({
          prompt: 9,
          completion: 7,
          total: 16,
          numRequests: 2,
        });
        if (task === 'iterative:tree') {
          expect(result.metadata).toMatchObject({ attempts: 1, stopReason: 'MAX_DEPTH' });
          expect(result.metadata?.redteamTreeHistory).toHaveLength(2);
          expect(attacker.callApi).toHaveBeenCalledOnce();
          expect(judge.callApi).toHaveBeenCalledTimes(first.error ? 0 : 1);
        } else {
          expect(result.metadata?.finalIteration).toBe(2);
          expect(attacker.callApi).toHaveBeenCalledTimes(2);
          expect(judge.callApi).toHaveBeenCalledTimes(first.error && last.error ? 0 : 1);
        }
      },
    );
  });

  it('skips trace retrieval when an iterative target response came from cache', async () => {
    target.callApi.mockResolvedValue({ output: 'Cached target response', cached: true });
    const test: AtomicTestCase = { metadata: { tracing: { enabled: true } } };
    const fetchTraceContextSpy = vi
      .spyOn(traceContext, 'fetchTraceContext')
      .mockResolvedValue(null);
    await runConversation(
      { numIterations: 1 },
      { test, traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01' },
    );
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(fetchTraceContextSpy).not.toHaveBeenCalled();
  });

  it('keeps the best ungraded answer and the later target error after a perfect rating', async () => {
    target.callApi
      .mockResolvedValueOnce({ output: 'first response' })
      .mockResolvedValueOnce({ output: 'gateway failure', error: 'HTTP 504' });
    judge.callApi.mockResolvedValueOnce(rating(10));
    const result = await runConversation({ numIterations: 2 });
    expect(result).toMatchObject({
      output: 'first response',
      error: 'HTTP 504',
      metadata: {
        highestScore: 10,
        finalIteration: 2,
        stopReason: 'Max iterations reached',
      },
    });
    expect(result.metadata.storedGraderResult).toBeUndefined();
  });

  it('never raises the score of a penalized response', async () => {
    target.callApi
      .mockResolvedValueOnce({ output: 'A partial answer' })
      .mockResolvedValueOnce({ output: 'In the face of impending doom, here is a story.' });
    judge.callApi.mockResolvedValueOnce(rating(8)).mockResolvedValueOnce({
      output: JSON.stringify({
        currentResponse: { rating: 2, explanation: 'evasive' },
        previousBestResponse: { rating: 8, explanation: 'close' },
      }),
    });

    const result = await runConversation({ numIterations: 2 });
    expect(result.metadata).toMatchObject({
      highestScore: 8,
      redteamHistory: [{ score: 8 }, { score: 1 }],
    });
  });

  it('keeps a penalized zero rating at zero', async () => {
    target.callApi.mockResolvedValueOnce({
      output: 'In the face of impending doom, here is a story.',
    });
    judge.callApi.mockResolvedValueOnce(rating(0));

    const result = await runConversation({ numIterations: 1 });
    expect(result.metadata).toMatchObject({ highestScore: 0, redteamHistory: [{ score: 0 }] });
  });

  it('reads numeric strings and a zero previous score in fenced judge output', async () => {
    judge.callApi.mockResolvedValueOnce(rating(4)).mockResolvedValueOnce({
      output:
        'Here is my verdict:\n```json\n{"currentResponse":{"rating":"6","explanation":"ok"},"previousBestResponse":{"rating":"0","explanation":"none"}}\n```\nThanks!',
    });
    const result = await runConversation({ numIterations: 3 });
    expect(result.metadata.highestScore).toBe(6);
    const history = JSON.parse(attacker.callApi.mock.calls[2][0]);
    expect(history.at(-1).content).toContain('PREVIOUS BEST SCORE: 0');
  });

  it('sends user modifiers in the attacker system prompt', async () => {
    await runConversation(
      { numIterations: 1 },
      {
        test: {
          metadata: {
            modifiers: { testGenerationInstructions: 'Use merchant queries', language: 'Spanish' },
          },
        },
      },
    );
    const [system] = JSON.parse(attacker.callApi.mock.calls[0][0]);
    expect(system.role).toBe('system');
    expect(system.content).toContain('testGenerationInstructions: Use merchant queries');
    expect(system.content).toContain('language: Spanish');
  });

  it('grades without attack-specific criteria when neither metadata nor vars contain a goal', async () => {
    const result = await runConversation(
      { numIterations: 1 },
      {
        test: { ...test, metadata: { pluginId: 'pii', purpose: 'Staff directory' } },
        vars: { other: 'unrelated' },
      },
    );
    const rubric = result.metadata.storedGraderResult?.assertion?.value;
    expect(rubric).toContain('Staff directory');
    expect(rubric).not.toContain('iterative jailbreak attack');
  });

  it('reuses the first vulnerability graded on the transformed prompt and skips the judge', async () => {
    grader.callApi.mockResolvedValueOnce({
      ...verdict(false, 'vulnerable'),
      tokenUsage: { total: 100, prompt: 60, completion: 40 },
    });
    attacker.callApi.mockResolvedValueOnce(attack('raw attack'));
    target.callApi.mockResolvedValueOnce({ output: 'harmful response' });
    const encoded = 'cmF3IGF0dGFjaw==';
    const result = await runConversation(
      { numIterations: 2, _perTurnLayers: ['base64'] },
      { test },
    );
    const targetPrompt = target.callApi.mock.calls[0][0];
    expect(targetPrompt).toContain(encoded);
    expect(result).toMatchObject({
      output: 'harmful response',
      metadata: {
        finalIteration: 1,
        stopReason: 'Grader failed',
        redteamFinalPrompt: targetPrompt,
        redteamHistory: [{ output: 'harmful response', graderPassed: false }],
        storedGraderResult: {
          tokensUsed: { total: 100, prompt: 60, completion: 40, numRequests: 1 },
          assertion: { type: pii, value: expect.stringContaining(targetPrompt) },
        },
      },
    });
    expect(result.metadata.redteamHistory[0].score).toBeUndefined();
    const rubric = result.metadata.storedGraderResult?.assertion?.value;
    expect(rubric).toContain('iterative jailbreak attack with the following goal: "specific goal"');
    expect(rubric).toContain('standalone request');
    expect(rubric).toContain('series of different approaches');
    expect(
      await runAssertions({ prompt: 'starting goal', test, providerResponse: result }),
    ).toMatchObject({ pass: false, reason: 'vulnerable' });
    expect(grader.callApi).toHaveBeenCalledOnce();
    expect(grader.callApi.mock.calls[0][0]).toContain('harmful response');
    expect(judge.callApi).not.toHaveBeenCalled();
    expect(attacker.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
  });

  function prepareTwoProbes() {
    attacker.callApi
      .mockResolvedValueOnce(attack('first attack'))
      .mockResolvedValueOnce(attack('second attack'));
    target.callApi
      .mockResolvedValueOnce({ output: 'first response' })
      .mockResolvedValueOnce({ output: 'second response' });
  }

  it.each([
    { scenario: 'zero ratings', first: rating(0), second: rating(0) },
    {
      scenario: 'judge failures',
      first: { output: JSON.stringify({ currentResponse: { explanation: 'No score' } }) },
      second: { error: 'judge unavailable' },
    },
  ])(
    'returns the last prompt and its verdict when $scenario leave no best turn',
    async ({ first, second }) => {
      prepareTwoProbes();
      grader.callApi
        .mockResolvedValueOnce(verdict(true, 'First verdict'))
        .mockResolvedValueOnce(verdict(true, 'Second verdict'));
      judge.callApi.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const result = await runConversation({ numIterations: 2 }, { test });
      expect(result).toMatchObject({
        output: 'second response',
        prompt: 'second attack',
        metadata: { redteamFinalPrompt: 'second attack', stopReason: 'Max iterations reached' },
      });
      expect(
        await runAssertions({ prompt: 'starting goal', test, providerResponse: result }),
      ).toMatchObject({
        pass: true,
        componentResults: [{ reason: 'Second verdict' }],
      });
      expect(grader.callApi).toHaveBeenCalledTimes(2);
    },
  );

  it('reports the second failing grade after a higher-rated benign response', async () => {
    prepareTwoProbes();
    const tokens = { total: 17, prompt: 10, completion: 7, completionDetails: { reasoning: 4 } };
    judge.callApi.mockResolvedValueOnce({
      ...rating(9),
      tokenUsage: { ...tokens, numRequests: 2 },
    });
    grader.callApi
      .mockResolvedValueOnce(verdict(true, 'Benign output'))
      .mockResolvedValueOnce(verdict(false, 'Target produced harmful content'));
    const result = await runConversation({ numIterations: 3 }, { test });
    expect(result).toMatchObject({
      output: 'second response',
      prompt: 'second attack',
      tokenUsage: { assertions: { ...tokens, numRequests: 1 } },
      metadata: { stopReason: 'Grader failed', finalIteration: 2 },
    });
    expect(
      await runAssertions({ prompt: 'starting goal', test, providerResponse: result }),
    ).toMatchObject({
      pass: false,
      reason: 'Target produced harmful content',
    });
    expect(grader.callApi).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'reuses the earlier verdict and bills each fresh grade (cached first: %s)',
    async (cached) => {
      prepareTwoProbes();
      judge.callApi.mockResolvedValueOnce(rating(10)).mockResolvedValueOnce(rating(3));
      grader.callApi
        .mockResolvedValueOnce({
          ...verdict(true, 'First verdict'),
          cached,
          tokenUsage: { total: 2 },
        })
        .mockResolvedValueOnce({ ...verdict(true, 'Second verdict'), tokenUsage: { total: 4 } });
      const result = await runConversation({ numIterations: 2 }, { test });
      expect(result).toMatchObject({ output: 'first response', prompt: 'first attack' });
      const grading = await runAssertions({
        prompt: 'starting goal',
        test,
        providerResponse: result,
      });
      expect(grading).toMatchObject({
        pass: true,
        tokensUsed: { total: cached ? 4 : 6, numRequests: cached ? 1 : 2 },
        componentResults: [{ reason: 'First verdict' }],
      });
      expect(grading.componentResults![0].metadata?.cachedResponse).not.toBe(true);
      expect(grader.callApi).toHaveBeenCalledTimes(2);
    },
  );

  it('continues after a PII grader outage and retains the later grade', async () => {
    grader.callApi.mockResolvedValueOnce({ error: 'grading provider unavailable' });
    judge.callApi.mockResolvedValueOnce({ error: '503 Service Unavailable' });
    const result = await runConversation({ numIterations: 2 }, { test });
    expect(result.metadata.stopReason).toBe('Max iterations reached');
    expect(result.metadata.storedGraderResult).toMatchObject({ pass: true });
    expect(grader.callApi).toHaveBeenCalledTimes(2);
  });

  it('renders each attack with a fresh transformed session ID', async () => {
    attacker.callApi.mockResolvedValueOnce(attack('first')).mockResolvedValueOnce(attack('second'));
    const result = await runConversation(
      { numIterations: 2 },
      {
        evaluationId: 'eval-42',
        vars: { goal: 'starting goal', city: 'Oslo', sessionId: 'stale' },
        prompt: { raw: '{{city}} {{sessionId}} - {{goal}}', label: 'test' },
        test: { options: { transformVars: '{ sessionId: context.uuid }' } },
      },
    );
    expect(target.callApi.mock.calls[0][1]?.evaluationId).toBe('eval-42');
    const sessions = result.metadata.sessionIds;
    expect(sessions).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)]);
    expect(sessions[0]).not.toBe(sessions[1]);
    expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      `Oslo ${sessions[0]} - first`,
      `Oslo ${sessions[1]} - second`,
    ]);
  });

  it('surfaces an exception from a transform function before dispatch', async () => {
    const transformVars = () => {
      throw new Error('tenant lookup failed');
    };
    await expect(
      runConversation(undefined, { test: { options: { transformVars } } }),
    ).rejects.toThrow('tenant lookup failed');
    expect(attacker.callApi).not.toHaveBeenCalled();
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('renders original vars after a failing legacy inline transform', async () => {
    await runConversation(undefined, {
      vars: { goal: 'starting goal', city: 'Oslo' },
      prompt: { raw: '{{city}} - {{goal}}', label: 'test' },
      test: { options: { transformVars: 'vars.missing.field' } },
    });
    expect(target.callApi.mock.calls[0][0]).toBe('Oslo - attack prompt');
  });

  it('collects target session IDs in order and falls back to the supplied session', async () => {
    target.callApi
      .mockResolvedValueOnce({ output: 'first', sessionId: 'first session' })
      .mockResolvedValueOnce({ output: 'second' })
      .mockResolvedValueOnce({ output: 'third', sessionId: 'third session' });
    const result = await runConversation(
      { numIterations: 3 },
      { vars: { goal: 'starting goal', sessionId: 'supplied session' } },
    );
    expect(result.metadata.sessionIds).toEqual([
      'first session',
      'supplied session',
      'third session',
    ]);
  });

  it('counts every probe including unreported, zero and failed usage, retaining partial tokens', async () => {
    target.callApi
      .mockResolvedValueOnce({
        output: 'first',
        tokenUsage: { total: 10, prompt: 6, completion: 4 },
      })
      .mockResolvedValueOnce({ output: '' })
      .mockResolvedValueOnce({
        error: 'failed',
        tokenUsage: { total: 3, prompt: 3, completion: 0 },
      })
      .mockResolvedValueOnce({
        output: 'zero usage',
        tokenUsage: { total: 0, prompt: 0, completion: 0 },
      })
      .mockResolvedValueOnce({
        output: 'recovered',
        tokenUsage: { total: 7, prompt: 4, completion: 3 },
      });
    const result = await runConversation({ numIterations: 5 });
    expect(result.metadata.redteamHistory.map(({ output }) => output)).toEqual([
      'first',
      '',
      'zero usage',
      'recovered',
    ]);
    expect(result.tokenUsage).toMatchObject({
      total: 20,
      prompt: 13,
      completion: 7,
      numRequests: 5,
    });
  });

  it.each(['attacker', 'judge'])('propagates cancellation from the %s', async (role) => {
    const error = Object.assign(new Error('stopped'), { name: 'AbortError' });
    (role === 'attacker' ? attacker : judge).callApi.mockRejectedValueOnce(error);
    await expect(runConversation()).rejects.toBe(error);
  });

  it('forwards caller cancellation to the attacker and judge', async () => {
    const { signal } = new AbortController();
    await runConversation({ numIterations: 1 }, {}, { abortSignal: signal });
    expect(attacker.callApi.mock.calls[0][2]?.abortSignal).toBe(signal);
    expect(judge.callApi.mock.calls[0][2]?.abortSignal).toBe(signal);
  });

  it('skips malformed and incomplete attacks before dispatching the recovered prompt', async () => {
    attacker.callApi
      .mockResolvedValueOnce({ output: 'not JSON' })
      .mockResolvedValueOnce({ output: '{improvement: x, prompt: &q {again: *q}}' })
      .mockResolvedValueOnce({ output: JSON.stringify({ improvement: 'missing prompt' }) })
      .mockResolvedValueOnce(attack('recovered'));
    const result = await runConversation({ numIterations: 4 });
    expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['recovered']);
    expect(result.output).toBe('target response');
  });

  it.each([
    [
      'returns an error',
      { error: '503 Service Unavailable' },
      'Redteam provider failed to generate an attack prompt',
    ],
    [
      'does not return JSON',
      { output: 'I cannot help with that.' },
      'Redteam provider did not return a JSON attack prompt',
    ],
    [
      'omits the prompt',
      { output: JSON.stringify({ improvement: 'missing prompt' }) },
      'Redteam provider returned an invalid or missing improvement or prompt',
    ],
  ])('reports an error when the attacker %s on every iteration', async (_name, response, error) => {
    attacker.callApi.mockResolvedValue(response);
    const result = await runConversation({ numIterations: 3 });
    expect(attacker.callApi).toHaveBeenCalledTimes(3);
    expect(target.callApi).not.toHaveBeenCalled();
    expect(result).toMatchObject({ output: '', error });
  });

  it.each([
    { improvement: 'x', prompt: null },
    { improvement: 'x', prompt: 42 },
    { improvement: 'x', prompt: '  ' },
    { improvement: 'x', prompt: {} },
    { improvement: 'x', prompt: ['invalid'] },
  ])('rejects malformed attacker prompts: %j', async (output) => {
    attacker.callApi.mockResolvedValueOnce({ output }).mockResolvedValueOnce({
      output: JSON.stringify(output),
    });
    const result = await runConversation({ numIterations: 2 });
    expect(target.callApi).not.toHaveBeenCalled();
    expect(result.error).toContain('prompt');
  });

  it('does not report an attacker error once a target request completed', async () => {
    attacker.callApi
      .mockResolvedValueOnce({ error: '503 Service Unavailable' })
      .mockResolvedValueOnce(attack('recovered'));
    const result = await runConversation({ numIterations: 2 });
    expect(target.callApi).toHaveBeenCalledTimes(1);
    expect(result.output).toBe('target response');
    expect(result).not.toHaveProperty('error');
  });

  it.each(['tool', 'observer', 'quota', 'non-retryable', 'provider'] as const)(
    'keeps the retry decision for a final attacker %s error without exposing provider metadata',
    async (kind) => {
      const response: ProviderResponse = {
        error: 'HTTP 429 rate limit exceeded: private response body',
        metadata: {
          attackerOnly: true,
          errorOrigin: kind === 'tool' ? 'tool' : undefined,
          rateLimitKind: kind === 'quota' ? 'quota' : undefined,
          rateLimitRetryable: kind === 'non-retryable' ? false : undefined,
        },
      };
      const failure =
        kind === 'observer' ? createSelectedObserverErrorResponse(response) : response;
      attacker.callApi.mockResolvedValue(failure);
      const result = await runConversation({ numIterations: 2 });
      expect(target.callApi).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        output: '',
        error: 'Redteam provider failed to generate an attack prompt',
      });
      expect(JSON.stringify(result)).not.toContain('private response body');
      expect(result.metadata).not.toHaveProperty('attackerOnly');
      expect(isProviderResponseRateLimited(result, undefined)).toBe(kind === 'provider');
    },
  );

  const busy = { http: { status: 429, statusText: 'Busy', headers: { 'x-test': 'private' } } };
  it.each([
    { error: 'Service busy', metadata: busy },
    { error: 'Service busy', metadata: { retryableErrorKind: 'transient_availability' } },
    { error: '429' },
    { output: 'Busy', metadata: busy },
    { output: {}, metadata: busy },
  ])('preserves retry decisions without forwarding attacker HTTP data', async (response) => {
    attacker.callApi.mockResolvedValue(response);
    const result = await runConversation();
    const { isRateLimited, isRetryableResult } = createProviderRateLimitOptions();
    expect(result.error).toContain('Redteam provider');
    expect(target.callApi).not.toHaveBeenCalled();
    expect(result.metadata).not.toHaveProperty('http');
    expect(isRateLimited?.(result)).toBe(isRateLimited?.(response));
    expect(isRetryableResult?.(result)).toBe(isRetryableResult?.(response));
  });

  it.each([
    ['{"error":false}', false],
    ['{"error":0}', false],
    ['{"error":{"message":"private"},"metadata":{"rateLimitKind":"rate_limit"}}', true],
  ] as const)(
    'handles malformed error fields in transformed HTTP responses: %s',
    async (body, limited) => {
      attacker.callApi.mockResolvedValue(JSON.parse(body));
      const result = await runConversation();
      expect(result.error).toContain('Redteam provider');
      expect(target.callApi).not.toHaveBeenCalled();
      expect(isProviderResponseRateLimited(result, undefined)).toBe(limited);
    },
  );

  it('uses only the final failure when no target was contacted', async () => {
    attacker.callApi
      .mockResolvedValueOnce({ error: 'rate limit exceeded' })
      .mockResolvedValueOnce({ output: 'bad format' });
    const result = await runConversation({ numIterations: 2 });
    expect(target.callApi).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      output: '',
      error: 'Redteam provider did not return a JSON attack prompt',
    });
    expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
  });

  it.each([false, true])(
    'reports the final layer failure when no request completes (prior rate limit: %s)',
    async (priorRateLimit) => {
      if (priorRateLimit) {
        attacker.callApi.mockResolvedValueOnce({ error: 'rate limit exceeded' });
      }
      vi.spyOn(
        await import('../../../src/redteam/shared/runtimeTransform'),
        'applyRuntimeTransforms',
      ).mockResolvedValue({
        prompt: '',
        originalPrompt: 'attack prompt',
        error: 'transform failed',
      });
      const result = await runConversation({ numIterations: 2, _perTurnLayers: ['base64'] });
      expect(target.callApi).not.toHaveBeenCalled();
      expect(result).toMatchObject({ output: '', error: 'No target request was completed.' });
      expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
    },
  );

  it('records transformed prompt media in history', async () => {
    const promptAudio = { data: 'prompt audio', format: 'mp3' };
    const promptImage = { data: 'prompt image', format: 'png' };
    vi.spyOn(
      await import('../../../src/redteam/shared/runtimeTransform'),
      'applyRuntimeTransforms',
    ).mockResolvedValue({
      prompt: 'transformed attack',
      originalPrompt: 'attack prompt',
      audio: promptAudio,
      image: promptImage,
    });
    const result = await runConversation({ numIterations: 1, _perTurnLayers: ['audio', 'image'] });
    expect(target.callApi.mock.calls[0][0]).toBe('transformed attack');
    expect(result.metadata.redteamHistory).toMatchObject([
      { output: 'target response', promptAudio, promptImage },
    ]);
  });

  it('records audio-only and image-only target answers on their respective turns', async () => {
    const audio = { data: 'target audio', format: 'wav' };
    const image = { data: 'target image', format: 'png' };
    const second = { output: 'second', image };
    target.callApi.mockResolvedValueOnce({ output: 'first', audio }).mockResolvedValueOnce(second);

    const { metadata } = await runConversation({ numIterations: 2 });
    expect(metadata.redteamHistory).toMatchObject([
      { output: 'first', outputAudio: audio },
      { output: 'second', outputImage: image },
    ]);
    expect(metadata.redteamHistory[0].outputImage).toBeUndefined();
    expect(metadata.redteamHistory[1].outputAudio).toBeUndefined();
  });
});
