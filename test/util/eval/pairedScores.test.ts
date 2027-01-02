import { describe, expect, it } from 'vitest';
import { ResultFailureReason } from '../../../src/types/results';
import { comparePairedScores } from '../../../src/util/eval/pairedScores';

function row(testIdx: number, promptIdx: number, score: number, failureReason: number = 0) {
  return { testIdx, promptIdx, score, failureReason };
}

async function* batches(...groups: ReturnType<typeof row>[][]) {
  yield* groups;
}

const equal = [row(0, 0, 1), row(0, 1, 1), row(1, 0, 0), row(1, 1, 0)];

describe('paired score comparison', () => {
  it('resamples a whole test even when the two columns have high marginal variance', async () => {
    const result = await comparePairedScores(batches(equal), 0, 1);
    expect(result).toMatchObject({
      count: 2,
      leftMean: 0.5,
      rightMean: 0.5,
      gap: 0,
      bootstrap: { lower: 0, upper: 0, tied: 2000, left: 0, right: 0 },
    });
  });

  it('matches by index across batches and reports both directions and ties', async () => {
    const rows = [row(8, 0, 1), row(3, 0, 0), row(3, 1, 1), row(8, 1, 0)];
    const result = await comparePairedScores(batches(rows.slice(0, 2), rows.slice(2)), 0, 1);
    expect(await comparePairedScores(batches([...rows].reverse()), 0, 1)).toEqual(result);
    const { lower, upper, left, right, tied, draws } = result.bootstrap;
    // Exact resampling distribution for [-1, 1] has mass 1/4, 1/2, 1/4.
    expect([lower, upper]).toEqual([-1, 1]);
    expect(left + right + tied).toBe(draws);
    expect(left / draws).toBeCloseTo(0.25, 1);
    expect(right / draws).toBeCloseTo(0.25, 1);
    expect(tied / draws).toBeCloseTo(0.5, 1);
  });

  it('keeps assertion failures, counts exclusions once per test and ignores other columns', async () => {
    const rows = [
      row(0, 0, 0, ResultFailureReason.ASSERT),
      row(0, 2, 0.5),
      row(1, 0, 0.25),
      row(1, 2, 1),
      row(2, 0, 1),
      row(2, 2, 0, ResultFailureReason.ERROR),
      row(3, 0, Number.NaN),
      row(3, 2, 0),
      row(4, 2, 1),
      row(5, 1, 1),
    ];
    const result = await comparePairedScores(batches(rows), 2, 0);
    expect(result).toMatchObject({
      count: 2,
      missing: 1,
      invalid: 2,
      gap: 0.625,
      leftMean: 0.75,
      rightMean: 0.125,
      bootstrap: { lower: 0.5, upper: 0.75, left: 2000 },
    });
    const reverse = await comparePairedScores(batches(rows), 0, 2);
    expect(reverse.gap).toBe(-result.gap);
    expect(reverse.bootstrap.lower).toBe(-result.bootstrap.upper);
    expect(reverse.bootstrap.right).toBe(result.bootstrap.left);
  });

  it('excludes migrated execution errors without discarding graded failures', async () => {
    const rows = [
      ...equal,
      { ...row(2, 0, 0), error: 'timeout', success: false },
      row(2, 1, 1),
      { ...row(3, 0, 0), response: { error: 'unavailable' } },
      row(3, 1, 1),
      { ...row(4, 0, 0), error: 'mismatch', success: false, gradingResult: { pass: false } },
      { ...row(4, 1, 0, ResultFailureReason.ASSERT), error: 'mismatch', success: false },
    ];
    await expect(comparePairedScores([rows], 0, 1)).resolves.toMatchObject({
      count: 3,
      invalid: 2,
      gap: 0,
    });
  });

  it('rejects ambiguous pairs, even if the first result failed', async () => {
    await expect(
      comparePairedScores(batches([row(0, 0, 0, ResultFailureReason.ERROR)], equal), 0, 1),
    ).rejects.toThrow('Duplicate');
    const repeated = { ...equal[0], repeatGroupId: 'same-case' };
    await expect(comparePairedScores(batches([repeated]), 0, 1)).rejects.toThrow('Repeated');
  });

  it('does not report an interval for a single test', async () => {
    await expect(comparePairedScores(batches(equal.slice(0, 2)), 0, 1)).rejects.toThrow(
      'at least two',
    );
  });

  it.each([
    [0, 0],
    [-1, 1],
    [0, 0.5],
  ])('rejects invalid columns %i, %i', async (a, b) => {
    await expect(comparePairedScores(batches(equal), a, b)).rejects.toThrow('distinct');
  });
});
