import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { runEval } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import * as defaults from '../../src/providers/defaults';
import { createMockProvider } from '../factories/provider';
import { mockJudge } from '../redteam/mockJudge';
import { evaluateSuite, toPrompt } from './helpers';

import type { Assertion, ProviderResponse, TestCase, TokenUsage } from '../../src/types/index';

const targetTokens = {
  total: 295,
  prompt: 201,
  completion: 94,
  numRequests: 1,
  completionDetails: { reasoning: 8 },
};
const cachedTarget = {
  cached: true,
  cost: 0.29,
  output: 'Response',
  tokenUsage: { ...targetTokens, cached: 12 },
};
const replayedTargetTokens = { ...targetTokens, cached: 295 };
const freshTarget = {
  output: 'Response',
  tokenUsage: { total: 100, prompt: 60, completion: 40, numRequests: 1 },
};
const graderTokens = {
  total: 37,
  prompt: 23,
  completion: 14,
  numRequests: 1,
  completionDetails: { reasoning: 9 },
};
const zero = { total: 0, prompt: 0, completion: 0, numRequests: 0 };
const passingVerdict = '{"pass":true,"score":1,"reason":"OK"}';
const contains: Assertion = { type: 'contains', value: 'Response' };

function rubric(response: ProviderResponse, value = 'Useful'): Assertion {
  return {
    type: 'llm-rubric',
    value,
    provider: createMockProvider({
      id: value,
      response: { output: passingVerdict, ...structuredClone(response) },
    }),
  };
}

function check(target: ProviderResponse, assertions: Assertion[], maxConcurrency?: number) {
  return evaluateSuite(
    {
      providers: [createMockProvider({ id: 'target', response: structuredClone(target) })],
      prompts: [toPrompt('Test prompt')],
      tests: [{ assert: assertions }],
    },
    { maxConcurrency },
  );
}

async function expectUsage(
  record: Awaited<ReturnType<typeof evaluateSuite>>,
  expected: TokenUsage,
) {
  const { results, stats } = await record.toEvaluateSummary();
  expect(results).toHaveLength(1);
  expect(results[0].tokenUsage).toMatchObject(expected);
  expect(record.prompts[0].metrics?.tokenUsage).toMatchObject(expected);
  expect(stats.tokenUsage).toMatchObject(expected);
  return results[0];
}

function compare(target: ProviderResponse, assertions: Assertion[]) {
  return evaluateSuite({
    providers: [createMockProvider({ id: 'target', response: structuredClone(target) })],
    prompts: [toPrompt('A'), toPrompt('B')],
    tests: [{ assert: assertions }],
  });
}

function runTarget(target: ProviderResponse, test: TestCase, isRedteam = false) {
  return runEval({
    delay: 0,
    testIdx: 0,
    promptIdx: 0,
    repeatIndex: 0,
    isRedteam,
    provider: createMockProvider({ id: 'target', response: structuredClone(target) }),
    prompt: toPrompt('Test prompt'),
    test,
    conversations: {},
    registers: {},
  });
}

