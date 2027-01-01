import { afterEach, describe, expect, it } from 'vitest';
import { ResultFailureReason } from '../../../src/types';
import { calculateRepeatStability } from '../../../src/util/eval/repeatStability';
import { generateEvalSummary } from '../../../src/util/eval/summary';
import { TokenUsageTracker } from '../../../src/util/tokenUsage';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../../src/util/tokenUsageUtils';
import { createEvaluateResult } from '../../factories/eval';
import { stripAnsi } from '../utils';

import type { EvaluateResult } from '../../../src/types';
import type { EvalSummaryParams } from '../../../src/util/eval/summary';

const tracker = TokenUsageTracker.getInstance();
afterEach(() => tracker.resetAllUsage());

function summary(options: Partial<EvalSummaryParams> = {}) {
  const lines = generateEvalSummary({
    evalId: 'eval-123',
    isRedteam: false,
    writeToDatabase: false,
    shareableUrl: null,
    wantsToShare: false,
    hasExplicitDisable: false,
    cloudEnabled: false,
    tokenUsage: {},
    successes: 1,
    failures: 0,
    errors: 0,
    duration: 5,
    maxConcurrency: 4,
    tracker,
    ...options,
  });
  return stripAnsi(lines.join('\n'));
}

describe('repeat stability', () => {
  function runs(overrides: Partial<EvaluateResult>, stable = false) {
    const group = { description: 'City name', repeatGroupId: 'test-0-vars-0', ...overrides };
    return [
      createEvaluateResult({ ...group, repeatIndex: 0 }),
      createEvaluateResult({
        ...group,
        repeatIndex: 1,
        success: stable,
        failureReason: stable ? ResultFailureReason.NONE : ResultFailureReason.ASSERT,
      }),
    ];
  }

  it('identifies an unstable column even when its namesake is stable', () => {
    const repeatStability = calculateRepeatStability([
      ...runs({ promptIdx: 1 }),
      ...runs({ promptIdx: 0 }, true),
    ]);
    const output = summary({ repeatStability, successes: 3, failures: 1 });
    expect(output).toContain('City name [group 2, column 2]: 1/2 passed');
    expect(output).not.toContain('group 1,');
  });

  it('distinguishes providers and variable combinations in the same column', () => {
    const repeatStability = calculateRepeatStability([
      ...runs({ repeatGroupId: 'test-0-vars-1' }),
      ...runs({ provider: { id: 'b' } }),
      ...runs({ provider: { id: 'a' } }, true),
    ]);
    const output = summary({ repeatStability, successes: 4, failures: 2 });
    expect(output).toContain('City name [group 2, column 1]: 1/2 passed');
    expect(output).toContain('City name [group 3, column 1]: 1/2 passed');
  });

  it('checks labels beyond the five visible groups and leaves unique labels alone', () => {
    const labels = ['City', 'Region', 'County', 'River', 'Lake', 'City'];
    const repeatStability = calculateRepeatStability(
      labels.flatMap((description, promptIdx) => runs({ description, promptIdx })),
    );
    const output = summary({ repeatStability, successes: 6, failures: 6 });
    expect(output).toContain('City [group 1, column 1]: 1/2 passed');
    expect(output).toContain('Region: 1/2 passed');
    expect(output).not.toContain('group 6,');
  });
});

it('explains an aborted scan after an authentication failure', () => {
  const output = summary({
    writeToDatabase: true,
    successes: 0,
    errors: 1,
    targetErrorStatus: 401,
  });
  expect(output).toContain('✗ Eval aborted (ID: eval-123)');
  expect(output).toContain('Target is unavailable and will not recover on retry');
  expect(output).toContain('Target returned HTTP 401');
  expect(output).not.toContain('Server error (500)');
  expect(output).toContain('Check your target configuration and credentials');
});

