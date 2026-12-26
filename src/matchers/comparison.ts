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

export async function selectMaxScore(
  targets: Array<{
    gradingResult?: Pick<GradingResult, 'componentResults'> | null;
    /** Exclude a target failure from winner selection while preserving its output position. */
    unavailable?: boolean;
  }>,
  assertion: Assertion,
): Promise<Omit<GradingResult, 'assertion'>[]> {
  invariant(
    targets.length >= 2,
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

  const scores = targets.map((result) => {
    if (result.unavailable) {
      return null;
    }

    // Comparison assertions depend on this ranking and cannot contribute to it.
    const components = result.gradingResult?.componentResults?.filter(
      ({ assertion }) =>
        assertion && assertion.type !== 'max-score' && assertion.type !== 'select-best',
    );
    if (!components?.length) {
      throw new Error(
        'max-score requires at least one other assertion (besides max-score or select-best) to aggregate scores from',
      );
    }

    let totalWeightedScore = 0;
    let totalWeight = 0;
    for (const component of components) {
      const weight = options.weights[component.assertion?.type || 'unknown'] ?? 1;
      totalWeightedScore += (component.score || 0) * weight;
      totalWeight += weight;
    }

    let score = totalWeightedScore;
    if (options.method !== 'sum') {
      score = totalWeight > 0 ? totalWeightedScore / totalWeight : 0;
    }

    return { maxScore: score, assertionCount: components.length, totalWeight };
  });

  // Find max score (with deterministic tie-breaking by index)
  let maxScore = -Infinity;
  let winnerIndex = 0;

  for (let i = 0; i < scores.length; i++) {
    const candidate = scores[i];
    if (candidate && candidate.maxScore > maxScore) {
      maxScore = candidate.maxScore;
      winnerIndex = i;
    }
  }

  // Apply threshold if specified
  const meetsThreshold = options.threshold === undefined || maxScore >= options.threshold;

  // Return results for each output
  return scores.map((namedScores, index) => {
    if (!namedScores) {
      return { pass: false, score: 0, reason: 'Target response unavailable for comparison' };
    }
    const score = namedScores.maxScore;
    const isWinner = index === winnerIndex && meetsThreshold;

    return {
      pass: isWinner,
      score: isWinner ? 1 : 0,
      reason: isWinner
        ? `Selected as highest scoring output (score: ${score.toFixed(3)})`
        : score === maxScore && !meetsThreshold
          ? `Not selected - score ${score.toFixed(3)} below threshold ${options.threshold}`
          : `Not selected (score: ${score.toFixed(3)}, max: ${maxScore.toFixed(3)})`,
      namedScores,
    };
  });
}
