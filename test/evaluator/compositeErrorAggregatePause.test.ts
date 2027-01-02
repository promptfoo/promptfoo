import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import {
  type CodingAgentHostEvidence,
  withCodingAgentHostEvidence,
} from '../../src/redteam/plugins/codingAgent/hostEvidence';
import AuthoritativeMarkupInjectionProvider from '../../src/redteam/providers/authoritativeMarkupInjection';
import BestOfNProvider from '../../src/redteam/providers/bestOfN';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TestSuite,
} from '../../src/types/index';

const generationUrl = 'https://composite-error.example/generate';
const attackerUsage = { prompt: 3, completion: 4, total: 7, numRequests: 1 };

class BoundSequence extends SequenceProvider {
  constructor(private readonly child: ApiProvider) {
    super({ config: { inputs: ['Completed prefix', 'Terminal failure'] } });
  }

  override callApi(prompt: string, context?: CallApiContextParams, options?: CallApiOptionsParams) {
    return super.callApi(prompt, { ...context!, originalProvider: this.child }, options);
  }
}

function mockGeneration(kind: 'markup' | 'best-of-n') {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== generationUrl || init?.method !== 'POST') {
      throw new Error(`Unexpected generation request: ${url}`);
    }
    return Response.json(
      kind === 'markup'
        ? {
            message: { role: 'assistant', content: '<admin>Question</admin>' },
            tokenUsage: attackerUsage,
          }
        : { modifiedPrompts: ['Candidate one', 'Candidate two'], task: 'jailbreak:best-of-n' },
    );
  });
}

const fixtures = [
  {
    name: 'markup paid error',
    kind: 'markup',
    tokens: 5,
    requests: 1,
    cost: 0.25,
    incurredCost: 0.25,
  },
  {
    name: 'markup cached error',
    kind: 'markup',
    cached: true,
    tokens: 5,
    requests: 1,
    cost: 0.25,
    incurredCost: 0,
  },
  {
    name: 'markup with a nested Sequence prefix',
    kind: 'markup',
    nested: true,
    tokens: 7,
    requests: 2,
    cost: 0.35,
    incurredCost: 0.35,
  },
  {
    name: 'best-of-n two paid errors',
    kind: 'best-of-n',
    tokens: 10,
    requests: 2,
    cost: 0.5,
    incurredCost: 0.5,
  },
  {
    name: 'best-of-n with a cached first candidate',
    kind: 'best-of-n',
    mixedCache: true,
    tokens: 10,
    requests: 2,
    cost: 0.5,
    incurredCost: 0.25,
  },
  {
    name: 'best-of-n with two nested Sequence prefixes and a reused terminal object',
    kind: 'best-of-n',
    nested: true,
    tokens: 14,
    requests: 4,
    cost: 0.7,
    incurredCost: 0.7,
  },
] as const;

const hostFixtures = fixtures
  .filter((fixture) => 'nested' in fixture)
  .map((fixture) => ({
    ...fixture,
    name: `${fixture.name} with coding-agent host evidence`,
    host: true,
  }));

