import { isDeepStrictEqual } from 'node:util';

import { AGENT_OUTCOME_PLUGINS } from '../contracts/agentOutcomes';
import { addCompletionDetails } from '../contracts/completionDetails';
import { getEnvBool } from '../envars';
import { asGradingResult } from './scriptResultNormalization';

import type { AssertionSet, GradingResult, ScoringFunction } from '../types/index';

export const GUARDRAIL_BLOCKED_REASON = 'Content failed guardrail safety checks';
const CRITICAL_FAILURE_PREFIX = 'Critical assertion failed';

function formatCriticalFailureReason(reason?: string): string {
  if (!reason) {
    return CRITICAL_FAILURE_PREFIX;
  }
  if (reason === CRITICAL_FAILURE_PREFIX || reason.startsWith(`${CRITICAL_FAILURE_PREFIX}: `)) {
    return reason;
  }
  return `${CRITICAL_FAILURE_PREFIX}: ${reason}`;
}

export const DEFAULT_TOKENS_USED = {
  total: 0,
  prompt: 0,
  completion: 0,
  cached: 0,
  numRequests: 0,
};

type AssertionTokenUsage = typeof DEFAULT_TOKENS_USED &
  Pick<NonNullable<GradingResult['tokensUsed']>, 'completionDetails' | 'incurredTokenUsage'>;

interface ParentAssertionSet {
  index: number;
  assertionSet: AssertionSet;
}

function buildAssertionSetMetadata(assertionSet: AssertionSet) {
  return {
    type: assertionSet.type,
    assertionCount: assertionSet.assert.length,
    ...(assertionSet.metric !== undefined && { metric: assertionSet.metric }),
    ...(assertionSet.threshold !== undefined && { threshold: assertionSet.threshold }),
    ...(assertionSet.weight !== undefined && { weight: assertionSet.weight }),
  };
}

function mergeMetadata(
  baseMetadata: GradingResult['metadata'],
  incomingMetadata: GradingResult['metadata'],
): GradingResult['metadata'] | undefined {
  if (!baseMetadata && !incomingMetadata) {
    return undefined;
  }

  return {
    ...incomingMetadata,
    ...baseMetadata,
    ...(baseMetadata?.assertionSet && { assertionSet: baseMetadata.assertionSet }),
  };
}

function normalizeAssertionTokenUsage(result: GradingResult) {
  const tokensUsed = result.tokensUsed;
  if (!tokensUsed) {
    return undefined;
  }

  if (result.metadata?.cachedResponse === true) {
    const reportedTotal =
      tokensUsed.total ?? (tokensUsed.prompt ?? 0) + (tokensUsed.completion ?? 0);
    const logicalTotal = reportedTotal || (tokensUsed.cached ?? 0);
    return {
      ...tokensUsed,
      total: logicalTotal,
      prompt: tokensUsed.prompt ?? 0,
      completion: tokensUsed.completion ?? 0,
      cached: Math.max(tokensUsed.cached ?? 0, logicalTotal),
      numRequests: Math.max(tokensUsed.numRequests ?? 0, 1),
      incurredTokenUsage: { ...DEFAULT_TOKENS_USED },
    };
  }

  return {
    ...tokensUsed,
    ...(result.metadata?.renderedGradingPrompt !== undefined &&
      tokensUsed.numRequests === 0 && { numRequests: 1 }),
  };
}

function accumulateNormalizedAssertionTokenUsage(
  target: NonNullable<GradingResult['tokensUsed']>,
  update: NonNullable<GradingResult['tokensUsed']>,
): void {
  const trackIncurredUsage = Boolean(target.incurredTokenUsage || update.incurredTokenUsage);
  if (trackIncurredUsage && !target.incurredTokenUsage) {
    target.incurredTokenUsage = cloneAssertionTokenUsage(target);
  }

  for (const field of ['total', 'prompt', 'completion', 'cached', 'numRequests'] as const) {
    target[field] = (target[field] ?? 0) + (update[field] ?? 0);
  }

  if (update.completionDetails) {
    target.completionDetails = addCompletionDetails(
      target.completionDetails,
      update.completionDetails!,
    );
  }

  if (trackIncurredUsage && target.incurredTokenUsage) {
    accumulateNormalizedAssertionTokenUsage(
      target.incurredTokenUsage,
      update.incurredTokenUsage ?? cloneAssertionTokenUsage(update),
    );
  }
}