describe('token usage', () => {
  it('labels provider and grader usage separately in regular evals', () => {
    const output = summary({
      tokenUsage: {
        total: 1000,
        prompt: 400,
        completion: 600,
        cached: 200,
        assertions: { total: 500, prompt: 200, completion: 300 },
        incurredTokenUsage: { total: 1000, assertions: { total: 500 } },
      },
    });
    expect(output).toContain('Total Tokens: 1,500');
    expect(output).toContain('Provider: 1,000 (400 prompt, 600 completion, 200 cached)');
    expect(output).toContain('Grading: 500 (200 prompt, 300 completion)');
    expect(output).not.toContain('Target:');
    expect(output).not.toContain('Incurred Tokens:');
  });

  it('shows grading usage when the target reports no tokens', () => {
    const output = summary({
      tokenUsage: { total: 0, assertions: { total: 500, prompt: 200, completion: 300 } },
    });
    expect(output).toContain('Total Tokens: 500');
    expect(output).toContain('Grading: 500 (200 prompt, 300 completion)');
    expect(output).not.toContain('Provider:');
  });

  it.each([
    { isRedteam: false, total: 0 },
    { isRedteam: true, total: 100 },
  ])(
    'discloses cached grading without charging it against $total fresh tokens',
    ({ total, isRedteam }) => {
      const output = summary({
        isRedteam,
        tokenUsage: { total, assertions: { total: 0, cached: 97, numRequests: 0 } },
      });
      expect(output).toContain(`Total Tokens: ${total}\n`);
      expect(output).toContain('Grading: 0 (97 cached)');
      expect(output).not.toContain('Provider:');
    },
  );

  it('derives omitted red team totals for all roles and counts only target requests as probes', () => {
    const output = summary({
      isRedteam: true,
      tokenUsage: {
        prompt: 60,
        completion: 40,
        numRequests: 2,
        attacker: { prompt: 30, completion: 20, numRequests: 3 },
        assertions: { prompt: 15, completion: 10 },
        generation: { prompt: 25, completion: 15, numRequests: 4 },
        incurredTokenUsage: {
          total: 40,
          numRequests: 1,
          attacker: { prompt: 18, completion: 12 },
          assertions: { total: 15 },
          generation: { total: 40 },
        },
      },
    });
    expect(output).toContain('✓ Red team complete');
    expect(output).toContain('Total Tokens: 215');
    expect(output).toContain('Target: 100 (60 prompt, 40 completion)');
    expect(output).not.toContain('Provider:');
    expect(output).toContain('Generation: 40 (25 prompt, 15 completion)');
    expect(output).toContain('Attacker: 50 (30 prompt, 20 completion)');
    expect(output).toContain('Grading: 25 (15 prompt, 10 completion)');
    expect(output).toContain('Probes: 2');
    expect(output).toContain('Incurred Tokens: 125');
    expect(output).toContain('Cached Savings: 90');
    expect(output).toContain('Actual Target Requests: 1');
  });

  it('reports an unmetered generation request without a target probe', () => {
    const output = summary({ isRedteam: true, tokenUsage: { generation: { numRequests: 1 } } });
    expect(output).toContain('Total Tokens: 0');
    expect(output).toContain('Generation: token usage unavailable (1 request)');
    expect(output).not.toContain('Probes:');
  });

  it('reports attacker-only usage without a target probe', () => {
    const output = summary({
      isRedteam: true,
      tokenUsage: {
        attacker: { total: 73, prompt: 45, completion: 28, numRequests: 3 },
      },
    });
    expect(output).toContain('Total Tokens: 73');
    expect(output).toContain('Attacker: 73 (45 prompt, 28 completion)');
    expect(output).not.toContain('Target:');
    expect(output).not.toContain('Grading:');
    expect(output).not.toContain('Probes:');
  });

  it('separates the cached target footprint from freshly incurred grading', () => {
    const output = summary({
      isRedteam: true,
      tokenUsage: {
        total: 295,
        cached: 295,
        numRequests: 1,
        assertions: { total: 37, numRequests: 1 },
        incurredTokenUsage: { total: 0, numRequests: 0, assertions: { total: 37, numRequests: 1 } },
      },
    });
    expect(output).toContain('Total Tokens: 332');
    expect(output).toContain('Target: 295 (cached)');
    expect(output).toContain('Grading: 37');
    expect(output).toContain('Incurred Tokens: 37');
    expect(output).toContain('Cached Savings: 295');
    expect(output).toContain('Actual Target Requests: 0');
    expect(output).toContain('Probes: 1');
  });

  it('lists providers by incurred usage while showing the full evaluation footprint', () => {
    const responses = {
      'anthropic:claude-3 (AnthropicProvider)': {
        tokenUsage: {
          total: 1250,
          cached: 750,
          numRequests: 4,
          incurredTokenUsage: { total: 500, prompt: 200, completion: 300, numRequests: 2 },
        },
      },
      'openai:gpt-4 (OpenAiChatCompletionProvider)': {
        tokenUsage: { total: 1000, cached: 1000, numRequests: 0 },
      },
    };
    const tokenUsage = createEmptyTokenUsage();
    for (const [id, response] of Object.entries(responses)) {
      tracker.trackResponseUsage(id, response);
      accumulateResponseTokenUsage(tokenUsage, response);
    }
    const output = summary({ tokenUsage });
    expect(output).toContain('Total Tokens: 2,250');
    expect(output).toContain('Incurred Tokens: 1,500');
    expect(output).toContain('Actual Target Requests: 2');
    expect(output).toContain('Providers:');
    const larger = 'openai:gpt-4: 1,000 (0 requests; cached)';
    const smaller = 'anthropic:claude-3: 500 (2 requests; 200 prompt, 300 completion, 750 cached)';
    expect(output).toContain(larger);
    expect(output.indexOf(smaller)).toBeGreaterThan(output.indexOf(larger));
  });
});

describe('results', () => {
  it('shows percentages across all outcomes and discloses cache hits separately', () => {
    const output = summary({
      successes: 5,
      failures: 2,
      errors: 1,
      cacheHits: 4,
      duration: 125,
      maxConcurrency: 8,
    });
    expect(output).toContain('Results:');
    expect(output).toContain('✓ 5 passed (62.50%)');
    expect(output).toContain('✗ 2 failed (25.00%)');
    expect(output).toContain('✗ 1 error (12.50%)');
    expect(output).toContain('4 cache hits (50.00%)');
    expect(output).toContain('Duration: 2m 5s (concurrency: 8)');
  });

  it('reports a fully errored evaluation without tokens or cache hits', () => {
    const output = summary({ successes: 0, errors: 3, cacheHits: 0 });
    expect(output).toContain('0 passed (0%)');
    expect(output).toContain('0 failed (0%)');
    expect(output).toContain('3 errors (100%)');
    expect(output).not.toContain('cache hits');
    expect(output).not.toContain('Tokens:');
  });

  it('reports zero percentages when filters select no tests', () => {
    const output = summary({ successes: 0 });
    expect(output).toContain('0 passed (0%)');
    expect(output).toContain('0 failed (0%)');
    expect(output).toContain('0 errors (0%)');
  });
});
