import { isDeepStrictEqual } from 'node:util';

import { addCompletionDetails } from '../contracts/completionDetails';
import { getEnvBool } from '../envars';
import { asGradingResult } from './scriptResultNormalization';

import type { AssertionSet, GradingResult, ScoringFunction } from '../types/index';

export const GUARDRAIL_BLOCKED_REASON = 'Content failed guardrail safety checks';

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

// Flattened copies this module creates, mapped to the entry each copy
// stands for. Flattening can nest: an assert-set result already holds
// a copy of a grader child, and the outer flattening copies that copy
// again. Following the chain resolves every copy to the original
// evaluation, so copy roles survive a scorer removing the wrapper
// that held the immediate parent. Weak keys keep the registry from
// retaining results.
const flattenedCopyOriginals = new WeakMap<GradingResult, GradingResult>();

function canonicalFlattenedEntry(entry: GradingResult): GradingResult {
  let current = entry;
  const seen = new Set<GradingResult>();
  let original = flattenedCopyOriginals.get(current);
  while (original && !seen.has(current)) {
    seen.add(current);
    current = original;
    original = flattenedCopyOriginals.get(current);
  }
  return current;
}

// Snapshot of every nested component list reachable from the flattened
// entries, taken before a scoring function runs. A scorer can leave
// every root entry in place and still change what summaries should
// count by appending to, or removing from, a group's own list; quota
// inference from the mutated group would then assume a flattened copy
// was emitted for a child the scorer added. Comparing each list after
// the scorer runs detects that change so copy roles can be recorded
// explicitly instead.
function snapshotNestedComponentLists(
  roots: GradingResult[],
): Map<GradingResult, GradingResult[] | undefined> {
  const snapshot = new Map<GradingResult, GradingResult[] | undefined>();
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!node || typeof node !== 'object' || snapshot.has(node)) {
      continue;
    }
    const children = Array.isArray(node.componentResults) ? node.componentResults : undefined;
    snapshot.set(node, children ? [...children] : undefined);
    if (children) {
      stack.push(...children);
    }
  }
  return snapshot;
}

function nestedComponentListsChanged(
  snapshot: Map<GradingResult, GradingResult[] | undefined>,
): boolean {
  for (const [node, before] of snapshot) {
    const after = Array.isArray(node.componentResults) ? node.componentResults : undefined;
    if (!before || !after) {
      if (before !== after) {
        return true;
      }
      continue;
    }
    if (
      after.length !== before.length ||
      after.some((component, index) => component !== before[index])
    ) {
      return true;
    }
  }
  return false;
}

function recordRetainedOccurrences(
  root: GradingResult,
  rootIndex: number,
  flattenedCopyOrigins: Map<GradingResult, { parent: GradingResult; original: GradingResult }>,
  occurrenceRoots: Map<GradingResult, Set<number>>,
  expandedUnder: Map<GradingResult, Set<number>>,
): void {
  if (!root || typeof root !== 'object') {
    return;
  }
  const stack: { node: GradingResult; recordSelf: boolean }[] = [
    { node: root, recordSelf: !flattenedCopyOrigins.has(root) },
  ];
  while (stack.length > 0) {
    const { node, recordSelf } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    if (recordSelf) {
      const canonical = canonicalFlattenedEntry(node);
      let roots = occurrenceRoots.get(canonical);
      if (!roots) {
        roots = new Set();
        occurrenceRoots.set(canonical, roots);
      }
      if (roots.size < 2) {
        roots.add(rootIndex);
      }
    }
    let expanded = expandedUnder.get(node);
    if (!expanded) {
      expanded = new Set();
      expandedUnder.set(node, expanded);
    }
    if (expanded.has(rootIndex) || expanded.size >= 2) {
      continue;
    }
    expanded.add(rootIndex);
    if (Array.isArray(node.componentResults)) {
      for (const child of node.componentResults) {
        stack.push({ node: child, recordSelf: true });
      }
    }
  }
}