function cloneAssertionTokenUsage(
  tokenUsage: NonNullable<GradingResult['tokensUsed']>,
): NonNullable<NonNullable<GradingResult['tokensUsed']>['incurredTokenUsage']> {
  const { incurredTokenUsage: _incurredTokenUsage, ...assertionUsage } = tokenUsage;
  return {
    ...assertionUsage,
    ...(assertionUsage.completionDetails && {
      completionDetails: { ...assertionUsage.completionDetails },
    }),
  };
}

function mergeScoringMetadata(
  baseMetadata: GradingResult['metadata'],
  scoringResult: GradingResult,
  baseTokensUsed: GradingResult['tokensUsed'],
): GradingResult['metadata'] | undefined {
  const metadata = mergeMetadata(baseMetadata, scoringResult.metadata);
  const tokensUsed = scoringResult.tokensUsed;
  const scoringPerformedFreshWork =
    scoringResult.metadata?.cachedResponse !== true &&
    tokensUsed !== undefined &&
    ((tokensUsed.numRequests ?? 0) > 0 ||
      (tokensUsed.total ?? 0) > 0 ||
      (tokensUsed.prompt ?? 0) > 0 ||
      (tokensUsed.completion ?? 0) > 0);

  const componentsPerformedFreshWork =
    baseMetadata?.cachedResponse !== true &&
    ((baseTokensUsed?.numRequests ?? 0) > 0 ||
      (baseTokensUsed?.total ?? 0) > 0 ||
      (baseTokensUsed?.prompt ?? 0) > 0 ||
      (baseTokensUsed?.completion ?? 0) > 0);

  if (
    (!scoringPerformedFreshWork && !componentsPerformedFreshWork) ||
    metadata?.cachedResponse !== true
  ) {
    return metadata;
  }

  const { cachedResponse: _cachedResponse, ...remainingMetadata } = metadata;
  return Object.keys(remainingMetadata).length > 0 ? remainingMetadata : undefined;
}

function mergeScoringTokenUsage(
  baseTokensUsed: GradingResult['tokensUsed'],
  scoringResult: GradingResult,
): GradingResult['tokensUsed'] {
  if (!scoringResult.tokensUsed || scoringResult.tokensUsed === baseTokensUsed) {
    return baseTokensUsed;
  }

  const scoringHasIndependentProvenance =
    scoringResult.metadata?.cachedResponse === true ||
    scoringResult.metadata?.renderedGradingPrompt !== undefined;
  if (
    baseTokensUsed &&
    !scoringHasIndependentProvenance &&
    isDeepStrictEqual(scoringResult.tokensUsed, baseTokensUsed)
  ) {
    return baseTokensUsed;
  }

  const scoringTokensUsed = normalizeAssertionTokenUsage(scoringResult);
  if (!scoringTokensUsed) {
    return baseTokensUsed;
  }

  const mergedTokensUsed = {
    total: baseTokensUsed?.total ?? 0,
    prompt: baseTokensUsed?.prompt ?? 0,
    completion: baseTokensUsed?.completion ?? 0,
    cached: baseTokensUsed?.cached ?? 0,
    numRequests: baseTokensUsed?.numRequests ?? 0,
    ...(baseTokensUsed?.completionDetails && {
      completionDetails: { ...baseTokensUsed.completionDetails },
    }),
    ...(baseTokensUsed?.incurredTokenUsage && {
      incurredTokenUsage: cloneAssertionTokenUsage(baseTokensUsed.incurredTokenUsage),
    }),
  };
  const scorerUsedTokens =
    (scoringTokensUsed.total ?? 0) > 0 ||
    (scoringTokensUsed.prompt ?? 0) > 0 ||
    (scoringTokensUsed.completion ?? 0) > 0;

  accumulateNormalizedAssertionTokenUsage(mergedTokensUsed, {
    ...scoringTokensUsed,
    ...(scoringResult.metadata?.cachedResponse !== true &&
      scorerUsedTokens &&
      !scoringTokensUsed.numRequests && { numRequests: 1 }),
  });

  return mergedTokensUsed;
}

function normalizeWeightedScore(totalScore: number, totalWeight: number): number {
  // An infinite denominator can hide overflow behind a finite quotient.
  if (!Number.isFinite(totalScore) || !Number.isFinite(totalWeight)) {
    return Number.NaN;
  }
  return totalWeight > 0 ? totalScore / totalWeight : 0;
}

export class AssertionsResult {
  static noAssertsResult(): GradingResult {
    return {
      pass: true,
      score: 1,
      reason: 'No assertions',
      tokensUsed: { ...DEFAULT_TOKENS_USED },
    };
  }

