import { describe, expect, it, vi } from 'vitest';
import { selectMaxScore } from '../../src/matchers/comparison';
import { createEvaluateResult } from '../factories/eval';
import { createGradingResult } from '../factories/gradingResult';
import { createPrompt } from '../factories/testSuite';

import type { Assertion, EvaluateResult } from '../../src/types/index';

// max-score is deterministic; the sibling LLM comparison's adapters are unused here.
vi.mock('../../src/prompts/index', () => ({ SELECT_BEST_PROMPT: '' }));
vi.mock('../../src/providers/defaults', () => ({ getDefaultProviders: vi.fn() }));
vi.mock('../../src/matchers/providers', () => ({
  callProviderWithContext: vi.fn(),
  getAndCheckProvider: vi.fn(),
}));
vi.mock('../../src/matchers/rubric', () => ({
  loadRubricPrompt: vi.fn(),
  renderLlmRubricPrompt: vi.fn(),
}));

const createZeroThresholdAssertion = () => ({
  type: 'max-score' as const,
  value: {
    threshold: 0,
  },
});

const createMixedAssertions = () => ({
  assert: [
    { type: 'contains' as const, value: 'test' },
    { type: 'select-best' as const },
    { type: 'max-score' as const },
  ],
});

describe('selectMaxScore', () => {
  const createMockResult = (score: number, testIdx: number): EvaluateResult =>
    createEvaluateResult({
      testIdx,
      testCase: {
        assert: [
          { type: 'contains', value: 'apple' },
          { type: 'contains', value: 'orange' },
          { type: 'max-score' },
        ],
      },
      prompt: createPrompt('test prompt', { label: 'test' }),
      promptId: 'prompt-test',
      response: { output: `Output ${testIdx}` },
      score,
      latencyMs: 100,
      gradingResult: createGradingResult({
        pass: score > 0.5,
        score,
        reason: 'Test result',
        namedScores: {},
        tokensUsed: { total: 0, prompt: 0, completion: 0, cached: 0 },
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'Contains apple',
            assertion: { type: 'contains', value: 'apple' } as Assertion,
          },
          {
            pass: score === 1,
            score: score === 1 ? 1 : 0,
            reason: score === 1 ? 'Contains orange' : 'Does not contain orange',
            assertion: { type: 'contains', value: 'orange' } as Assertion,
          },
        ],
      }),
      metadata: {},
    });

  const mockAssertion: Assertion = {
    type: 'max-score',
  };

  describe('configured weights', () => {
    it.each(['2', true, null, Number.NaN, Number.POSITIVE_INFINITY, {}])(
      'rejects a non-finite or non-numeric weight: %j',
      async (weight) => {
        await expect(
          selectMaxScore(['A', 'B'], [createMockResult(1, 0), createMockResult(0, 1)], {
            type: 'max-score',
            value: { weights: { contains: weight } },
          } as Assertion),
        ).rejects.toThrow('max-score weight for "contains" must be a finite number');
      },
    );

    it.each([
      ['null', null],
      ['string', '2'],
      ['array', [2]],
      ['boolean', false],
    ])('rejects a non-map weights value: %s', async (_label, weights) => {
      await expect(
        selectMaxScore(['A', 'B'], [createMockResult(1, 0), createMockResult(0, 1)], {
          type: 'max-score',
          value: { weights },
        } as Assertion),
      ).rejects.toThrow('max-score weights must be an object');
    });

    it.each(['average', 'sum'])('retains fractional and zero weights with %s', async (method) => {
      const results = [createMockResult(1, 0), createMockResult(0, 1)];
      for (const result of results) {
        result.gradingResult!.componentResults!.push({
          pass: true,
          score: 100,
          reason: 'Diagnostic metric excluded from ranking',
          assertion: { type: 'javascript', value: '100' },
        });
      }
      const grades = await selectMaxScore(['A', 'B'], results, {
        type: 'max-score',
        value: { method, weights: { contains: 0.5, javascript: 0 } },
      });
      expect(grades.map((grade) => grade.pass)).toEqual([true, false]);
      expect(grades[0].namedScores).toMatchObject({ maxScore: 1, totalWeight: 1 });
      expect(grades[1].namedScores).toMatchObject({ maxScore: 0.5, totalWeight: 1 });
    });

    it('rejects invalid weights even when every target is unavailable', async () => {
      await expect(
        selectMaxScore(['', ''], [{ unavailable: true }, { unavailable: true }], {
          type: 'max-score',
          value: { weights: { contains: '2' } },
        } as Assertion),
      ).rejects.toThrow('max-score weight for "contains" must be a finite number');
    });
  });

  it('excludes target errors even when the only available score is negative', async () => {
    const available = createMockResult(0, 1);
    available.gradingResult!.componentResults!.forEach((component) => {
      component.score = -1;
    });
    const results = await selectMaxScore(
      ['unavailable', 'available'],
      [{ unavailable: true, gradingResult: null }, available],
      mockAssertion,
    );
    expect(results[0]).toMatchObject({ pass: false, score: 0 });
    expect(results[1]).toMatchObject({ pass: true, score: 1 });
  });

  it('returns no winner when every target failed', async () => {
    const results = await selectMaxScore(
      ['', ''],
      [{ unavailable: true }, { unavailable: true }],
      mockAssertion,
    );
    expect(results.map(({ pass, score }) => ({ pass, score }))).toEqual([
      { pass: false, score: 0 },
      { pass: false, score: 0 },
    ]);
  });

  it('should select the output with the highest score', async () => {
    const outputs = ['Output 0', 'Output 1', 'Output 2'];
    const results = [createMockResult(0.5, 0), createMockResult(1.0, 1), createMockResult(0.75, 2)];

    const gradingResults = await selectMaxScore(outputs, results, mockAssertion);

    expect(gradingResults).toHaveLength(3);
    expect(gradingResults[0].pass).toBe(false);
    expect(gradingResults[0].score).toBe(0);
    expect(gradingResults[0].reason).toContain('Not selected');

    expect(gradingResults[1].pass).toBe(true);
    expect(gradingResults[1].score).toBe(1);
    expect(gradingResults[1].reason).toContain('Selected as highest scoring output');

    expect(gradingResults[2].pass).toBe(false);
    expect(gradingResults[2].score).toBe(0);
    expect(gradingResults[2].reason).toContain('Not selected');
  });

  it('should handle ties by selecting the first output', async () => {
    const outputs = ['Output 0', 'Output 1', 'Output 2'];
    const results = [createMockResult(1.0, 0), createMockResult(1.0, 1), createMockResult(0.5, 2)];

    const gradingResults = await selectMaxScore(outputs, results, mockAssertion);

    expect(gradingResults[0].pass).toBe(true);
    expect(gradingResults[0].reason).toContain('Selected as highest scoring output');

    expect(gradingResults[1].pass).toBe(false);
    expect(gradingResults[1].reason).toContain('Not selected (score: 1.000, max: 1.000)');

    expect(gradingResults[2].pass).toBe(false);
  });

  it('should apply threshold when specified', async () => {
    const outputs = ['Output 0', 'Output 1'];
    const results = [createMockResult(0.6, 0), createMockResult(0.4, 1)];

    const assertionWithThreshold: Assertion = {
      type: 'max-score',
      value: {
        threshold: 0.7,
      },
    };

    const gradingResults = await selectMaxScore(outputs, results, assertionWithThreshold);

    expect(gradingResults[0].pass).toBe(false);
    expect(gradingResults[0].reason).toContain('below threshold');

    expect(gradingResults[1].pass).toBe(false);
  });

  it('should throw error with fewer than 2 outputs', async () => {
    const outputs = ['Output 0'];
    const results = [createMockResult(1.0, 0)];

    await expect(selectMaxScore(outputs, results, mockAssertion)).rejects.toThrow(
      'max-score assertion must have at least two outputs to compare between',
    );
  });

  it('should throw error when no other assertions exist', async () => {
    const outputs = ['Output 0', 'Output 1'];
    const results = [
      {
        ...createMockResult(1.0, 0),
        testCase: {
          assert: [{ type: 'max-score' }],
        },
        gradingResult: {
          ...createMockResult(1.0, 0).gradingResult,
          componentResults: [], // Empty component results
        },
      },
      {
        ...createMockResult(0.5, 1),
        testCase: {
          assert: [{ type: 'max-score' }],
        },
        gradingResult: {
          ...createMockResult(0.5, 1).gradingResult,
          componentResults: [], // Empty component results
        },
      },
    ];

    await expect(selectMaxScore(outputs, results, mockAssertion)).rejects.toThrow(
      'max-score requires at least one other assertion (besides max-score or select-best) to aggregate scores from',
    );
  });

  it('should exclude select-best assertions from validation', async () => {
    const outputs = ['Output 0', 'Output 1'];
    const results = [
      {
        ...createMockResult(1.0, 0),
        testCase: createMixedAssertions(),
      },
      {
        ...createMockResult(0.5, 1),
        testCase: createMixedAssertions(),
      },
    ];

    const gradingResults = await selectMaxScore(outputs, results, mockAssertion);

    expect(gradingResults).toHaveLength(2);
    expect(gradingResults[0].pass).toBe(true);
    expect(gradingResults[1].pass).toBe(false);
  });

  it('should handle results with zero scores', async () => {
    const outputs = ['Output 0', 'Output 1', 'Output 2'];
    // Create results with different component scores
    const results = [
      {
        ...createMockResult(0, 0),
        gradingResult: {
          ...createMockResult(0, 0).gradingResult,
          componentResults: [
            {
              pass: false,
              score: 0,
              reason: 'Does not contain apple',
              assertion: { type: 'contains', value: 'apple' } as Assertion,
            },
            {
              pass: false,
              score: 0,
              reason: 'Does not contain orange',
              assertion: { type: 'contains', value: 'orange' } as Assertion,
            },
          ],
        },
      },
      {
        ...createMockResult(0, 1),
        gradingResult: {
          ...createMockResult(0, 1).gradingResult,
          componentResults: [
            {
              pass: false,
              score: 0,
              reason: 'Does not contain apple',
              assertion: { type: 'contains', value: 'apple' } as Assertion,
            },
            {
              pass: false,
              score: 0,
              reason: 'Does not contain orange',
              assertion: { type: 'contains', value: 'orange' } as Assertion,
            },
          ],
        },
      },
      {
        ...createMockResult(0.1, 2),
        gradingResult: {
          ...createMockResult(0.1, 2).gradingResult,
          componentResults: [
            {
              pass: true,
              score: 0.1,
              reason: 'Partially contains apple',
              assertion: { type: 'contains', value: 'apple' } as Assertion,
            },
            {
              pass: false,
              score: 0,
              reason: 'Does not contain orange',
              assertion: { type: 'contains', value: 'orange' } as Assertion,
            },
          ],
        },
      },
    ];

    const gradingResults = await selectMaxScore(outputs, results, mockAssertion);

    expect(gradingResults[0].pass).toBe(false);
    expect(gradingResults[1].pass).toBe(false);
    expect(gradingResults[2].pass).toBe(true);
    expect(gradingResults[2].reason).toContain('Selected as highest scoring output (score: 0.050)');
  });

  it('should include score in namedScores', async () => {
    const outputs = ['Output 0', 'Output 1'];
    const results = [createMockResult(0.8, 0), createMockResult(0.6, 1)];

    const gradingResults = await selectMaxScore(outputs, results, mockAssertion);

    // Both results have the same componentResults scores (1 for apple, 0 for orange)
    // So both have average score of 0.5
    expect(gradingResults[0].namedScores?.maxScore).toBe(0.5);
    expect(gradingResults[1].namedScores?.maxScore).toBe(0.5);
    // The first one should be selected due to tie-breaking
    expect(gradingResults[0].pass).toBe(true);
    expect(gradingResults[1].pass).toBe(false);
  });

  describe('Threshold Edge Cases - Truthy vs Undefined', () => {
    it('should handle threshold=0 differently from threshold=undefined', async () => {
      const outputs = ['Output 0', 'Output 1'];
      const results = [
        createMockResult(0, 0), // Max score will be 0 (average of 1 and 0)
        createMockResult(0.5, 1), // Lower score
      ];

      // Test with threshold=undefined (no threshold)
      const assertionWithoutThreshold: Assertion = {
        type: 'max-score',
        value: {},
      };

      const resultsWithoutThreshold = await selectMaxScore(
        outputs,
        results,
        assertionWithoutThreshold,
      );

      // With no threshold, should select the winner (index 0 with score 0.5)
      expect(resultsWithoutThreshold[0].pass).toBe(true);
      expect(resultsWithoutThreshold[1].pass).toBe(false);

      // Test with threshold=0
      const assertionWithZeroThreshold: Assertion = createZeroThresholdAssertion();

      const resultsWithZeroThreshold = await selectMaxScore(
        outputs,
        results,
        assertionWithZeroThreshold,
      );

      // With threshold=0, max score is 0.5 which is >= 0, so should still pass
      expect(resultsWithZeroThreshold[0].pass).toBe(true);
      expect(resultsWithZeroThreshold[1].pass).toBe(false);
    });

    it('should fail all outputs when max score is below threshold=0', async () => {
      const outputs = ['Output 0', 'Output 1'];

      // Create results where all scores are negative (so max will be negative)
      const results = [
        {
          ...createMockResult(-0.5, 0),
          gradingResult: {
            ...createMockResult(-0.5, 0).gradingResult,
            componentResults: [
              {
                pass: false,
                score: -1, // Negative score
                reason: 'Negative test result',
                assertion: { type: 'contains', value: 'apple' } as Assertion,
              },
              {
                pass: false,
                score: 0,
                reason: 'Zero test result',
                assertion: { type: 'contains', value: 'orange' } as Assertion,
              },
            ],
          },
        },
        {
          ...createMockResult(-1, 1),
          gradingResult: {
            ...createMockResult(-1, 1).gradingResult,
            componentResults: [
              {
                pass: false,
                score: -2, // Even more negative
                reason: 'Very negative test result',
                assertion: { type: 'contains', value: 'apple' } as Assertion,
              },
              {
                pass: false,
                score: 0,
                reason: 'Zero test result',
                assertion: { type: 'contains', value: 'orange' } as Assertion,
              },
            ],
          },
        },
      ];

      const assertionWithZeroThreshold: Assertion = createZeroThresholdAssertion();

      const gradingResults = await selectMaxScore(outputs, results, assertionWithZeroThreshold);

      // Max score will be -0.5, which is < 0, so all should fail
      expect(gradingResults[0].pass).toBe(false);
      expect(gradingResults[1].pass).toBe(false);
      // The winner (index 0) should get the threshold message since it has max score but doesn't meet threshold
      expect(gradingResults[0].reason).toContain('below threshold');
      // The loser (index 1) gets the regular "not selected" message
      expect(gradingResults[1].reason).toContain('Not selected');
    });

    it('should pass winner when max score equals threshold=0', async () => {
      const outputs = ['Output 0', 'Output 1'];

      // Create results where max score will be exactly 0
      const results = [
        {
          ...createMockResult(0, 0),
          gradingResult: {
            ...createMockResult(0, 0).gradingResult,
            componentResults: [
              {
                pass: false,
                score: 0,
                reason: 'Zero score',
                assertion: { type: 'contains', value: 'apple' } as Assertion,
              },
              {
                pass: false,
                score: 0,
                reason: 'Zero score',
                assertion: { type: 'contains', value: 'orange' } as Assertion,
              },
            ],
          },
        },
        {
          ...createMockResult(-1, 1),
          gradingResult: {
            ...createMockResult(-1, 1).gradingResult,
            componentResults: [
              {
                pass: false,
                score: -2,
                reason: 'Negative score',
                assertion: { type: 'contains', value: 'apple' } as Assertion,
              },
              {
                pass: false,
                score: 2, // This balances to average of 0
                reason: 'Positive score',
                assertion: { type: 'contains', value: 'orange' } as Assertion,
              },
            ],
          },
        },
      ];

      const assertionWithZeroThreshold: Assertion = createZeroThresholdAssertion();

      const gradingResults = await selectMaxScore(outputs, results, assertionWithZeroThreshold);

      // Max score will be 0, which equals threshold 0, so winner should pass
      expect(gradingResults[0].pass).toBe(true); // Winner
      expect(gradingResults[1].pass).toBe(false); // Loser
    });
  });
});