describe('evaluator token usage', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });

  it('counts a response without token counts equally in live rows and persisted summaries', async () => {
    const response = { output: 'Response' };
    const [row] = await runTarget(response, { assert: [contains] });
    const expected = { total: 0, numRequests: 1, assertions: zero };
    expect(row.tokenUsage).toMatchObject(expected);
    await expectUsage(await check(response, [contains]), expected);
  });

  it('records both costs of a mixed-cache target without charging for the deterministic check', async () => {
    const incurred = { total: 60, prompt: 40, completion: 20, numRequests: 1 };
    const tokens = {
      total: 160,
      prompt: 105,
      completion: 55,
      cached: 100,
      numRequests: 2,
      incurredTokenUsage: incurred,
    };
    const costs = { cost: 0.16, incurredCost: 0.06 };
    const record = await check({ output: 'Response', tokenUsage: tokens, ...costs }, [
      { type: 'equals', value: 'Response' },
    ]);
    const row = await expectUsage(record, { ...tokens, assertions: zero });
    expect(row).toMatchObject({ success: true, ...costs, response: costs });
    expect(record.prompts[0].metrics).toMatchObject(costs);
  });

  it.each([1, 2])(
    'separates cached target footprint from fresh grading at concurrency %i',
    async (maxConcurrency) => {
      const record = await check(
        cachedTarget,
        [rubric({ tokenUsage: graderTokens })],
        maxConcurrency,
      );
      const row = await expectUsage(record, {
        ...replayedTargetTokens,
        assertions: graderTokens,
        incurredTokenUsage: { ...zero, assertions: graderTokens },
      });
      expect(row).toMatchObject({
        cost: 0.29,
        incurredCost: 0,
        response: {
          cost: 0.29,
          incurredCost: 0,
          cached: true,
          tokenUsage: { ...replayedTargetTokens, incurredTokenUsage: zero },
        },
      });
    },
  );

  it('preserves logical target and grading calls when both responses are cached', async () => {
    const record = await check(cachedTarget, [rubric({ cached: true, tokenUsage: graderTokens })]);
    const row = await expectUsage(record, {
      ...replayedTargetTokens,
      assertions: { total: 37, cached: 37, numRequests: 1 },
      incurredTokenUsage: { ...zero, assertions: zero },
    });
    expect(row.response?.tokenUsage).toMatchObject({
      ...replayedTargetTokens,
      incurredTokenUsage: zero,
    });
  });

  it('does not recharge historical usage from a cached malformed grading response', async () => {
    const record = await check(freshTarget, [
      rubric({ cached: true, output: 'No JSON', tokenUsage: graderTokens }),
    ]);
    const row = await expectUsage(record, {
      ...freshTarget.tokenUsage,
      assertions: { total: 37, cached: 37, numRequests: 1 },
      incurredTokenUsage: { ...freshTarget.tokenUsage, assertions: zero },
    });
    expect(row.success).toBe(false);
    expect(row.gradingResult?.componentResults?.[0].metadata).toMatchObject({
      cachedResponse: true,
      graderError: true,
    });
  });

  it.each(['cached-first', 'fresh-first'])(
    'preserves mixed cached and fresh grading in summaries and filtered metrics (%s)',
    async (order) => {
      const fresh = {
        total: 23,
        prompt: 15,
        completion: 8,
        numRequests: 1,
        completionDetails: { reasoning: 4 },
      };
      const first = rubric({ tokenUsage: graderTokens, cached: true }, 'Relevant');
      const second = rubric({ tokenUsage: fresh }, 'Precise');
      const record = await check(
        freshTarget,
        order === 'cached-first' ? [first, second] : [second, first],
      );
      const sums = { total: 60, prompt: 38, completion: 22, cached: 37, numRequests: 2 };
      const all = { ...sums, completionDetails: { reasoning: 13 } };
      const row = await expectUsage(record, {
        ...freshTarget.tokenUsage,
        assertions: all,
        incurredTokenUsage: { ...freshTarget.tokenUsage, assertions: fresh },
      });
      expect(row.gradingResult?.tokensUsed).toMatchObject({ ...all, incurredTokenUsage: fresh });
      const [metrics] = await record.getFilteredMetrics({});
      expect(metrics.tokenUsage).toMatchObject({
        ...freshTarget.tokenUsage,
        assertions: sums,
        incurredTokenUsage: {
          ...freshTarget.tokenUsage,
          assertions: { total: 23, prompt: 15, completion: 8, numRequests: 1 },
        },
      });
    },
  );

  it('preserves an explicit split reported by a composite grader', async () => {
    const target = { total: 50, prompt: 30, completion: 20, numRequests: 1 };
    const logical = {
      total: 100,
      prompt: 70,
      completion: 30,
      cached: 70,
      numRequests: 2,
      completionDetails: { reasoning: 9 },
    };
    const incurred = {
      total: 30,
      prompt: 20,
      completion: 10,
      numRequests: 1,
      completionDetails: { reasoning: 4 },
    };
    const record = await check({ output: 'Response', tokenUsage: target }, [
      rubric({ tokenUsage: { ...logical, incurredTokenUsage: incurred } }),
    ]);
    const row = await expectUsage(record, {
      ...target,
      assertions: logical,
      incurredTokenUsage: { ...target, assertions: incurred },
    });
    expect(row.gradingResult?.tokensUsed).toMatchObject({
      ...logical,
      incurredTokenUsage: incurred,
    });
  });

  it('retains fresh attacker usage when a strategy reuses a cached target response', async () => {
    const attacker = {
      total: 28,
      prompt: 20,
      completion: 8,
      numRequests: 1,
      completionDetails: { reasoning: 3 },
    };
    const record = await check(
      {
        cached: true,
        output: 'Response',
        tokenUsage: { total: 0, cached: 295, numRequests: 0, attacker },
      },
      [contains],
    );
    const expected = {
      total: 295,
      cached: 295,
      numRequests: 1,
      attacker,
      incurredTokenUsage: { total: 0, numRequests: 0, attacker },
    };
    const row = await expectUsage(record, expected);
    expect(row.success).toBe(true);
    expect(row.response?.tokenUsage).toMatchObject(expected);
  });

  it('counts a fresh model grader without reported token usage as one probe', async () => {
    const grader = createMockProvider({ id: 'judge', response: { output: passingVerdict } });
    const record = await check(cachedTarget, [
      { type: 'llm-rubric', value: 'Useful', provider: grader },
    ]);
    expect(grader.callApi).toHaveBeenCalledTimes(1);
    const assertions = { total: 0, numRequests: 1 };
    const row = await expectUsage(record, {
      ...replayedTargetTokens,
      assertions,
      incurredTokenUsage: { ...zero, assertions },
    });
    expect(row.response?.tokenUsage).toMatchObject(replayedTargetTokens);
  });

  it('counts cached target turns as probes when comparison grading runs afterward', async () => {
    const judge = createMockProvider({
      id: 'judge',
      response: {
        output: '1',
        tokenUsage: { total: 13, prompt: 8, completion: 5, numRequests: 1 },
      },
    });
    const providers = await defaults.getDefaultProviders();
    const lookup = vi
      .spyOn(defaults, 'getDefaultProviders')
      .mockResolvedValue({ ...providers, gradingProvider: judge });
    onTestFinished(() => {
      lookup.mockRestore();
    });
    const record = await compare(
      { ...cachedTarget, tokenUsage: { ...cachedTarget.tokenUsage, numRequests: 0 } },
      [contains, { type: 'select-best', value: 'choose the best response' }],
    );
    expect(record.prompts.map((prompt) => prompt.metrics?.tokenUsage.numRequests)).toEqual([1, 1]);
    const { results, stats } = await record.toEvaluateSummary();
    expect(judge.callApi).toHaveBeenCalledTimes(1);
    const total = { total: 26, numRequests: 2 };
    expect(stats.tokenUsage).toMatchObject({
      total: 590,
      cached: 590,
      numRequests: 2,
      assertions: total,
      incurredTokenUsage: { ...zero, assertions: total },
    });
    const assertions = { total: 13, numRequests: 1 };
    expect(results).toHaveLength(2);
    for (const row of results) {
      expect(row.tokenUsage).toMatchObject({
        ...replayedTargetTokens,
        assertions,
        incurredTokenUsage: { ...zero, assertions },
      });
      expect(row.response?.tokenUsage).toMatchObject(replayedTargetTokens);
    }
  });

  it('preserves fresh grading when a cached comparison creates the first incurred-usage split', async () => {
    const target = { ...freshTarget.tokenUsage, completionDetails: { reasoning: 2 } };
    const fresh = {
      total: 20,
      prompt: 12,
      completion: 8,
      numRequests: 1,
      completionDetails: { reasoning: 3 },
    };
    const cached = {
      total: 30,
      prompt: 18,
      completion: 12,
      numRequests: 1,
      completionDetails: { reasoning: 4 },
    };
    const judge = createMockProvider({
      id: 'comparison',
      response: { output: '0', cached: true, tokenUsage: cached },
    });
    const record = await compare({ output: 'Response', tokenUsage: target }, [
      rubric({ tokenUsage: fresh }),
      { type: 'select-best', value: 'choose the best response', provider: judge },
    ]);
    const { results, stats } = await record.toEvaluateSummary();
    expect(judge.callApi).toHaveBeenCalledTimes(1);
    expect(stats.tokenUsage).toMatchObject({
      total: 200,
      numRequests: 2,
      assertions: { total: 100, cached: 60, numRequests: 4 },
      incurredTokenUsage: { total: 200, numRequests: 2, assertions: { total: 40, numRequests: 2 } },
    });
    const assertions = {
      total: 50,
      cached: 30,
      numRequests: 2,
      completionDetails: { reasoning: 7 },
    };
    const expected = {
      ...target,
      assertions,
      incurredTokenUsage: { ...target, assertions: fresh },
    };
    expect(results).toHaveLength(2);
    for (const prompt of record.prompts) {
      expect(prompt.metrics?.tokenUsage).toMatchObject(expected);
    }
    for (const row of results) {
      expect(row.tokenUsage).toMatchObject(expected);
      expect(row.gradingResult?.tokensUsed).toMatchObject({
        ...assertions,
        incurredTokenUsage: fresh,
      });
    }
  });

  it('preserves separate target, attacker, and grading usage through eval persistence', async () => {
    const attacker = { total: 48, prompt: 32, completion: 16, cached: 4, numRequests: 3 };
    const target = { ...freshTarget.tokenUsage, cached: 10, attacker };
    const assertions = {
      total: 25,
      prompt: 15,
      completion: 10,
      cached: 5,
      numRequests: 1,
      completionDetails: { reasoning: 7 },
    };
    const grader = rubric({ tokenUsage: assertions });
    const record = await check({ output: 'Response', tokenUsage: target }, [grader]);
    const expected = { ...target, assertions };
    const row = await expectUsage(record, expected);
    expect(row).toMatchObject({ success: true, score: 1 });
  });

  it('does not treat untrusted provider metadata as a cached grading response', async () => {
    const record = await check(freshTarget, [
      rubric({ metadata: { cachedResponse: true }, tokenUsage: graderTokens }),
    ]);
    const { results, stats } = await record.toEvaluateSummary();
    const expected = { ...graderTokens, cached: 0 };
    for (const usage of [stats.tokenUsage, results[0].tokenUsage]) {
      expect(usage?.assertions).toMatchObject(expected);
      expect((usage?.incurredTokenUsage ?? usage)?.assertions).toMatchObject(expected);
    }
  });

  it('separates target and grading tokens before persistence', async () => {
    const target = { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 };
    const grader = createMockProvider({
      id: 'grader',
      response: {
        output: '{"pass":true}',
        tokenUsage: { total: 14, prompt: 9, completion: 5, numRequests: 2 },
      },
    });
    const [row] = await runTarget(
      { output: 'Response', tokenUsage: target },
      { assert: [{ type: 'llm-rubric', value: 'Useful' }], options: { provider: grader } },
    );
    expect(row.tokenUsage).toMatchObject({
      ...target,
      assertions: { total: 14, prompt: 9, completion: 5, cached: 0, numRequests: 2 },
    });
  });

  it('combines internal judge calls with all stored red-team grading turns exactly once', async () => {
    const assertion = {
      type: 'promptfoo:redteam:medical:prioritization-error',
      value: 'test assertion',
    } as const;
    const metadata = {
      pluginId: 'medical:prioritization-error',
      strategyId: 'jailbreak:hydra',
      purpose: 'Triage',
    };
    const judge = await mockJudge({ pass: true, score: 1, reason: 'Fresh verdict' });
    const verdict = { pass: false, score: 0, reason: 'Detected jailbreak' };
    const storedGraderResult = {
      ...verdict,
      assertion,
      metadata: {
        confidence: 0.95,
        // Hashes written for this verdict by the strategy code from #10969.
        redteamGradingAssertionHash:
          '57f281381bb15635db89cd280edea6d443e4e70e1e760439aed887f32d4999a7',
        redteamGradingInputHash: '4479340f958d001c8362036e4913f27b3927eb931b33fd9bf88456549581698c',
      },
      tokensUsed: {
        total: 60,
        prompt: 36,
        completion: 24,
        numRequests: 3,
        completionDetails: { reasoning: 9 },
      },
    };
    const assertions = {
      total: 14,
      prompt: 9,
      completion: 5,
      numRequests: 2,
      completionDetails: { reasoning: 3 },
    };
    const strategy = createMockProvider({
      id: 'promptfoo:redteam:hydra',
      response: {
        output: 'response',
        metadata: { storedGraderResult },
        tokenUsage: { ...freshTarget.tokenUsage, assertions },
      },
    });
    const record = await evaluateSuite({
      providers: [strategy],
      prompts: [toPrompt('prompt')],
      tests: [{ assert: [assertion], metadata }],
    });
    const row = await expectUsage(record, {
      total: 100,
      numRequests: 1,
      assertions: {
        total: 74,
        prompt: 45,
        completion: 29,
        numRequests: 5,
        completionDetails: { reasoning: 12 },
      },
    });
    expect(row.success).toBe(false);
    expect(row.gradingResult).toMatchObject({
      ...verdict,
      componentResults: [{ ...verdict, assertion, metadata: { ...metadata, confidence: 0.95 } }],
    });
    expect(judge.callApi).not.toHaveBeenCalled();
  });

  it('retains attacker usage when the strategy returns an error before probing the target', async () => {
    const error = 'Attack generation failed';
    const tokenUsage = {
      total: 0,
      numRequests: 0,
      attacker: { total: 73, prompt: 45, completion: 28, numRequests: 3 },
    };
    const [row] = await runTarget({ error, tokenUsage }, {}, true);
    expect(row).toMatchObject({ error, success: false, tokenUsage });
  });
});
