import { SELECT_BEST_PROMPT } from '../prompts/index';
import { getDefaultProviders } from '../providers/defaults';
import invariant from '../util/invariant';
import { callProviderWithContext, getAndCheckProvider } from './providers';
import { loadRubricPrompt, renderLlmRubricPrompt } from './rubric';
import { fail, normalizeMatcherTokenUsage, tryParse } from './shared';

import type {
  Assertion,
  CallApiContextParams,
  GradingConfig,
  GradingResult,
  VarValue,
} from '../types/index';

export async function matchesSelectBest(
  criteria: string,
  outputs: string[],
  grading?: GradingConfig,
  vars?: Record<string, VarValue>,
  providerCallContext?: CallApiContextParams,
): Promise<Omit<GradingResult, 'assertion'>[]> {
  invariant(
    outputs.length >= 2,
    'select-best assertion must have at least two outputs to compare between',
  );
  const textProvider = await getAndCheckProvider(
    'text',
    grading?.provider,
    (await getDefaultProviders()).gradingProvider,
    'select-best check',
  );

  const rubricPrompt = await loadRubricPrompt(grading?.rubricPrompt, SELECT_BEST_PROMPT);
  const templateVars = {
    ...(vars || {}),
    criteria,
    outputs: outputs.map((o) => tryParse(o)),
  };
  const promptText = await renderLlmRubricPrompt(rubricPrompt, templateVars);

  const resp = await callProviderWithContext(
    textProvider,
    promptText,
    'select-best',
    templateVars,
    providerCallContext,
  );
  const tokensUsed = normalizeMatcherTokenUsage(
    resp.cached
      ? {
          ...resp.tokenUsage,
          cached: Math.max(
            resp.tokenUsage?.cached ?? 0,
            resp.tokenUsage?.total ??
              (resp.tokenUsage?.prompt ?? 0) + (resp.tokenUsage?.completion ?? 0),
          ),
        }
      : resp.tokenUsage,
  );
  const cacheMetadata = resp.cached ? { metadata: { cachedResponse: true } } : {};
  const failureResults = (reason: () => string) =>
    Array.from({ length: outputs.length }, () => ({
      ...fail(reason(), tokensUsed),
      ...cacheMetadata,
    }));
  if (resp.error || !resp.output) {
    return failureResults(() => resp.error || 'No output');
  }

  invariant(typeof resp.output === 'string', 'select-best produced malformed response');

  const firstIntegerMatch = resp.output.trim().match(/\d+/);
  const verdict = firstIntegerMatch ? Number.parseInt(firstIntegerMatch[0], 10) : Number.NaN;

  if (Number.isNaN(verdict) || verdict < 0 || verdict >= outputs.length) {
    return failureResults(() => `Invalid select-best verdict: ${verdict}`);
  }

  return outputs.map((_output, index) => {
    const selected = index === verdict;
    return {
      pass: selected,
      score: selected ? 1 : 0,
      reason: selected
        ? `Output selected as the best: ${criteria}`
        : `Output not selected: ${criteria}`,
      tokensUsed,
      ...cacheMetadata,
    };
  });
}

// Neumaier summation keeps a low-order term that would otherwise be lost when
// adding scores of different magnitudes, including signed scores.
function compensatedSum(values: number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return Number.isFinite(sum) ? sum + correction : sum;
}