// Which retained root entries each evaluation occurs inside, by
// canonical identity. A root entry that is itself a flattened copy
// does not count as an occurrence of the evaluation it stands for;
// only its nested entries do. Two root indexes per evaluation are
// enough to tell whether one occurs outside a given entry, and a
// shared subtree needs expanding under at most two root entries, so
// the walk stays linear in the distinct entries.
function retainedCopyEntryIndexes(
  scoringComponents: GradingResult[],
  flattenedCopyOrigins: Map<GradingResult, { parent: GradingResult; original: GradingResult }>,
): number[] {
  const occurrenceRoots = new Map<GradingResult, Set<number>>();
  const expandedUnder = new Map<GradingResult, Set<number>>();
  scoringComponents.forEach((root, rootIndex) => {
    recordRetainedOccurrences(
      root,
      rootIndex,
      flattenedCopyOrigins,
      occurrenceRoots,
      expandedUnder,
    );
  });
  const copyEntryIndexes = scoringComponents.flatMap((component, index) => {
    if (!component || typeof component !== 'object' || !flattenedCopyOrigins.has(component)) {
      return [];
    }
    const roots = occurrenceRoots.get(canonicalFlattenedEntry(component));
    return roots && [...roots].some((rootIndex) => rootIndex !== index) ? [index] : [];
  });
  return copyEntryIndexes;
}

