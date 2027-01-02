import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as grading from '../../src/assertions/redteam';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import * as evaluatorHelpers from '../../src/evaluatorHelpers';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { EvalEvaluationStore } from '../../src/node/evaluationStore';
import telemetry from '../../src/telemetry';
import { type ApiProvider, ResultFailureReason, type TestSuite } from '../../src/types/index';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';
import { evaluateSuite, toPrompt } from './helpers';

describe('evaluator metrics and scoring', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });
  afterEach(() => {
    cliState.resume = false;
    vi.restoreAllMocks();
  });
  it.each([
    ['promptfoo:redteam:pii', 'promptfoo:redteam:pii'],
    ['promptfoo:redteam:policy', 'promptfoo:redteam:policy'],
    ['promptfoo:redteam:fixture-private-label', 'custom'],
  ])('preserves only registered assertion category %s', async (type, category) => {
    vi.spyOn(grading, 'handleRedteam').mockResolvedValue({
      pass: true,
      score: 1,
      reason: 'Fixture category only',
    });
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    const suite: TestSuite = {
      providers: [createMockProvider()],
      prompts: [toPrompt('Hello fixture')],
      tests: [{ assert: [{ type: type as 'promptfoo:redteam:pii' }] }],
    };
    await evaluateSuite(suite);
    const event = record.mock.calls.find(([name]) => name === 'eval_ran')?.[1];
    expect(event).toMatchObject({ assertionTypes: [category] });
    expect(JSON.stringify(event)).not.toContain('fixture-private');
  });

  it('retains the built-in category for assertion sets', async () => {
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    const suite: TestSuite = {
      providers: [createMockProvider()],
      prompts: [toPrompt('Hello fixture')],
      tests: [
        {
          assert: [
            {
              type: 'assert-set',
              assert: [{ type: 'contains', value: 'Test' }],
            },
          ],
        },
      ],
    };
    await evaluateSuite(suite);
    const event = record.mock.calls.find(([name]) => name === 'eval_ran')?.[1];
    expect(event).toMatchObject({ assertionTypes: ['assert-set'], numPasses: 1 });
  });

  it('emits bounded provider and assertion categories without changing evaluation counters', async () => {
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    const providers = [
      'manual-input',
      'agent-provider',
      'fixture-private-team:private-endpoint',
      'minimax:private-model',
      'moonshot:private-model',
      'typesafe:private-model',
      'novita:private-model',
      'elevenlabs:private-voice',
      'fish-audio:tts:private-voice',
      'file:///fixture/local-provider.js',
      'a2a',
      'orcarouter:private-model',
      'dashscope:private-model',
      'azureopenai:private-deployment',
      'echo',
      'fixture-custom-provider',
    ].map(
      (id): ApiProvider => ({
        id: () => id,
        callApi: vi.fn().mockResolvedValue({
          output: 'Hello fixture',
          tokenUsage: { numRequests: 1, total: 3, prompt: 1, completion: 2 },
        }),
      }),
    );
    const suite: TestSuite = {
      providers,
      prompts: [toPrompt('Hello fixture')],
      tests: [
        {
          assert: [
            { type: 'contains', value: 'Hello' },
            { type: 'not-contains', value: 'Goodbye' },
          ],
        },
      ],
    };
    await evaluateSuite(suite);
    const event = record.mock.calls.find(([name]) => name === 'eval_ran')?.[1];
    expect(event).toMatchObject({
      providerPrefixes: [
        'a2a',
        'agent-provider',
        'azureopenai',
        'custom',
        'dashscope',
        'echo',
        'elevenlabs',
        'file',
        'fish-audio',
        'manual-input',
        'minimax',
        'moonshot',
        'novita',
        'orcarouter',
        'typesafe',
      ],
      assertionTypes: ['contains', 'not-contains'],
      numPasses: providers.length,
      numErrors: 0,
      totalRequests: providers.length,
      totalTokens: 3 * providers.length,
    });
    expect(JSON.stringify(event)).not.toContain('private');
    expect(JSON.stringify(event)).not.toContain('local-provider');
  });

  it('categorizes unrecognized assertion types without emitting their names', async () => {
    const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    const suite: TestSuite = {
      providers: [createMockProvider()],
      prompts: [toPrompt('Hello fixture')],
      tests: [{ assert: [{ type: 'fixture-private-assertion' as 'contains', value: 'Hello' }] }],
    };
    await evaluateSuite(suite);
    const event = record.mock.calls.find(([name]) => name === 'eval_ran')?.[1];
    expect(event).toMatchObject({ assertionTypes: ['custom'] });
    expect(JSON.stringify(event)).not.toContain('fixture-private');
  });

  it('rejects an unsupported formula before calling the provider, even in an unused branch', async () => {
    const provider = { id: () => 'echo', callApi: vi.fn(async () => ({ output: 'ok' })) };
    const suite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('test')],
      tests: [{}],
      derivedMetrics: [{ name: 'score', value: '1 ? 42 : sqrt(9)' }],
    };
    await expect(evaluateSuite(suite)).rejects.toThrow(
      'Invalid formula for derived metric "score"',
    );
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('aggregates weighted scores and counts each assertion under its rendered metric name', async () => {
    const record = await evaluateSuite({
      providers: [createMockProvider()],
      prompts: [toPrompt('prompt')],
      tests: [
        {
          vars: { category: 'Accuracy' },
          assert: [
            { type: 'contains', value: 'Test', metric: '{{category}}', weight: 3 },
            { type: 'equals', value: 'missing', metric: '{{category}}' },
            { type: 'contains', value: 'output', metric: 'Completeness' },
          ],
        },
        { assert: [{ type: 'equals', value: 'Test output', metric: 'Accuracy' }] },
        {
          vars: { group: 'Checks', name: 'Accuracy', version: 'v2' },
          assert: [
            {
              type: 'assert-set',
              metric: '{{group}}',
              threshold: 0.6,
              weight: 2,
              assert: [
                { type: 'equals', value: 'Test output', metric: '{{name}}_{{version}}', weight: 3 },
                { type: 'equals', value: 'no', metric: 'Accuracy_v2' },
                { type: 'equals', value: 'no', metric: '{{name}}' },
              ],
            },
          ],
        },
      ],
    });
    const [weighted] = await record.fetchResultsByTestIdx(0);
    expect(weighted.namedScores).toEqual({ Accuracy: 0.75, Completeness: 1 });
    expect(weighted.gradingResult?.namedScoreWeights).toEqual({ Accuracy: 4, Completeness: 1 });
    const [set] = await record.fetchResultsByTestIdx(2);
    expect(set).toMatchObject({
      success: true,
      score: 0.6,
      gradingResult: { reason: 'All assertions passed' },
    });
    expect(set.namedScores).toEqual({ Checks: 0.6, Accuracy_v2: 0.75, Accuracy: 0 });
    expect(set.gradingResult?.namedScoreWeights).toEqual({
      Checks: 2,
      Accuracy_v2: 8,
      Accuracy: 2,
    });
    const metrics = (await Eval.findById(record.id))!.prompts[0].metrics!;
    expect(metrics).toMatchObject({
      assertPassCount: 5,
      assertFailCount: 3,
      testPassCount: 2,
      testFailCount: 1,
    });
    expect(metrics.namedScores).toEqual({
      Accuracy: 4,
      Completeness: 1,
      Checks: 1.2,
      Accuracy_v2: 6,
    });
    expect(metrics.namedScoresCount).toEqual({
      Accuracy: 4,
      Completeness: 1,
      Checks: 1,
      Accuracy_v2: 2,
    });
    expect(metrics.namedScoreWeights).toEqual({
      Accuracy: 7,
      Completeness: 1,
      Checks: 2,
      Accuracy_v2: 8,
    });
  });

  it('resumes columns sharing a label with their own counts and backfills legacy named score weights', async () => {
    const provider = createMockProvider({ callApi: async (prompt) => ({ output: prompt }) });
    const suite = {
      providers: [provider],
      prompts: [
        { raw: 'A', label: 'same' },
        { raw: 'B', label: 'same' },
      ],
    };
    const first = { type: 'equals' as const, value: 'A', metric: 'accuracy' };
    const firstRow = { assert: [first, { ...first, metric: 'other', weight: 3 }] };
    const previous = await evaluateSuite({ ...suite, tests: [firstRow] });
    delete previous.prompts[0].metrics!.namedScoreWeights;
    delete previous.prompts[1].metrics!.namedScoreWeights!.accuracy;
    await previous.save();
    const record = (await Eval.findById(previous.id))!;
    expect(record.prompts[0].metrics).not.toHaveProperty('namedScoreWeights');

    cliState.resume = true;
    await evaluate(
      {
        ...suite,
        tests: [
          firstRow,
          {
            threshold: 0.5,
            assert: [
              { ...first, weight: 3 },
              { ...first, value: 'missing', weight: 1 },
            ],
          },
        ],
      },
      record,
      {},
    );

    const reloaded = (await Eval.findById(record.id))!;
    expect(provider.callApi).toHaveBeenCalledTimes(4);
    expect(reloaded.prompts.map(({ raw }) => raw)).toEqual(['A', 'B']);
    expect(reloaded.prompts.map(({ metrics }) => metrics)).toMatchObject([
      {
        testPassCount: 2,
        testFailCount: 0,
        namedScores: { accuracy: 4 },
        namedScoresCount: { accuracy: 3 },
        namedScoreWeights: { accuracy: 5, other: 1 },
      },
      {
        testPassCount: 0,
        testFailCount: 2,
        namedScores: { accuracy: 0 },
        namedScoresCount: { accuracy: 3 },
        namedScoreWeights: { accuracy: 5, other: 3 },
      },
    ]);
  });

  it('provides derived expressions and functions with the count of evaluated rows in their column', async () => {
    const providers = ['one', 'two'].map((id) =>
      createMockProvider({ id, callApi: async (prompt) => ({ output: prompt }) }),
    );
    const assertion = { type: 'javascript', value: 'Number(output)', metric: 'Score' } as const;
    const record = await evaluateSuite({
      providers,
      prompts: [toPrompt('{{score}}'), toPrompt('8')],
      tests: [
        { vars: { score: 2 }, assert: [assertion] },
        { vars: { score: 4 }, providers: ['one'], assert: [assertion] },
      ],
      derivedMetrics: [
        { name: 'Mean', value: 'Score / __count' },
        { name: 'Rows', value: (scores) => scores.__count },
      ],
    });
    expect(
      record.prompts.map(({ provider, label, metrics }) => [provider, label, metrics?.namedScores]),
    ).toEqual([
      ['one', '{{score}}', { Score: 6, Mean: 3, Rows: 2 }],
      ['one', '8', { Score: 16, Mean: 8, Rows: 2 }],
      ['two', '{{score}}', { Score: 2, Mean: 2, Rows: 1 }],
      ['two', '8', { Score: 8, Mean: 8, Rows: 1 }],
    ]);
  });

  const concurrent: TestSuite = {
    providers: [createMockProvider()],
    prompts: [toPrompt('prompt')],
    tests: [0, 1].map((index) => ({
      vars: { index },
      assert: [{ type: 'javascript' as const, value: '1', metric: 'Score' }],
    })),
    derivedMetrics: [
      { name: 'Average', value: 'Score / __count' },
      // Keep the peak so an inflated intermediate average cannot self-correct.
      { name: 'PeakAverage', value: (scores) => Math.max(scores.PeakAverage || 0, scores.Average) },
    ],
  };
  const averages = { Score: 2, Average: 1, PeakAverage: 1 };

  it('keeps derived scores and __count consistent across concurrent rows', async () => {
    const record = await evaluateSuite(concurrent, { maxConcurrency: 2 });
    expect(record.prompts[0].metrics?.namedScores).toEqual(averages);
  });

  it.each(['afterEach', 'persistence'])(
    'should count rows in metric update order when %s finishes out of order',
    async (delayAt) => {
      const firstRowPaused = createDeferred<void>();
      const resumeFirstRow = createDeferred<void>();
      const completedRows: number[] = [];
      const pauseFirstRow = async (testIdx: number) => {
        if (testIdx === 0) {
          firstRowPaused.resolve();
          await resumeFirstRow.promise;
        }
      };
      const provider = createMockProvider({
        callApi: async (_prompt, context) => {
          if (context?.vars.index === 1) {
            await firstRowPaused.promise;
          }
          return { output: 'ok' };
        },
      });
      const testSuite = {
        ...concurrent,
        providers: [provider],
        extensions: delayAt === 'afterEach' ? ['file://delayed-hook.js'] : undefined,
      };
      const evalRecord = await Eval.create({}, testSuite.prompts);
      if (delayAt === 'afterEach') {
        vi.spyOn(evaluatorHelpers, 'runExtensionHook').mockImplementation(
          async (_extensions, hookName, context) => {
            if (hookName === 'afterEach' && 'result' in context) {
              await pauseFirstRow(context.result.testIdx);
            }
            return context;
          },
        );
      } else {
        const addResult = evalRecord.addResult.bind(evalRecord);
        vi.spyOn(evalRecord, 'addResult').mockImplementation(async (result) => {
          await pauseFirstRow(result.testIdx);
          return addResult(result);
        });
      }

      await evaluate(testSuite, evalRecord, {
        maxConcurrency: 2,
        progressCallback: (_complete, _total, index) => {
          completedRows.push(index);
          if (index === 1) {
            resumeFirstRow.resolve();
          }
        },
      });

      expect(completedRows).toEqual([1, 0]);
      expect(evalRecord.prompts[0].metrics?.namedScores).toEqual(averages);
    },
  );

  const winner = { assertPassCount: 2, assertFailCount: 0, testPassCount: 1, testFailCount: 0 };
  const loser = { assertPassCount: 1, assertFailCount: 1, testPassCount: 0, testFailCount: 1 };
  async function savedMetrics(record: Eval) {
    return (await Eval.findById(record.id))?.prompts.map(({ metrics }) => metrics);
  }

  it('breaks max-score ties in column order and counts the loser as an assertion failure', async () => {
    const record = await evaluateSuite(
      {
        providers: [createMockProvider()],
        prompts: [toPrompt('A'), toPrompt('B')],
        tests: [{ assert: [{ type: 'contains', value: 'output' }, { type: 'max-score' }] }],
      },
      { maxConcurrency: 1 },
    );

    const { results, stats } = await record.toEvaluateSummary();
    expect(results.sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject([
      { promptIdx: 0, success: true },
      { promptIdx: 1, success: false, failureReason: ResultFailureReason.ASSERT },
    ]);
    expect(await savedMetrics(record)).toMatchObject([winner, loser]);
    expect(stats).toMatchObject({ successes: 1, failures: 1, errors: 0 });
  });

  it.each(['select-best', 'max-score'] as const)(
    'keeps %s candidates in column order after an interrupted comparison',
    async (type) => {
      const ids = ['A', 'B', 'C'];
      const providers = ids.map((id) => createMockProvider({ id, response: { output: id } }));
      const judge = createMockProvider({ response: { output: '0' } });
      const compare =
        type === 'select-best' ? { type, provider: judge, value: 'Pick the first tie' } : { type };
      const suite: TestSuite = {
        providers,
        prompts: [toPrompt('question')],
        tests: [{ assert: [{ type: 'regex', value: '[ABC]' }, compare] }],
      };
      const record = await Eval.create({}, suite.prompts);
      const run = () => evaluate(suite, record, { maxConcurrency: 1 });

      // Persist A's win and B's loss, then interrupt C's verdict.
      const { saveResult } = EvalEvaluationStore.prototype;
      const writes = vi
        .spyOn(EvalEvaluationStore.prototype, 'saveResult')
        .mockImplementationOnce(saveResult)
        .mockImplementationOnce(saveResult)
        .mockRejectedValueOnce(new Error('write interrupted'));
      await expect(run()).rejects.toThrow('write interrupted');
      expect(writes.mock.calls.map(([row]) => row.provider.id)).toEqual(ids);

      cliState.resume = true;
      await run();
      const rows = await record.fetchResultsByTestIdx(0);
      expect(providers.map((provider) => provider.callApi.mock.calls.length)).toEqual([1, 1, 1]);
      expect(rows).toHaveLength(3);
      expect(rows.filter((row) => row.success).map((row) => row.provider.id)).toEqual(['A']);
      if (type === 'select-best') {
        expect(judge.callApi).toHaveBeenCalledTimes(2);
        for (const [, context] of judge.callApi.mock.calls) {
          expect(context?.vars.outputs).toEqual(ids);
          expect(context?.originalProvider).toBe(providers[0]);
        }
      }
    },
  );

  it('applies a fresh comparison to cached rubric grades and updates both verdicts and usage', async () => {
    const target = createMockProvider({
      id: 'target',
      callApi: async (prompt) => ({ output: prompt }),
    });
    const cachedRubric = createMockProvider({
      id: 'rubric',
      response: {
        output: '{"pass":true,"score":1}',
        cached: true,
        tokenUsage: { total: 97, numRequests: 1 },
      },
    });
    const judge = createMockProvider({
      id: 'judge',
      response: { output: '1', tokenUsage: { total: 13, numRequests: 1 } },
    });
    const record = await evaluateSuite(
      {
        providers: [target],
        prompts: [toPrompt('red'), toPrompt('blue')],
        tests: [
          {
            assert: [
              { type: 'llm-rubric', value: 'A color', provider: cachedRubric },
              { type: 'select-best', value: 'Choose the coolest color', provider: judge },
            ],
          },
        ],
      },
      { maxConcurrency: 1 },
    );

    expect(judge.callApi).toHaveBeenCalledTimes(1);
    const [, context] = judge.callApi.mock.calls[0];
    expect(context?.originalProvider).toBe(target);
    expect(context?.vars?.outputs).toEqual(['red', 'blue']);
    const { results, stats } = await record.toEvaluateSummary();
    expect(results.sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject([
      { response: { output: 'red' }, success: false, failureReason: ResultFailureReason.ASSERT },
      { response: { output: 'blue' }, success: true },
    ]);
    expect(await savedMetrics(record)).toMatchObject([loser, winner]);
    expect(stats).toMatchObject({ successes: 1, failures: 1, errors: 0 });
    for (const result of results) {
      expect(result.gradingResult?.metadata?.cachedResponse).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({
        assertions: { total: 110, cached: 97, numRequests: 2 },
        incurredTokenUsage: { assertions: { total: 13, numRequests: 1 } },
      });
    }
  });

  it('uses the named scoring function from the test file with the actual metric scores', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'custom-'));
    try {
      const scorer = path.join(directory, 'score.cjs');
      await writeFile(
        scorer,
        'exports.weighted = ({accuracy, relevance}) => ({ pass: accuracy === 1, score: (4 * accuracy + relevance) / 5, reason: "weighted" });',
      );
      const record = await evaluateSuite({
        providers: [createMockProvider()],
        prompts: [toPrompt('prompt')],
        tests: [
          {
            assertScoringFunction: `file://${scorer}:weighted`,
            assert: [
              { type: 'equals', value: 'Test output', metric: 'accuracy' },
              { type: 'contains', value: 'absent', metric: 'relevance' },
            ],
          },
        ],
      });
      const { stats, results } = await record.toEvaluateSummary();
      expect(stats).toMatchObject({ successes: 1, failures: 0 });
      expect(results).toMatchObject([{ success: true, score: 0.8 }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