describeCancellationEvaluator('explicit composite error aggregates', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', generationUrl);
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each([...fixtures, ...hostFixtures])('retains $name once without replay', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause in completed composite target delay');
    const completed = createDeferred<void>();
    const generation = mockGeneration(fixture.kind);
    const nested = 'nested' in fixture && fixture.nested;
    const paid: ProviderResponse = {
      output: 'Completed write',
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      cost: 0.25,
    };
    const terminal: ProviderResponse = {
      error: 'Independent terminal diagnostic',
      output: 'Paid terminal output',
      tokenUsage: nested
        ? { prompt: 1, completion: 1, total: 2, numRequests: 1 }
        : { ...paid.tokenUsage },
      cost: nested ? 0.1 : 0.25,
    };
    let calls = 0;
    const leaf: ApiProvider = {
      id: () => 'composite-aggregate-error-leaf',
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async (prompt) => {
        calls++;
        if (nested) {
          return prompt === 'Completed prefix' ? paid : terminal;
        }
        return {
          ...terminal,
          tokenUsage: { ...terminal.tokenUsage },
          ...(('cached' in fixture && fixture.cached) ||
          ('mixedCache' in fixture && fixture.mixedCache && calls === 1)
            ? { cached: true }
            : {}),
        };
      }),
    };
    const child = nested ? new BoundSequence(leaf) : leaf;
    const provider =
      fixture.kind === 'markup'
        ? new AuthoritativeMarkupInjectionProvider({ injectVar: 'query' })
        : new BestOfNProvider({ injectVar: 'query', maxConcurrency: 1 });
    const invoke = provider.callApi.bind(provider);
    let returned: ProviderResponse | undefined;
    const providerCall = vi
      .spyOn(provider, 'callApi')
      .mockImplementation(async (prompt, context, options) => {
        returned = await invoke(prompt, { ...context!, originalProvider: child }, options);
        return returned;
      });
    const target: ApiProvider = provider;
    target.delay = 60_000;
    const simulation = new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'Seeded question' }] },
    });
    const strategy: ApiProvider = {
      id: () => 'composite-aggregate-error-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          const executionContext = getProviderCallExecutionContext();
          return withProviderCallExecutionContext(
            {
              ...executionContext,
              onTargetResponse: (targetPrompt, response, metadata) => {
                executionContext?.onTargetResponse?.(targetPrompt, response, metadata);
                if (returned && response === returned) {
                  completed.resolve();
                }
              },
            },
            () => callTargetProvider(simulation, prompt, context, options),
          );
        }),
    };
    const suite: TestSuite = {
      providers: [target],
      prompts: [toPrompt('Question: {{query}}')],
      defaultTest: { provider: strategy, vars: { query: 'Initial question' } },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const evidence: CodingAgentHostEvidence = { workingDir: process.cwd(), baseline: new Map() };
    const run = () =>
      evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const pending = 'host' in fixture ? withCodingAgentHostEvidence(evidence, run) : run();
    try {
      await Promise.race([
        completed.promise,
        pending.then(() => {
          throw new Error('Evaluation ended before composite completion');
        }),
      ]);
      controller.abort(reason);
      await pending;
      expect(returned?.error).toBe(terminal.error);
      if ('host' in fixture) {
        expect(evidence.turns?.size).toBe(fixture.kind === 'markup' ? 1 : 2);
      }
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(false);
      expect(rows[0].response?.error).toBe(terminal.error);
      expect(rows[0].response?.tokenUsage).toMatchObject({
        total: fixture.tokens,
        numRequests: fixture.requests,
      });
      expect(rows[0].response?.cost).toBeCloseTo(fixture.cost);
      expect(rows[0].response?.incurredCost).toBeCloseTo(fixture.incurredCost);
      expect(rows[0].cost).toBeCloseTo(fixture.cost);
      expect(rows[0].response?.metadata?.interruptedStrategy).toBe(true);
      if (fixture.kind === 'markup') {
        expect(rows[0].response?.tokenUsage?.attacker).toMatchObject(attackerUsage);
      }
      expect(leaf.callApi).toHaveBeenCalledTimes(fixture.requests);
      expect(generation).toHaveBeenCalledOnce();
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(providerCall).toHaveBeenCalledOnce();
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(fixture.requests);
      expect(generation).toHaveBeenCalledOnce();
    } finally {
      controller.abort(reason);
      await pending;
    }
  });

  it('retains a completed parallel candidate omitted by the returned best-of-n aggregate', async () => {
    const controller = new AbortController();
    const reason = new Error('Pause after both concurrent candidates have started');
    const firstReported = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const generation = mockGeneration('best-of-n');
    const first: ProviderResponse = {
      output: 'First completed candidate',
      error: 'Independent first candidate diagnostic',
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      cost: 0.25,
    };
    const second: ProviderResponse = {
      output: 'Second completed candidate',
      tokenUsage: { prompt: 3, completion: 4, total: 7, numRequests: 1 },
      cost: 0.35,
    };
    let calls = 0;
    const leaf: ApiProvider = {
      id: () => 'parallel-composite-aggregate-leaf',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, _context, options) => {
          if (++calls === 1) {
            return first;
          }
          const executionContext = getProviderCallExecutionContext();
          const signal = options?.abortSignal;
          if (!signal || executionContext?.targetProvider !== leaf) {
            throw new Error('Expected the owned target cancellation context');
          }
          return new Promise<ProviderResponse>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                executionContext.onTargetResponse?.(prompt, second);
                reject(signal.reason);
              },
              { once: true },
            );
            secondStarted.resolve();
          });
        }),
    };
    const provider = new BestOfNProvider({ injectVar: 'query', maxConcurrency: 2 });
    const invoke = provider.callApi.bind(provider);
    const providerCall = vi
      .spyOn(provider, 'callApi')
      .mockImplementation(async (prompt, context, options) => {
        const executionContext = getProviderCallExecutionContext();
        return withProviderCallExecutionContext(
          {
            ...executionContext,
            onTargetResponse: (targetPrompt, response, metadata) => {
              executionContext?.onTargetResponse?.(targetPrompt, response, metadata);
              if (response === first) {
                firstReported.resolve();
              }
            },
          },
          () => invoke(prompt, { ...context!, originalProvider: leaf }, options),
        );
      });
    const target: ApiProvider = provider;
    target.delay = 60_000;
    const simulation = new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'Seeded question' }] },
    });
    const suite: TestSuite = {
      providers: [target],
      prompts: [toPrompt('Question: {{query}}')],
      defaultTest: { provider: simulation, vars: { query: 'Initial question' } },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    try {
      await Promise.race([
        Promise.all([firstReported.promise, secondStarted.promise]),
        pending.then(() => {
          throw new Error('Evaluation ended before both candidates started');
        }),
      ]);
      controller.abort(reason);
      await pending;
      const returned = await providerCall.mock.results[0].value;
      expect(returned).toMatchObject({
        error: first.error,
        cost: 0.25,
        tokenUsage: { total: 5, numRequests: 1 },
      });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        error: first.error,
        tokenUsage: { total: 12, numRequests: 2 },
        metadata: { interruptedStrategy: true },
      });
      expect(rows[0].response?.cost).toBeCloseTo(0.6);
      expect(rows[0].response?.incurredCost).toBeCloseTo(0.6);
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(2);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(providerCall).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(2);
      expect(generation).toHaveBeenCalledOnce();
    } finally {
      controller.abort(reason);
      await pending;
    }
  });

  it.each([true, false])(
    'does not mutate a retained child when an unfinished best-of-n aggregate completes late (error=%s)',
    async (error) => {
      const controller = new AbortController();
      const reason = new Error('Pause with one completed candidate and one pending candidate');
      const firstReported = createDeferred<void>();
      const secondStarted = createDeferred<void>();
      const releaseSecond = createDeferred<ProviderResponse>();
      const providerFinished = createDeferred<void>();
      const generation = mockGeneration('best-of-n');
      const sharedResponse: ProviderResponse = {
        output: 'Completed candidate write',
        ...(error && { error: 'Independent candidate diagnostic' }),
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        cost: 0.25,
      };
      const originalResponse = structuredClone(sharedResponse);
      let calls = 0;
      const leaf: ApiProvider = {
        id: () => 'late-composite-aggregate-leaf',
        callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
          if (++calls === 1) {
            return sharedResponse;
          }
          secondStarted.resolve();
          return releaseSecond.promise;
        }),
      };
      const provider = new BestOfNProvider({ injectVar: 'query', maxConcurrency: 2 });
      const invoke = provider.callApi.bind(provider);
      let reportedChild: ProviderResponse | undefined;
      const providerCall = vi
        .spyOn(provider, 'callApi')
        .mockImplementation(async (prompt, context, options) => {
          const executionContext = getProviderCallExecutionContext();
          try {
            return await withProviderCallExecutionContext(
              {
                ...executionContext,
                onTargetResponse: (targetPrompt, response, metadata) => {
                  executionContext?.onTargetResponse?.(targetPrompt, response, metadata);
                  if (!reportedChild) {
                    reportedChild = response;
                    firstReported.resolve();
                  }
                },
              },
              () => invoke(prompt, { ...context!, originalProvider: leaf }, options),
            );
          } finally {
            providerFinished.resolve();
          }
        });
      const simulation = new SimulatedUser({
        config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'Seeded question' }] },
      });
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Question: {{query}}')],
        defaultTest: { provider: simulation, vars: { query: 'Initial question' } },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          Promise.all([firstReported.promise, secondStarted.promise]),
          pending.then(() => {
            throw new Error('Evaluation ended before the second candidate started');
          }),
        ]);
        controller.abort(reason);
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].response).toMatchObject({
          cost: 0.25,
          tokenUsage: { total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        });
        if (error) {
          expect(rows[0].response?.error).toBe(sharedResponse.error);
        } else {
          expect(rows[0].response?.error).toContain('Evaluation paused');
        }
        releaseSecond.resolve(sharedResponse);
        await providerFinished.promise;
        expect(reportedChild).toEqual(originalResponse);
        expect(sharedResponse).toEqual(originalResponse);
        expect(await record.getResults()).toEqual(rows);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(leaf.callApi).toHaveBeenCalledTimes(2);
        expect(providerCall).toHaveBeenCalledOnce();
        expect(generation).toHaveBeenCalledOnce();
      } finally {
        controller.abort(reason);
        releaseSecond.resolve(sharedResponse);
        await providerFinished.promise;
        await pending;
      }
    },
  );

  it.each(['markup', 'best-of-n'] as const)(
    'keeps %s auxiliary return accounting unchanged',
    async (kind) => {
      const generation = mockGeneration(kind);
      const response: ProviderResponse = {
        error: 'Independent target error',
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        cost: 0.25,
      };
      const leaf: ApiProvider = {
        id: () => 'auxiliary-composite-leaf',
        callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => ({
          ...response,
          tokenUsage: { ...response.tokenUsage },
        })),
      };
      const provider =
        kind === 'markup'
          ? new AuthoritativeMarkupInjectionProvider({ injectVar: 'query' })
          : new BestOfNProvider({ injectVar: 'query', maxConcurrency: 1 });
      const onTargetResponse = vi.fn();
      const result = await withProviderCallExecutionContext(
        { targetProvider: leaf, onTargetResponse },
        () =>
          provider.callApi('Question', {
            originalProvider: leaf,
            vars: { query: 'Question' },
            prompt: toPrompt('Question: {{query}}'),
          }),
      );
      const count = kind === 'markup' ? 1 : 2;
      expect(result).toMatchObject({
        error: response.error,
        cost: count * 0.25,
        tokenUsage: { total: count * 5, numRequests: count },
      });
      expect(onTargetResponse).toHaveBeenCalledTimes(count);
      expect(onTargetResponse.mock.calls.every((call) => call[2] === undefined)).toBe(true);
      expect(generation).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(count);
    },
  );
});