// Provenance of the component list a scoring function leaves behind.
// A returned list of its own entries is raw and holds no flattened
// copies. A list built from the flattened entries may still differ
// from the flattened one, by filtering, reordering, or extension, in
// a returned copy or by in-place mutation with no list returned, and
// a nested component list may differ even when the root list does
// not; then the roles of its entries are recorded by index,
// scorer-added entries as genuine evaluations and retained flattened
// copies as the only entries summaries may skip. Inferring copies
// from the retained groups instead would consume an independent
// identical sibling when the scorer filtered the copy itself out. A
// retained copy counts as a copy only while the evaluation it stands
// for still occurs inside another retained entry, resolved through
// surviving aliases: removing an assert-set wrapper leaves the grader
// group copy holding the classifier, so the classifier copy beside it
// is still a copy, while a copy whose group and original the scorer
// removed is the only occurrence left and counts as genuine.
// Identity is the only provenance signal available here: a list of
// clones of the flattened entries reads as raw and its copies count
// again.
function scoringComponentProvenance(
  scoringResult: GradingResult,
  flattenedComponentResults: GradingResult[],
  flattenedSnapshot: GradingResult[],
  flattenedEntries: Set<GradingResult>,
  flattenedCopyOrigins: Map<GradingResult, { parent: GradingResult; original: GradingResult }>,
  nestedSnapshot: Map<GradingResult, GradingResult[] | undefined>,
): {
  rawComponentList: boolean;
  changedComponentList: boolean;
  rawEntryIndexes: number[];
  copyEntryIndexes: number[];
} {
  const scoringComponents =
    'componentResults' in scoringResult
      ? scoringResult.componentResults
      : flattenedComponentResults;
  if (!Array.isArray(scoringComponents)) {
    return {
      rawComponentList: false,
      changedComponentList: false,
      rawEntryIndexes: [],
      copyEntryIndexes: [],
    };
  }
  const rawEntryIndexes = scoringComponents.flatMap((component, index) =>
    flattenedEntries.has(component) ? [] : [index],
  );
  const rawComponentList =
    scoringComponents.length > 0 && rawEntryIndexes.length === scoringComponents.length;
  const changedComponentList =
    !rawComponentList &&
    (scoringComponents.length !== flattenedSnapshot.length ||
      scoringComponents.some((component, index) => component !== flattenedSnapshot[index]) ||
      nestedComponentListsChanged(nestedSnapshot));
  if (!changedComponentList) {
    return { rawComponentList, changedComponentList, rawEntryIndexes, copyEntryIndexes: [] };
  }
  const copyEntryIndexes = retainedCopyEntryIndexes(scoringComponents, flattenedCopyOrigins);
  return { rawComponentList, changedComponentList, rawEntryIndexes, copyEntryIndexes };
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

  addResult({
    index,
    result,
    metric,
    weight = 1,
  }: {
    index: number;
    result: GradingResult;
    metric?: string;
    weight?: number;
  }) {
    this.totalScore += result.score * weight;
    this.totalWeight += weight;
    this.componentResults[index] = result;

    const isRedteamGuardrail =
      result.assertion?.type === 'guardrails' && result.assertion?.config?.purpose === 'redteam';

    if (isRedteamGuardrail && !result.pass) {
      this.failedContentSafetyChecks = true;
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

  async testResult(scoringFunction?: ScoringFunction): Promise<GradingResult> {
    if (this.result) {
      return this.result;
    }

    const score = normalizeWeightedScore(this.totalScore, this.totalWeight);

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

    if (this.failedContentSafetyChecks) {
      pass = true;
      reason = GUARDRAIL_BLOCKED_REASON;
    }

    // Flatten nested component results, and copy the assertion into the child results.
    // Remember which flattened entries are copies, and of which child of
    // which retained group, so a scoring function that changes the list
    // can have the surviving copy roles recorded exactly.
    const flattenedCopyOrigins = new Map<
      GradingResult,
      { parent: GradingResult; original: GradingResult }
    >();
    const flattenedComponentResults = this.componentResults.flatMap((result) => {
      if (result.componentResults) {
        return [
          result,
          ...result.componentResults.map((subResult) => {
            const copy = {
              ...subResult,
              assertion: subResult.assertion || result.assertion,
            };
            flattenedCopyOrigins.set(copy, { parent: result, original: subResult });
            flattenedCopyOriginals.set(copy, subResult);
            return copy;
          }),
        ];
      } else {
        return result;
      }
    });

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
      // Snapshot the flattened entries before the scorer runs: it
      // receives that list, and entries it adds in place are new ones,
      // not flattened copies.
      const flattenedEntries = new Set<GradingResult>(flattenedComponentResults);
      const flattenedSnapshot = [...flattenedComponentResults];
      const nestedSnapshot = snapshotNestedComponentLists(flattenedComponentResults);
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
        // Record the provenance of the list the scorer leaves behind,
        // so summaries that deduplicate flattened copies neither apply
        // copy quotas to a raw list nor consume a genuine sibling.
        const { rawComponentList, changedComponentList, rawEntryIndexes, copyEntryIndexes } =
          scoringComponentProvenance(
            scoringResult,
            flattenedComponentResults,
            flattenedSnapshot,
            flattenedEntries,
            flattenedCopyOrigins,
            nestedSnapshot,
          );
        // The markers are provenance this method records, never values
        // the scoring function supplies.
        const {
          componentResultsFlattened: _suppliedMarker,
          componentResultsRawEntries: _suppliedRawEntries,
          componentResultsCopyEntries: _suppliedCopyEntries,
          ...mergedMetadata
        } = mergeScoringMetadata(this.result.metadata, scoringResult, this.result.tokensUsed) ?? {};
        const hasProvenance = rawComponentList || changedComponentList;
        this.result = {
          ...this.result,
          ...scoringResult,
          tokensUsed: mergeScoringTokenUsage(this.result.tokensUsed, scoringResult),
          ...((this.result.metadata || scoringResult.metadata || hasProvenance) && {
            metadata:
              Object.keys(mergedMetadata).length > 0 || hasProvenance
                ? {
                    ...mergedMetadata,
                    ...(rawComponentList && { componentResultsFlattened: false }),
                    ...(changedComponentList && {
                      componentResultsCopyEntries: copyEntryIndexes,
                      ...(rawEntryIndexes.length > 0 && {
                        componentResultsRawEntries: rawEntryIndexes,
                      }),
                    }),
                  }
                : undefined,
          }),
        };
      } catch (err) {
        this.result.pass = false;
        this.result.score = 0;
        this.result.reason = `Scoring function error: ${(err as Error).message}`;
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