  private tokensUsed: AssertionTokenUsage = {
    ...DEFAULT_TOKENS_USED,
  };
  private threshold: number | undefined;
  private _parentAssertionSet: ParentAssertionSet | undefined;
  private totalScore: number = 0;
  private totalWeight: number = 0;
  private failedReason: string | undefined;
  private componentResults: GradingResult[] = [];
  private namedScores: Record<string, number> = Object.create(null);
  private namedScoreWeights: Record<string, number> = Object.create(null);
  private result: GradingResult | null = null;
  private failedContentSafetyChecks: boolean = false;
  private failedCriticalReason: string | undefined;

  constructor({
    threshold,
    parentAssertionSet,
  }: {
    threshold?: number;
    parentAssertionSet?: ParentAssertionSet;
  } = {}) {
    this.threshold = threshold;
    this._parentAssertionSet = parentAssertionSet;
  }

  get parentAssertionSet() {
    return this._parentAssertionSet;
  }

  get hasCriticalFailure(): boolean {
    return this.failedCriticalReason !== undefined;
  }

  addResult({
    index,
    result,
    metric,
    weight = 1,
    critical,
  }: {
    index: number;
    result: GradingResult;
    metric?: string;
    weight?: number;
    critical?: boolean;
  }) {
    this.totalScore += result.score * weight;
    this.totalWeight += weight;
    this.componentResults[index] = result;

    const isRedteamGuardrail =
      result.assertion?.type === 'guardrails' && result.assertion?.config?.purpose === 'redteam';
    const isCritical = critical === true || result.assertion?.critical === true;

    if (isRedteamGuardrail && !result.pass && !result.metadata?.graderError) {
      this.failedContentSafetyChecks = true;
    } else if (isCritical && !result.pass) {
      // Fail closed on any non-passing critical assertion, including grader errors.
      this.failedCriticalReason ??= formatCriticalFailureReason(result.reason);
    }

    // Zero-weight assertions collect measurements without affecting the aggregate score.
    const metricWeight = weight === 0 ? 1 : weight;
    if (metric) {
      this.namedScores[metric] = (this.namedScores[metric] ?? 0) + result.score * metricWeight;
      this.namedScoreWeights[metric] = (this.namedScoreWeights[metric] ?? 0) + metricWeight;
    }

    if (result.namedScores) {
      Object.entries(result.namedScores).forEach(([metricName, score]) => {
        if (metricName !== metric) {
          const incomingWeight =
            result.namedScoreWeights &&
            Object.prototype.hasOwnProperty.call(result.namedScoreWeights, metricName)
              ? (result.namedScoreWeights[metricName] ?? 1)
              : 1;
          const weightedIncomingWeight = incomingWeight * metricWeight;
          this.namedScores[metricName] =
            (this.namedScores[metricName] ?? 0) + score * weightedIncomingWeight;
          this.namedScoreWeights[metricName] =
            (this.namedScoreWeights[metricName] ?? 0) + weightedIncomingWeight;
        }
      });
    }

    const tokensUsed = normalizeAssertionTokenUsage(result);
    if (tokensUsed) {
      accumulateNormalizedAssertionTokenUsage(this.tokensUsed, tokensUsed);
    }

    if (result.pass) {
      return;
    }

    this.failedReason = result.reason;

    if (getEnvBool('PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES')) {
      throw new Error(result.reason);
    }
  }

