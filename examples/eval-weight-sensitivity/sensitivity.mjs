// Reuse the same named scores for both policies. This hook never changes the stored grades.
const trackingShares = [0.75, 0.25];
const threshold = 0.5;

export function summarize(results) {
  // Match by test index since prompts can finish in any order.
  const pairs = new Map();
  for (const { testIdx, promptIdx, namedScores, failureReason } of results) {
    const { tracking, delivery } = namedScores ?? {};
    if (!Number.isInteger(testIdx) || testIdx < 0 || ![0, 1].includes(promptIdx)) {
      throw new Error('Expected two prompt columns with integer test indices.');
    }
    // ResultFailureReason.ERROR is different from an ordinary failed assertion.
    if (
      failureReason === 2 ||
      ![tracking, delivery].every((s) => Number.isFinite(s) && s >= 0 && s <= 1)
    ) {
      throw new Error(`Test ${testIdx + 1} needs valid tracking and delivery scores in [0, 1].`);
    }

    const pair = pairs.get(testIdx) ?? [];
    if (pair[promptIdx]) {
      throw new Error('Use one result per prompt per test. Disable repeats.');
    }
    pair[promptIdx] = trackingShares.map((share) => share * tracking + (1 - share) * delivery);
    pairs.set(testIdx, pair);
  }
  if (!pairs.size || [...pairs.values()].some(([a, b]) => !a || !b)) {
    throw new Error('Cannot compare prompts without complete test pairs.');
  }

  const indices = [...pairs.keys()].sort((a, b) => a - b);
  const lines = [];
  for (const [i, share] of trackingShares.entries()) {
    const [a, b] = [0, 1].map((column) => {
      const total = indices.reduce((sum, idx) => sum + pairs.get(idx)[column][i], 0);
      return total / pairs.size;
    });
    const gap = Number((a - b).toFixed(4));
    const leader = gap === 0 ? 'tie' : gap > 0 ? 'A' : 'B';
    lines.push(
      `Tracking ${share * 100}% | A ${a.toFixed(4)} | B ${b.toFixed(4)} | A - B ${gap.toFixed(4)} | leader ${leader}`,
    );
  }

  for (const [column, label] of ['A', 'B'].entries()) {
    const [before, after] = trackingShares.map(
      (_, i) => new Set(indices.filter((idx) => pairs.get(idx)[column][i] >= threshold)),
    );
    const format = (ids) => [...ids].map((idx) => idx + 1).join(', ') || 'none';
    lines.push(
      `${label} | passed ${before.size}/${pairs.size} -> ${after.size}/${pairs.size} | newly passing: ${format(after.difference(before))} | newly failing: ${format(before.difference(after))}`,
    );
  }
  return lines.join('\n');
}

export function afterAll({ results }) {
  console.log(summarize(results));
}
