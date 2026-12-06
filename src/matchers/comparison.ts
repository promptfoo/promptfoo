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

  // The prompt asks for a single integer, but graders routinely explain the choice first
  // ("Text 0 is too long and text 1 is vague, so the best fit is 2."). The FIRST integer in
  // such a reply is the reasoning, not the verdict, so a bare `/\d+/` scan silently selected
  // the wrong output. The verdict concludes the reply, so read the integer it ends with —
  // trailing punctuation allowed, and an optional `Best:`/`Answer:` label before it.
  //
  // A reply that names its verdict after a label but keeps talking ("Best: 2 (better than 0
  // and 1).") is ambiguous: the integer it ends with is then a comparison index, not the
  // verdict, and accepting it would silently select the wrong output. So a labelled verdict
  // must BE the terminal one — otherwise the reply yields NaN and fails loudly below. Two
  // simple patterns rather than one with quantifiers on both sides of the optional colon:
  // that form backtracks quadratically on a long whitespace run ("Best" + 64 KiB of spaces
  // takes seconds), while each pattern here has a single quantifier before its literal.
  const reply = resp.output.trim();
  const labelledVerdict = /\b(?:best|answer)\s*:\s*(\d+)/i.exec(reply);
  const terminalMatch = /(\d+)\W*$/.exec(reply);
  const verdict =
    labelledVerdict && (!terminalMatch || labelledVerdict[1] !== terminalMatch[1])
      ? Number.NaN
      : terminalMatch
        ? Number.parseInt(terminalMatch[1], 10)
        : Number.NaN;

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

    // Calculate weighted scores for each assertion
    let totalWeightedScore = 0;
    let totalWeight = 0;

    relevantResults.forEach((componentResult: GradingResult) => {
      const assertionType = componentResult.assertion?.type || 'unknown';
      const weight =
        options.weights[assertionType] === undefined ? 1.0 : options.weights[assertionType]; // Default weight is 1

      const score = componentResult.score || 0;
      totalWeightedScore += score * weight;
      totalWeight += weight;
    });

    // Calculate aggregate score based on method
    let aggregateScore: number;
    if (options.method === 'sum') {
      aggregateScore = totalWeightedScore;
    } else {
      // Average method (default)
      aggregateScore = totalWeight > 0 ? totalWeightedScore / totalWeight : 0;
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