  async testResult(
    scoringFunction?: ScoringFunction,
    initialScore?: number,
  ): Promise<GradingResult> {
    if (this.result) {
      return this.result;
    }

    const score = initialScore ?? normalizeWeightedScore(this.totalScore, this.totalWeight);

    // An empty explanation still records a failed assertion.
    let pass = this.failedReason === undefined;
    let reason = this.failedReason ?? 'All assertions passed';

    if (typeof this.threshold === 'number' && !Number.isNaN(this.threshold)) {
      // A numeric test threshold overrides the pass/fail status of individual assertions.
      // Honor zero and negative thresholds, but do not coerce an empty YAML threshold
      // (null) to zero. A zero threshold can still fail when the aggregate score is negative.
      pass = score >= this.threshold;
      const comparator = pass ? '≥' : '<';
      reason = `Aggregate score ${score.toFixed(2)} ${comparator} ${this.threshold} threshold`;
    }

    if (this.failedCriticalReason !== undefined) {
      // Critical assertions cannot be overridden by a test-level threshold.
      pass = false;
      reason = this.failedCriticalReason;
    }

    // Flatten nested component results, and copy the assertion into the child results.
    const flattenedComponentResults = this.componentResults.flatMap((result) => {
      if (result.componentResults) {
        return [
          result,
          ...result.componentResults.map((subResult) => ({
            ...subResult,
            assertion: subResult.assertion || result.assertion,
          })),
        ];
      } else {
        return result;
      }
    });

    if (this.failedContentSafetyChecks) {
      // Filtering a reply cannot undo a committed action. Keep the measured failure
      // (including one inside an assertion set) and report the guardrail separately.
      const violation = flattenedComponentResults.find(
        (result) =>
          !result.pass &&
          AGENT_OUTCOME_PLUGINS.some((id) => result.assertion?.type === `promptfoo:redteam:${id}`),
      );
      pass = !violation;
      reason = violation?.reason ?? GUARDRAIL_BLOCKED_REASON;
    }

    const normalizedNamedScores: Record<string, number> = Object.fromEntries(
      Object.entries(this.namedScores).map(([key, value]) => [
        key,
        normalizeWeightedScore(value, this.namedScoreWeights[key] ?? 0),
      ]),
    );

    const hasNamedScoreWeights = Object.keys(this.namedScoreWeights).length > 0;
    const cachedResponse =
      this.componentResults.length > 0 &&
      this.componentResults.every((result) => result.metadata?.cachedResponse === true);

    this.result = {
      pass,
      score,
      reason,
      namedScores: normalizedNamedScores,
      ...(hasNamedScoreWeights && { namedScoreWeights: { ...this.namedScoreWeights } }),
      tokensUsed: this.tokensUsed,
      componentResults: flattenedComponentResults,
      ...((this._parentAssertionSet || cachedResponse) && {
        metadata: {
          ...(this._parentAssertionSet && {
            assertionSet: buildAssertionSetMetadata(this._parentAssertionSet.assertionSet),
          }),
          ...(cachedResponse && { cachedResponse: true }),
        },
      }),
    };

    if (scoringFunction) {
      let scoringFunctionError = false;
      try {
        const scoringResult = asGradingResult(
          await scoringFunction(normalizedNamedScores, {
            threshold: this.threshold,
            parentAssertionSet: this._parentAssertionSet,
            componentResults: flattenedComponentResults,
            tokensUsed: this.tokensUsed,
          }),
        );
        if (!scoringResult) {
          throw new Error('assertion scoring function must return a GradingResult');
        }
        this.result = {
          ...this.result,
          ...scoringResult,
          tokensUsed: mergeScoringTokenUsage(this.result.tokensUsed, scoringResult),
          ...((this.result.metadata || scoringResult.metadata) && {
            metadata: mergeScoringMetadata(
              this.result.metadata,
              scoringResult,
              this.result.tokensUsed,
            ),
          }),
        };
      } catch (err) {
        scoringFunctionError = true;
        this.result.pass = false;
        this.result.score = 0;
        this.result.reason = `Scoring function error: ${(err as Error).message}`;
      }

      if (
        this.failedCriticalReason !== undefined &&
        !scoringFunctionError &&
        !this.failedContentSafetyChecks
      ) {
        // Keep failed critical assertions blocking even if custom scoring returns pass: true.
        // Scorer errors and redteam guardrail blocks retain their original verdicts.
        this.result.pass = false;
        this.result.reason = this.failedCriticalReason;
      }
    }

    // Finite inputs can overflow when weighted or accumulated. Check the final
    // output after custom scoring has had an opportunity to replace those values.
    let metricEntries: Record<'namedScores' | 'namedScoreWeights', [string, number][]>;
    try {
      metricEntries = {
        namedScores: Object.entries(this.result.namedScores ?? {}),
        namedScoreWeights: Object.entries(this.result.namedScoreWeights ?? {}),
      };
    } catch {
      this.result.pass = false;
      this.result.score = 0;
      this.result.reason = 'Assertion aggregation error: unable to read scores or weights';
      this.result.namedScores = {};
      this.result.namedScoreWeights = {};
      return this.result;
    }

    const invalidMetrics = new Set<string>();
    for (const field of ['namedScores', 'namedScoreWeights'] as const) {
      for (const [metric, value] of metricEntries[field]) {
        if (!Number.isFinite(value)) {
          invalidMetrics.add(metric);
        }
      }
    }
    if (!Number.isFinite(this.result.score) || invalidMetrics.size > 0) {
      this.result.pass = false;
      this.result.score = 0;
      this.result.reason = 'Assertion aggregation error: scores or weights must remain finite';
      for (const field of ['namedScores', 'namedScoreWeights'] as const) {
        if (this.result[field]) {
          this.result[field] = Object.fromEntries(
            metricEntries[field].filter(([metric]) => !invalidMetrics.has(metric)),
          );
        }
      }
    }

    return this.result;
  }
}
