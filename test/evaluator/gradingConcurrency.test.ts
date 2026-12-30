import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { clearCache, getCache } from '../../src/cache';
import { evaluate } from '../../src/evaluator';
import * as hooks from '../../src/evaluatorHelpers';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

import type { ApiProvider, Assertion, TestSuite } from '../../src/types/index';

beforeAll(() => runDbMigrations());
afterEach(async () => {
  vi.restoreAllMocks();
  await clearCache();
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const serial = { maxConcurrency: 1 };
const topics = ['alpha', 'beta'];
const success = (reason = 'ok') => ({ output: JSON.stringify({ pass: true, score: 1, reason }) });

function suite(assert: Assertion[], options: Partial<TestSuite> = {}): TestSuite {
  return {
    providers: [
      createMockProvider({ id: 'target', callApi: async (prompt) => ({ output: prompt }) }),
    ],
    prompts: [toPrompt('{{topic}}')],
    tests: topics.map((topic) => ({ vars: { topic }, assert })),
    ...options,
  };
}

function rubric(provider: ApiProvider): Assertion {
  return { type: 'llm-rubric', value: 'valid', provider };
}

it('finishes collected rows once when a progress listener fails', async () => {
  const judge = createMockProvider({ id: 'judge', callApi: async () => success() });
  const progress: number[] = [];
  const failure = new Error('listener stopped');
  await expect(
    evaluateSuite(suite([rubric(judge)]), {
      ...serial,
      progressCallback: (complete) => {
        if (complete) {
          progress.push(complete);
          if (complete === 1) {
            throw failure;
          }
        }
      },
    }),
  ).rejects.toBe(failure);
  expect(progress).toEqual([1, 2]);
  expect(judge.callApi).toHaveBeenCalledTimes(2);
});

it('drains asynchronous judges by id across rows and nested assertions', async () => {
  const order: string[] = [];
  const info = vi.spyOn(logger, 'info');
  const assertion = (id: string) =>
    rubric(
      createMockProvider({
        id,
        callApi: async (_prompt, ctx) => {
          const reason = id + ':' + ctx?.vars.output;
          order.push(reason);
          await tick();
          return success(reason);
        },
      }),
    );
  const judges = (): Assertion[] => [
    {
      ...assertion('one'),
      // With parallel assertion dispatch the second judge can run before this input is ready.
      transform: async (answer) => {
        await tick();
        return answer;
      },
    },
    assertion('two'),
  ];
  const saved = vi.spyOn(Eval.prototype, 'addResult');
  const result = await evaluateSuite(
    suite([], {
      tests: [
        { vars: { topic: 'alpha' }, assert: judges() },
        { vars: { topic: 'beta' }, assert: [{ type: 'assert-set', assert: judges() }] },
        { vars: { topic: 'gamma' }, assert: [judges()[0]] },
      ],
    }),
    serial,
  );
  expect(result.getStats().successes).toBe(3);
  expect(order).toEqual(['one:alpha', 'one:beta', 'one:gamma', 'two:alpha', 'two:beta']);
  expect(saved.mock.calls.map(([row]) => row.testIdx)).toEqual([0, 1, 2]);
  const betaGrades = [{ reason: 'one:beta' }, { reason: 'two:beta' }];
  expect(await result.getResults()).toMatchObject([
    {
      testCase: { vars: { topic: 'alpha' } },
      gradingResult: { componentResults: [{ reason: 'one:alpha' }, { reason: 'two:alpha' }] },
    },
    {
      testCase: { vars: { topic: 'beta' } },
      gradingResult: { componentResults: [{ componentResults: betaGrades }, ...betaGrades] },
    },
    {
      testCase: { vars: { topic: 'gamma' } },
      gradingResult: { componentResults: [{ reason: 'one:gamma' }] },
    },
  ]);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('Grouping model-graded'));
});

it('drains all steps and scoring calls on one G-Eval judge before loading the next', async () => {
  const order: string[] = [];
  const assertions: Assertion[] = ['one', 'two'].map((id) => ({
    type: 'g-eval',
    value: 'clarity',
    provider: createMockProvider({
      id,
      callApi: async (_prompt, ctx) => {
        const label = ctx?.prompt.label;
        order.push(id + ':' + label);
        return {
          output:
            label === 'g-eval-steps' ? '{"steps":["check clarity"]}' : '{"score":10,"reason":"ok"}',
        };
      },
    }),
  }));
  const result = await evaluateSuite(suite(assertions), serial);
  expect(result.getStats().successes).toBe(2);
  expect(order).toEqual([
    'one:g-eval-steps',
    'one:g-eval-steps',
    'one:g-eval',
    'one:g-eval',
    'two:g-eval-steps',
    'two:g-eval-steps',
    'two:g-eval',
    'two:g-eval',
  ]);
});

it('finishes grading each conversation turn before invoking the next', async () => {
  const order: string[] = [];
  const info = vi.spyOn(logger, 'info');
  const target = createMockProvider({
    id: 'target',
    callApi: async (prompt) => {
      order.push(prompt);
      return { output: 'previous answer' };
    },
  });
  const judge = createMockProvider({
    id: 'judge',
    callApi: async () => {
      order.push('judge');
      return success();
    },
  });
  const result = await evaluateSuite(
    suite([rubric(judge)], {
      providers: [target],
      prompts: [toPrompt('{% for turn in _conversation %}{{turn.output}} {% endfor %}{{topic}}')],
    }),
    serial,
  );
  expect(result.getStats().successes).toBe(2);
  expect(order).toEqual(['alpha', 'judge', 'previous answer beta', 'judge']);
  expect(info).toHaveBeenCalledWith(expect.stringMatching(/grouping disabled.*conversation/));
});

it('skips the model grouping announcement for local assertions', async () => {
  const info = vi.spyOn(logger, 'info');
  await evaluateSuite(suite([{ type: 'contains', value: 'a' }]), serial);
  expect(info).not.toHaveBeenCalledWith(expect.stringContaining('Grouping model-graded'));
});

it('runs sibling assertions concurrently when grouping is disabled', async () => {
  const events: string[] = [];
  const grader = createMockProvider({
    id: 'judge',
    callApi: async () => {
      events.push('start');
      await tick();
      events.push('end');
      return success();
    },
  });
  await evaluateSuite(suite([], { tests: [{ assert: [rubric(grader), rubric(grader)] }] }), {
    maxConcurrency: 5,
  });
  expect(events).toEqual(['start', 'start', 'end', 'end']);
});

it('flushes the completed target row and its usage before stopping on HTTP 403', async () => {
  const target = createMockProvider({
    id: 'target',
    response: {
      output: 'answer',
      metadata: { http: { status: 403, statusText: 'Forbidden' } },
      tokenUsage: { prompt: 7, total: 7, numRequests: 1 },
    },
  });
  const judge = createMockProvider({ id: 'judge', response: success() });
  const result = await evaluateSuite(suite([rubric(judge)], { providers: [target] }), serial);
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(judge.callApi).toHaveBeenCalledOnce();
  expect(await result.getResults()).toMatchObject([
    { testCase: { vars: { topic: 'alpha' } }, success: true },
  ]);
  expect(result.prompts[0].metrics).toMatchObject({
    testPassCount: 1,
    tokenUsage: { prompt: 7, numRequests: 1 },
  });
});

it('waits for in-flight results before saving a stopped evaluation', async () => {
  const target = createMockProvider({
    id: 'target',
    callApi: async (prompt) => {
      if (prompt === 'alpha') {
        return { error: 'Forbidden', metadata: { http: { status: 403, statusText: 'Forbidden' } } };
      }
      await tick();
      return { output: prompt, tokenUsage: { total: 7 } };
    },
  });
  const record = await evaluate(
    suite([], {
      providers: [target],
      tests: [...topics, 'gamma'].map((topic) => ({ vars: { topic } })),
    }),
    new Eval({}),
    { maxConcurrency: 2 },
  );
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(record.prompts[0].metrics).toMatchObject({
    testErrorCount: 1,
    testPassCount: 1,
    tokenUsage: { total: 7 },
  });
});

it('replays each deferred grade from its own repeat cache', async () => {
  let misses = 0;
  const judge = createMockProvider({
    id: 'judge',
    callApi: async () => {
      const cache = getCache();
      let output = await cache.get<string>('repeat-grade');
      if (!output) {
        output = success('answer ' + ++misses).output;
        await cache.set('repeat-grade', output);
      }
      return { output };
    },
  });
  const input = suite([], { tests: [{ assert: [rubric(judge)] }] });
  for (const phase of ['compute', 'replay']) {
    const result = await evaluateSuite(input, { ...serial, repeat: 2, cache: true });
    const reasons = (await result.getResults()).map(
      (row) => row.gradingResult?.componentResults?.[0].reason,
    );
    expect(reasons, phase).toEqual(['answer 1', 'answer 2']);
  }
  expect(misses).toBe(2);
});

it('keeps an ordinary grader failure on its original row and still grades its sibling', async () => {
  const grader = createMockProvider({
    id: 'judge',
    callApi: async (_prompt, ctx) => {
      if (ctx?.vars.output === 'alpha') {
        throw new Error('grader exploded');
      }
      return success();
    },
  });
  const record = await evaluateSuite(suite([rubric(grader)]), serial);
  const { stats, results } = await record.toEvaluateSummary();
  expect(stats).toMatchObject({ errors: 1, successes: 1 });
  expect(results).toMatchObject([
    {
      vars: { topic: 'alpha' },
      failureReason: ResultFailureReason.ERROR,
      error: expect.stringContaining('grader exploded'),
    },
    { vars: { topic: 'beta' }, success: true },
  ]);
});

it.each([
  ['AbortError', true, true],
  ['AbortException', true, true],
  ['AbortError', false, false],
  ['SyntaxError', true, false],
] as const)(
  'classifies %s from a judge when the caller cancelled=%s',
  async (name, cancel, aborted) => {
    const error = vi.spyOn(logger, 'error');
    const controller = new AbortController();
    const judge = createMockProvider({
      id: 'judge',
      callApi: async () => {
        if (cancel) {
          controller.abort();
        }
        throw Object.assign(new Error('judge failed'), { name });
      },
    });
    const record = await evaluateSuite(suite([], { tests: [{ assert: [rubric(judge)] }] }), {
      ...serial,
      abortSignal: controller.signal,
    });
    const [row] = await record.getResults();
    expect(row.failureReason).toBe(ResultFailureReason.ERROR);
    expect(row.error).toContain('judge failed');
    expect(row.error?.startsWith('Aborted:')).toBe(aborted);
    const logged = error.mock.calls.some(([text]) =>
      String(text).includes('Assertion grading failed'),
    );
    expect(logged).toBe(!aborted);
  },
);

it.each(['grouped', 'serial', 'concurrent'])(
  'preserves interruption in the last %s embedding grade and suppresses completion signals',
  async (mode) => {
    const controller = new AbortController();
    const error = vi.spyOn(logger, 'error');
    const provider = createMockProvider({
      id: 'embedding',
      supportsEmbeddingCancellation: true,
      callEmbeddingApi: async (
        _input: string,
        _ctx?: unknown,
        opts?: { abortSignal?: AbortSignal },
      ) => {
        controller.abort(new Error('custom embedding shutdown'));
        opts?.abortSignal?.throwIfAborted();
        throw new Error('missing signal');
      },
    });
    const input = suite([], {
      tests: [
        {
          vars: { topic: 'alpha' },
          options: { runSerially: mode === 'serial' },
          assert: [{ type: 'similar', value: 'expected', provider }],
        },
      ],
      extensions: ['file://hook.js'],
    });
    const hook = vi
      .spyOn(hooks, 'runExtensionHook')
      .mockImplementation(async (_extensions, _name, ctx) => ctx);
    const events = vi.spyOn(telemetry, 'record');
    const record = await Eval.create({}, input.prompts);
    const save = vi.spyOn(record, 'save');
    await evaluate(input, record, {
      maxConcurrency: mode === 'grouped' ? 1 : 2,
      abortSignal: controller.signal,
    });
    expect(await record.getResults()).toMatchObject([
      { error: 'Aborted: custom embedding shutdown', response: { output: 'alpha' } },
    ]);
    const calls = hook.mock.calls.map((call) => call[1]);
    expect(calls).toContain('beforeAll');
    expect(calls).not.toContain('afterAll');
    expect(events.mock.calls.map((call) => call[0])).not.toContain('eval_ran');
    expect(save).not.toHaveBeenCalled();
    expect(error.mock.calls.flat().join()).not.toContain('Assertion grading failed');
  },
);