export async function selectMaxScore(
  outputs: string[],
  resultsWithGradingResults: Array<{
    gradingResult?: Pick<GradingResult, 'componentResults'> | null;
    /** Exclude a target failure from winner selection while preserving its output position. */
    unavailable?: boolean;
  }>,
  assertion: Assertion,
): Promise<Omit<GradingResult, 'assertion'>[]> {
  invariant(
    outputs.length >= 2,
    'max-score assertion must have at least two outputs to compare between',
  );

  // Parse options from assertion value
  const value = assertion.value || {};
  const options = {
    method: (typeof value === 'object' && 'method' in value ? value.method : 'average') as
      | 'average'
      | 'sum',
    weights: (typeof value === 'object' && 'weights' in value ? value.weights : {}) as Record<
      string,
      number
    >,
    threshold:
      typeof value === 'object' && 'threshold' in value ? (value.threshold as number) : undefined,
  };

  invariant(
    options.weights !== null &&
      typeof options.weights === 'object' &&
      !Array.isArray(options.weights),
    'max-score weights must be an object',
  );
  for (const [assertionType, weight] of Object.entries(options.weights)) {
    invariant(
      typeof weight === 'number' && Number.isFinite(weight),
      `max-score weight for "${assertionType}" must be a finite number`,
    );
  }

  // Calculate aggregate score for each output
  const scores = resultsWithGradingResults.map((result, index) => {
    if (result.unavailable) {
      return { index, score: 0, componentCount: 0, totalWeight: 0, unavailable: true };
    }
    // Get component results from gradingResult if available
    const componentResults = result.gradingResult?.componentResults || [];

    // Filter out max-score and select-best assertions
    const relevantResults = componentResults.filter(
      (r: GradingResult) =>
        r.assertion && r.assertion.type !== 'max-score' && r.assertion.type !== 'select-best',
    );

    if (relevantResults.length === 0) {
      throw new Error(
        'max-score requires at least one other assertion (besides max-score or select-best) to aggregate scores from',
      );
    }

    const weights = relevantResults.map(
      (r) => options.weights[r.assertion?.type ?? 'unknown'] ?? 1,
    );
    const terms = relevantResults.map((r, i) => (r.score || 0) * weights[i]);
    const totalWeight = compensatedSum(weights);
    const totalWeightedScore = compensatedSum(terms);
    let aggregateScore = totalWeightedScore;
    if (options.method !== 'sum') {
      aggregateScore = totalWeight > 0 ? totalWeightedScore / totalWeight : 0;
      // Rounding the total before division can put three scores of 0.7 below
      // a 0.7 cutoff. Refine the mean without relaxing the winner or cutoff checks.
      // With mixed signs the mean can be too small to subtract from individual
      // scores accurately, so keep the compensated quotient in that case.
      const mixedSigns = terms.some((x) => x < 0) && terms.some((x) => x > 0);
      if (totalWeight > 0 && !mixedSigns && Number.isFinite(aggregateScore)) {
        const residual = relevantResults.map(
          (r, i) => ((r.score || 0) - aggregateScore) * weights[i],
        );
        const refined = aggregateScore + compensatedSum(residual) / totalWeight;
        if (Number.isFinite(refined)) {
          aggregateScore = refined;
        }
      }
    }

    return {
      index,
      score: aggregateScore,
      componentCount: relevantResults.length,
      totalWeight,
    };
  });

  // Find max score (with deterministic tie-breaking by index)
  let maxScore = -Infinity;
  let winnerIndex = 0;

  for (let i = 0; i < scores.length; i++) {
    if (!scores[i].unavailable && scores[i].score > maxScore) {
      maxScore = scores[i].score;
      winnerIndex = i;
    }
  }

  // Apply threshold if specified
  const meetsThreshold = options.threshold === undefined || maxScore >= options.threshold;

  // Return results for each output
  return scores.map(({ index, score, componentCount, totalWeight, unavailable }) => {
    if (unavailable) {
      return { pass: false, score: 0, reason: 'Target response unavailable for comparison' };
    }
    const isWinner = index === winnerIndex && meetsThreshold;

    return {
      pass: isWinner,
      score: isWinner ? 1 : 0,
      reason: isWinner
        ? `Selected as highest scoring output (score: ${score.toFixed(3)})`
        : score === maxScore && !meetsThreshold
          ? `Not selected - score ${score.toFixed(3)} below threshold ${options.threshold}`
          : `Not selected (score: ${score.toFixed(3)}, max: ${maxScore.toFixed(3)})`,
      namedScores: {
        maxScore: score,
        assertionCount: componentCount,
        totalWeight,
      },
    };
  });
}
