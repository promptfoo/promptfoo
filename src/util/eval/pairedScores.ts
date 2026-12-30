import { createSeededRandom } from '../seededRandom';

interface SavedOutcome {
  failureReason: number;
  success?: boolean;
  error?: string | null;
  response?: { error?: string };
  gradingResult?: { pass: boolean } | null;
}

interface ScoreRow extends SavedOutcome {
  promptIdx: number;
  testIdx: number;
  score: number;
  repeatGroupId?: string;
}

// Persisted ResultFailureReason codes, as in repeatStability.ts.
const ASSERT_FAILURE_REASON = 1;
const ERROR_FAILURE_REASON = 2;
const DRAWS = 2000;
const SEED = 42;

function hasExecutionError(row: SavedOutcome) {
  if (row.failureReason === ERROR_FAILURE_REASON || row.response?.error) {
    return true;
  }
  // Manual ratings update the grade and success but can leave an old error message.
  if (row.success && row.gradingResult?.pass) {
    return false;
  }
  // Migration 0011 defaulted older failures to NONE. Keep graded assertions,
  // but do not silently turn a timeout or an unclassified failure into a zero.
  return (
    row.failureReason !== ASSERT_FAILURE_REASON &&
    row.gradingResult?.pass !== false &&
    (row.success === false || Boolean(row.error))
  );
}

// Linear interpolation between order statistics, including both endpoints.
function percentile(sorted: number[], p: number) {
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  return sorted[lo] + (sorted[Math.ceil(index)] - sorted[lo]) * (index - lo);
}

// Resampling differences is equivalent to drawing the same case indices for both columns.
function bootstrap(differences: number[]) {
  const random = createSeededRandom(SEED);
  const means: number[] = [];
  let left = 0;
  let right = 0;
  for (let b = 0; b < DRAWS; b++) {
    let total = 0;
    for (let i = 0; i < differences.length; i++) {
      total += differences[Math.floor(random() * differences.length)];
    }
    const mean = total / differences.length;
    means.push(mean);
    if (mean > 1e-12) {
      left++;
    } else if (mean < -1e-12) {
      right++;
    }
  }
  means.sort((a, b) => a - b);
  return {
    lower: percentile(means, 0.025),
    upper: percentile(means, 0.975),
    left,
    right,
    tied: DRAWS - left - right,
    draws: DRAWS,
    seed: SEED,
  };
}

async function collectPairs(
  batches: Iterable<readonly ScoreRow[]> | AsyncIterable<readonly ScoreRow[]>,
  left: number,
  right: number,
) {
  if (left === right || ![left, right].every((i) => Number.isSafeInteger(i) && i >= 0)) {
    throw new Error('Choose two distinct, zero-based column indices, e.g. --compare 0,1.');
  }

  // Retain only the two scores. A null entry marks an unusable observation.
  const pairs = new Map<number, (number | null | undefined)[]>();
  for await (const rows of batches) {
    for (const row of rows) {
      if (row.promptIdx !== left && row.promptIdx !== right) {
        continue;
      }
      if (row.repeatGroupId !== undefined) {
        throw new Error(
          'Repeated runs are not independent cases. Compare an eval without repeats.',
        );
      }
      if (!Number.isSafeInteger(row.testIdx) || row.testIdx < 0) {
        throw new Error('Cannot pair results with invalid test indices.');
      }
      const pair = pairs.get(row.testIdx) ?? [];
      const side = row.promptIdx === left ? 0 : 1;
      if (pair[side] !== undefined) {
        throw new Error(`Duplicate result for test ${row.testIdx}, column ${row.promptIdx}.`);
      }
      pair[side] = hasExecutionError(row) || !Number.isFinite(row.score) ? null : row.score;
      pairs.set(row.testIdx, pair);
    }
  }

  return pairs;
}

export async function comparePairedScores(
  batches: Iterable<readonly ScoreRow[]> | AsyncIterable<readonly ScoreRow[]>,
  left: number,
  right: number,
) {
  const pairs = await collectPairs(batches, left, right);
  const differences: number[] = [];
  let leftTotal = 0;
  let rightTotal = 0;
  let missing = 0;
  let invalid = 0;
  // Stable ordering makes seeded draws independent of completion and batch order.
  for (const [, [a, b]] of [...pairs].sort(([i], [j]) => i - j)) {
    if (a === undefined || b === undefined) {
      missing++;
    } else if (a === null || b === null) {
      invalid++;
    } else {
      leftTotal += a;
      rightTotal += b;
      differences.push(a - b);
    }
  }

  const count = differences.length;
  if (count < 2) {
    throw new Error(
      `Need at least two paired tests. Found ${count} usable, ${missing} incomplete, ${invalid} invalid. Check the column indices.`,
    );
  }
  const gap = differences.reduce((sum, value) => sum + value, 0) / count;
  return {
    count,
    missing,
    invalid,
    leftMean: leftTotal / count,
    rightMean: rightTotal / count,
    gap,
    bootstrap: bootstrap(differences),
  };
}
