import { setImmediate } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertions } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { DefaultGradingJsonProvider } from '../../src/providers/openai/defaults';
import { ReplicateModerationProvider } from '../../src/providers/replicate';
import { createMockProvider } from '../factories/provider';

import type { AssertionOrSet, AtomicTestCase, ProviderResponse } from '../../src/types/index';

function grade(
  assert: AssertionOrSet[],
  test: Omit<AtomicTestCase, 'assert'> = {},
  providerResponse: ProviderResponse = { output: 'answer' },
) {
  return runAssertions({ test: { ...test, assert }, providerResponse });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('runAssertions', () => {
  const correct = { type: 'equals', value: 'answer' } as const;
  const wrong = { type: 'equals', value: 'expected' } as const;

  it('records zero-weight costs directly and inside a zero-weight set', async () => {
    const result = await grade(
      [
        correct,
        { type: 'cost', metric: 'direct', weight: 0 },
        { type: 'assert-set', weight: 0, assert: [{ type: 'cost', metric: 'nested', weight: 0 }] },
      ],
      {},
      { output: 'answer', cost: 0.005 },
    );
    expect(result).toMatchObject({
      pass: true,
      score: 1,
      namedScores: { direct: 0.005, nested: 0.005 },
      namedScoreWeights: { direct: 1, nested: 1 },
    });
  });

  it('preserves an empty failure reason through both levels of aggregation', async () => {
    const failure = { pass: false, score: 0, reason: '' };
    const result = await grade([
      {
        type: 'assert-set',
        assert: [{ type: 'javascript', value: '({ pass: false, score: 0, reason: "" })' }],
      },
    ]);
    expect(result).toMatchObject({ ...failure, componentResults: [failure, failure] });
  });

  describe('shared config', () => {
    it('supplies defaults to every child and lets children replace complete values', async () => {
      const set = {
        type: 'assert-set' as const,
        config: { expected: 'answer', enabled: true, limit: 5, nested: { a: 1 }, ids: [1] },
        assert: [
          { type: 'javascript' as const, value: 'context.config?.expected === output' },
          {
            type: 'javascript' as const,
            config: { enabled: false, limit: 0, nested: { b: 2 }, ids: [] },
            value: `return context.config.expected === output &&
              context.config.enabled === false && context.config.limit === 0 &&
              context.config.nested.b === 2 && context.config.nested.a === undefined &&
              context.config.ids.length === 0;`,
          },
        ],
      };
      const original = structuredClone(set);
      const result = await grade([set]);
      expect(result).toMatchObject({ pass: true, score: 1 });
      expect(result.componentResults?.map((part) => part.pass)).toEqual([true, true, true]);
      expect(set).toEqual(original);
    });

    it('isolates a nested mutation from later siblings and the source', async () => {
      vi.stubEnv('PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY', '1');
      const config = { nested: { expected: 'answer' } };
      const result = await grade([
        {
          type: 'assert-set',
          config,
          assert: [
            {
              type: 'javascript',
              value: 'context.config.nested.expected = "changed";\nreturn true;',
            },
            { type: 'javascript', value: 'context.config?.nested.expected === output' },
          ],
        },
      ]);
      expect(result).toMatchObject({ pass: true, score: 1 });
      expect(config.nested.expected).toBe('answer');
    });

    it.each([false, true])('keeps child-only config (in set: %s)', async (inSet) => {
      const child = {
        type: 'javascript' as const,
        config: { expected: 'answer' },
        value: 'context.config.expected === output',
      };
      const result = await grade(inSet ? [{ type: 'assert-set', assert: [child] }] : [child]);
      expect(result).toMatchObject({ pass: true, score: 1 });
    });

    it('keeps config absent when neither level defines it', async () => {
      const assert = [{ type: 'javascript' as const, value: 'context.config === undefined' }];
      expect(await grade([{ type: 'assert-set', assert }])).toMatchObject({ pass: true, score: 1 });
    });
  });

  it('reports a nested assertion failure on object output', async () => {
    const result = await grade(
      [{ type: 'assert-set', assert: [wrong] }],
      {},
      { output: { key: 'value' } },
    );
    expect(result).toMatchObject({
      pass: false,
      reason: 'Expected output "{"key":"value"}" to equal "expected"',
    });
  });

  it('uses the test threshold and set weight when a sibling fails', async () => {
    const result = await grade(
      [
        { ...wrong, weight: 2 },
        { type: 'assert-set', weight: 6, assert: [correct] },
      ],
      { threshold: 0.75 },
    );
    expect(result).toMatchObject({
      pass: true,
      score: 0.75,
      reason: 'Aggregate score 0.75 ≥ 0.75 threshold',
    });
  });

  it('a zero-weight set can fail its own threshold while the outer score stays one', async () => {
    const result = await grade([
      correct,
      { type: 'assert-set', weight: 0, threshold: 0.5, assert: [{ ...wrong, weight: 2 }, correct] },
    ]);
    expect(result).toMatchObject({
      pass: false,
      score: 1,
      reason: 'Aggregate score 0.33 < 0.5 threshold',
    });
  });

  describe('similarity score compatibility', () => {
    const similarity = (scores: Record<string, number>) =>
      Object.assign(createMockProvider(), {
        callSimilarityApi: async (expected: string) => ({ similarity: scores[expected] }),
      });

    it('preserves full-precision negative metrics excluded from the aggregate', async () => {
      const provider = similarity({ reference: -0.123456789 });
      const result = await grade(
        [correct, { type: 'similar', value: 'reference', metric: 'raw_cosine', weight: 0 }],
        { options: { provider } },
      );
      expect(result).toMatchObject({
        pass: true,
        score: 1,
        namedScores: { raw_cosine: -0.123456789 },
        namedScoreWeights: { raw_cosine: 1 },
      });
      expect(result.componentResults?.[1]).toMatchObject({ pass: true, score: -0.123456789 });
    });

    it('applies a negative aggregate threshold to the signed cosine score', async () => {
      const provider = similarity({ reference: -0.5 });
      const result = await grade([{ type: 'similar', value: 'reference', threshold: -0.75 }], {
        options: { provider },
        threshold: -0.25,
      });
      expect(result).toMatchObject({
        pass: false,
        score: -0.5,
        componentResults: [{ pass: true, score: -0.5 }],
      });
    });

    it('applies an aggregate threshold greater than one to a raw dot product', async () => {
      const provider = createMockProvider({
        callEmbeddingApi: async (text: string) => ({ embedding: [Number(text)] }),
      });
      const result = await grade(
        [{ type: 'similar:dot', value: '5', threshold: 5 }],
        { options: { provider }, threshold: 5 },
        { output: '2' },
      );
      expect(result).toMatchObject({ pass: true, score: 10 });
    });

    it.each([
      { type: 'similar', pass: false, score: -0.2 },
      { type: 'not-similar', pass: true, score: 1.2 },
    ] as const)(
      'selects the closest negative cosine in $type arrays',
      async ({ type, pass, score }) => {
        const provider = similarity({ far: -0.9, closer: -0.2 });
        const result = await grade([{ type, value: ['far', 'closer'] }], { options: { provider } });
        expect(result).toMatchObject({ pass, score });
        if (type === 'not-similar') {
          expect(result.componentResults?.[0].reason).toBe(
            'Similarity -0.20 is less than threshold 0.75',
          );
        }
      },
    );
  });

  it('preserves the default rubric grader alongside a moderation provider override', async () => {
    const rubric = vi.spyOn(DefaultGradingJsonProvider, 'callApi').mockResolvedValue({
      output: '{"pass":true,"score":1,"reason":"graded"}',
    });
    const moderation = vi
      .spyOn(ReplicateModerationProvider.prototype, 'callModerationApi')
      .mockResolvedValue({ flags: [] });
    const result = await runAssertions({
      prompt: 'question',
      provider: createMockProvider({ id: 'target', response: { error: 'wrong grader' } }),
      test: {
        assert: [
          { type: 'moderation', provider: 'replicate:moderation:foo/bar' },
          { type: 'llm-rubric', value: 'insert rubric here' },
        ],
      },
      providerResponse: { output: 'answer' },
    });
    expect(result.pass).toBe(true);
    expect(rubric).toHaveBeenCalledOnce();
    expect(moderation).toHaveBeenCalledOnce();
  });

  describe('metric names', () => {
    it('renders {{metric}} from test.vars (#4986), drops an unresolved name and retains malformed syntax', async () => {
      const result = await grade(
        [
          { ...correct, metric: '{{metric}}' },
          { ...correct, metric: '{{missing}}' },
          { ...correct, metric: '{{invalid syntax' },
        ],
        { vars: { metric: 'metric1' } },
      );
      expect(result.pass).toBe(true);
      expect(result.namedScores).toEqual({ metric1: 1, '{{invalid syntax': 1 });
    });

    it('prefers resolved variables over test.vars for both levels', async () => {
      const result = await runAssertions({
        test: {
          vars: { name: 'file://value.txt' },
          assert: [
            {
              type: 'assert-set',
              metric: 'set_{{name}}',
              assert: [{ ...correct, metric: '{{name}}' }],
            },
          ],
        },
        vars: { name: 'resolved' },
        providerResponse: { output: 'answer' },
      });
      expect(result.namedScores).toEqual({ set_resolved: 1, resolved: 1 });
    });
  });
});

describe('runAssertions with PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY', () => {
  const limit = 'PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY';

  async function peakConcurrency() {
    let inFlight = 0;
    let peak = 0;
    const value = async () => {
      peak = Math.max(peak, ++inFlight);
      await setImmediate();
      inFlight--;
      return true;
    };
    const result = await grade(Array.from({ length: 4 }, () => ({ type: 'javascript', value })));
    expect(result.pass).toBe(true);
    return peak;
  }

  it('uses the current config env override after the default limit', async () => {
    vi.stubEnv(limit, undefined);
    const previous = cliState.config;
    try {
      cliState.config = undefined;
      expect(await peakConcurrency()).toBe(3);
      cliState.config = { env: { [limit]: '1' } };
      expect(await peakConcurrency()).toBe(1);
    } finally {
      cliState.config = previous;
    }
  });

  it('isolates concurrent env-file limits and restores each outer limit after a suite override', async () => {
    vi.stubEnv(limit, '4');
    const afterYield = async () => {
      await setImmediate();
      return peakConcurrency();
    };
    const nested = cliState.withEnvFileOverrides({ [limit]: '2' }, async () => {
      const inner = await cliState.withEnv({ [limit]: '1' }, afterYield);
      return [inner, await peakConcurrency()];
    });
    const two = cliState.withEnvFileOverrides({ [limit]: '2' }, afterYield);
    const three = cliState.withEnvFileOverrides({ [limit]: '3' }, afterYield);
    expect(await Promise.all([nested, two, three])).toEqual([[1, 2], 2, 3]);
    expect(await peakConcurrency()).toBe(4);
  });

  it.each(['0', '-2'])('runs assertions one at a time for a limit of %s', async (value) => {
    vi.stubEnv(limit, value);
    expect(await peakConcurrency()).toBe(1);
  });
});
