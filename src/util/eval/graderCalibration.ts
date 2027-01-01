// Confusion matrix and calibration summary over an eval's `classifier`
// assertions. Structurally typed, like repeatStability, so this module does
// not add another dependency on the result contracts solely for projections.
//
// A classifier assertion's grading provider returns a full score
// distribution for each class, but the grading result historically kept
// only the expected class's score. The matcher now retains the distribution
// in grading result metadata (`metadata.classification`); without it the
// classifier's predicted class is unrecoverable and no confusion matrix or
// calibration quantity can be computed from stored results. Assertions
// graded before that retention, and grader failures, which return no
// distribution, are counted as excluded rather than silently dropped.
// A retained map counts as a distribution only when its scores sum to 1
// within the tolerance the repo's own decision providers apply (see the
// constant below): the per label sigmoid scores of a multi label model,
// and any other score map that does not sum to 1, are not probability
// distributions, so assertions carrying them are counted as excluded
// instead of being scored as if the scores were probabilities.

export const GRADER_CALIBRATION_BIN_COUNT = 10;

// The confusion matrix is materialized dense, filled with zeros over
// every label, only up to this many labels. Past it the matrix is
// sparse, holding only observed cells with a missing cell reading
// as zero: a dense matrix is quadratic in the label count, so an
// eval with thousands of distinct singleton labels would expand a
// small result set into a summary orders of magnitude larger, and
// the summary is computed on ordinary export paths.
const GRADER_CALIBRATION_DENSE_LABEL_LIMIT = 128;

// A retained score map is treated as a probability distribution only when
// its scores sum to 1 within this tolerance: the same bound the OpenAI
// decisions provider applies before accepting a score map as a
// distribution (DISTRIBUTION_TOLERANCE, src/providers/openai/decisions.ts).
const DISTRIBUTION_SUM_TOLERANCE = 0.01 + 1e-12;

interface GraderCalibrationBin {
  index: number;
  lower: number;
  upper: number;
  count: number;
  meanConfidence?: number;
  accuracy?: number;
}

interface GraderCalibrationClassStats {
  label: string;
  support: number;
  predicted: number;
  truePositives: number;
  precision?: number;
  recall?: number;
  f1?: number;
}

interface GraderCalibrationSummary {
  scoredAssertions: number;
  excludedAssertions: number;
  labels: string[];
  confusionMatrix: Record<string, Record<string, number>>;
  perClass: GraderCalibrationClassStats[];
  accuracy: number;
  brierScore: number;
  expectedCalibrationError: number;
  bins: GraderCalibrationBin[];
}

interface GraderCalibrationGradingResult {
  assertion?: { type?: string; value?: unknown };
  metadata?: {
    classification?: Record<string, number> | null;
    renderedAssertionValue?: string;
    // Set by AssertionsResult.testResult() on an assert-set result: the
    // marker that its component list was flattened by aggregation, as
    // opposed to a raw list a custom grader returned.
    assertionSet?: unknown;
    // False only when a custom scoring function replaced the root
    // component list with a raw list of its own (see GradingResult).
    componentResultsFlattened?: unknown;
    // Indexes of scorer-added entries in a mixed root list (see
    // GradingResult); those entries never take copy quotas.
    componentResultsRawEntries?: unknown;
    // Indexes of retained flattened copies in a root list a scorer
    // changed (see GradingResult); exactly those entries are skipped,
    // with no copy quotas inferred from the retained groups.
    componentResultsCopyEntries?: unknown;
    // The same recorded copy roles for nested lists inside the root
    // list, keyed by the holding entry's index path from the root
    // list (see GradingResult).
    componentResultsNestedCopyEntries?: unknown;
    // True only when a custom scoring function selected an existing
    // component as the aggregate verdict, copying its assertion and
    // classification onto the root while retaining the component
    // itself in the list (see GradingResult).
    promotedComponentResult?: unknown;
    promotedComponentChildContext?: unknown;
    promotedComponentPath?: unknown;
  } | null;
  componentResults?: GraderCalibrationGradingResult[] | null;
  pass?: boolean;
  score?: number;
  reason?: string;
  tokensUsed?: unknown;
  namedScores?: Record<string, number> | null;
}

// Deterministic serialization for content comparison: object keys are
// sorted so the result does not depend on property order, which object
// spreads and JSON round-trips do not guarantee. Cycles (which JSON
// storage would reject anyway) serialize as a marker instead of recursing.
// The traversal is iterative, so the key stays lossless at any depth:
// a recursive serializer capped the depth with a marker, and two
// subtrees differing only below that cap then shared a key, which made
// a canonical branch look like a flattened copy of its own child.
function stableStringify(value: unknown): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  type Task =
    | { kind: 'value'; value: unknown }
    | { kind: 'text'; text: string }
    | { kind: 'exit'; object: object };
  const stack: Task[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const task = stack.pop()!;
    if (task.kind === 'text') {
      parts.push(task.text);
      continue;
    }
    if (task.kind === 'exit') {
      seen.delete(task.object);
      continue;
    }
    const current = task.value;
    if (current === undefined) {
      parts.push('undefined');
      continue;
    }
    if (current === null || typeof current !== 'object') {
      parts.push(JSON.stringify(current) ?? 'undefined');
      continue;
    }
    if (seen.has(current)) {
      parts.push('"[Circular]"');
      continue;
    }
    seen.add(current);
    if (Array.isArray(current)) {
      stack.push({ kind: 'exit', object: current });
      stack.push({ kind: 'text', text: ']' });
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: current[i] });
        if (i > 0) {
          stack.push({ kind: 'text', text: ',' });
        }
      }
      stack.push({ kind: 'text', text: '[' });
      continue;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    stack.push({ kind: 'exit', object: current });
    stack.push({ kind: 'text', text: '}' });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      stack.push({ kind: 'value', value: record[key] });
      stack.push({ kind: 'text', text: `${JSON.stringify(key)}:` });
      if (i > 0) {
        stack.push({ kind: 'text', text: ',' });
      }
    }
    stack.push({ kind: 'text', text: '{' });
  }
  return parts.join('');
}

// The calibration identity of an assertion: its type and value
// only, with the value read as JSON serialization leaves it.
// Provider, transform, config, rubric, weight, and threshold
// configuration never change which observation a component
// records, and a callable in any of them is dropped when a
// scorer returns its list through JSON while the retained
// component still holds it: keying on the whole assertion made
// that serialized alias read as a different observation from
// the component it duplicates, so a promoted root scored
// beside its retained component live and only merged with it
// after a reload. A function value is likewise absent after
// serialization, and function properties inside an object
// value are dropped exactly as JSON drops them. The traversal
// is iterative, like stableStringify, so a deeply nested saved
// value cannot overflow the stack, and a value that cannot be
// read falls back to its type instead of throwing.
function calibrationAssertionKey(
  assertion: GraderCalibrationGradingResult['assertion'],
): string | undefined {
  if (!assertion || typeof assertion !== 'object') {
    return undefined;
  }
  let valueKey: string;
  try {
    valueKey = calibrationAssertionValueKey(assertion.value);
  } catch {
    valueKey = typeof assertion.value;
  }
  return stableStringify({ type: assertion.type ?? null, value: valueKey });
}

function calibrationAssertionValueKey(value: unknown): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'undefined';
  }
  const parts: string[] = [];
  const seen = new Set<object>();
  type Task =
    | { kind: 'value'; value: unknown; arrayEntry?: boolean; skipToJSON?: boolean }
    | { kind: 'text'; text: string }
    | { kind: 'exit'; object: object };
  // toJSON results, resolved once per object: the property
  // filter below reads a result to decide whether JSON would
  // drop that property, and the value task then keys the
  // same result instead of calling the method again.
  const toJSONResults = new Map<object, unknown>();
  const resolveToJSON = (object: object): unknown => {
    if (!toJSONResults.has(object)) {
      const toJSON = (object as { toJSON?: unknown }).toJSON;
      toJSONResults.set(
        object,
        typeof toJSON === 'function' ? (toJSON as () => unknown).call(object) : undefined,
      );
    }
    return toJSONResults.get(object);
  };
  const serializesToNothing = (entry: unknown): boolean =>
    entry === undefined ||
    typeof entry === 'function' ||
    typeof entry === 'symbol' ||
    (entry !== null &&
      typeof entry === 'object' &&
      typeof (entry as { toJSON?: unknown }).toJSON === 'function' &&
      (resolveToJSON(entry) === undefined ||
        typeof resolveToJSON(entry) === 'function' ||
        typeof resolveToJSON(entry) === 'symbol'));
  const stack: Task[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const task = stack.pop()!;
    if (task.kind === 'text') {
      parts.push(task.text);
      continue;
    }
    if (task.kind === 'exit') {
      seen.delete(task.object);
      continue;
    }
    const current = task.value;
    if (current === undefined || typeof current === 'function' || typeof current === 'symbol') {
      // An array entry serializes as null; the value itself,
      // or a toJSON result in its place, serializes as no
      // value at all. Object properties holding such a
      // value are filtered out below, exactly as JSON
      // serialization drops them.
      parts.push(task.arrayEntry ? 'null' : 'undefined');
      continue;
    }
    if (current === null || typeof current !== 'object') {
      parts.push(JSON.stringify(current) ?? typeof current);
      continue;
    }
    if (seen.has(current)) {
      parts.push('"[Circular]"');
      continue;
    }
    seen.add(current);
    // An object carrying toJSON serializes as whatever that
    // method returns, a Date as its ISO string: key the
    // returned value, with the object itself held in the
    // seen set while it is keyed, so a toJSON returning its
    // own object reads as a cycle instead of recursing.
    if (!task.skipToJSON && typeof (current as { toJSON?: unknown }).toJSON === 'function') {
      // JSON calls toJSON once for a value and then keys
      // the result as it stands, without calling a toJSON
      // the result itself carries.
      stack.push({ kind: 'exit', object: current });
      stack.push({
        kind: 'value',
        value: resolveToJSON(current),
        arrayEntry: task.arrayEntry,
        skipToJSON: true,
      });
      continue;
    }
    if (Array.isArray(current)) {
      stack.push({ kind: 'exit', object: current });
      stack.push({ kind: 'text', text: ']' });
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: current[i], arrayEntry: true });
        if (i > 0) {
          stack.push({ kind: 'text', text: ',' });
        }
      }
      stack.push({ kind: 'text', text: '[' });
      continue;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => !serializesToNothing(record[key]))
      .sort();
    stack.push({ kind: 'exit', object: current });
    stack.push({ kind: 'text', text: '}' });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      stack.push({ kind: 'value', value: record[key] });
      stack.push({ kind: 'text', text: `${JSON.stringify(key)}:` });
      if (i > 0) {
        stack.push({ kind: 'text', text: ',' });
      }
    }
    stack.push({ kind: 'text', text: '{' });
  }
  return parts.join('');
}

// The occurrence identity of one component result, built from the node's
// own fields and the identities of its children. AssertionsResult
// .testResult() flattens nested component results, so a classifier inside
// an assert-set appears twice in one tree: once as the assert-set's own
// child and once as a shallow copy in the list that holds the assert-set.
// The copy shares every field with the original, so this identity matches
// the two occurrences. The identity is content based, not object
// identity: persisted results round-trip through JSON, which breaks the
// shared references the in-memory tree has. The subtree is part of the
// identity because the copy of a nested result carries the original's
// children: a node is only ever skipped as a copy when the copy that
// replaces it scores the same subtree. The classification distribution
// is serialized as its entries, not as a sorted map: scoreComponent()
// breaks ties on the first label in the distribution's key order, so two
// distributions with the same scores in a different order predict
// different labels and must not share an identity. A classification that
// is not a record is left as it is: null passes the grading result
// validator and survives JSON persistence, and scoreComponent() already
// counts it as excluded, so expanding it here would throw and abort the
// whole summary. The same holds for the metadata container itself: a
// null metadata passes the grading result validator too, so it is
// treated as absent rather than dereferenced.
// Only the calibration-relevant metadata fields enter the identity: the
// classification distribution and the rendered assertion value. A saved
// custom grader component can carry arbitrary JSON in metadata, nested
// far deeper than the recursion limit, and serializing all of it made
// the optional calibration calculation reject otherwise valid saved-eval
// summaries with a RangeError even when the eval held no classifier
// assertions at all.
// Identities are interned bottom-up (see GraderCalibrationCalculator):
// a node's identity combines its own fields with its children's
// identities, never a serialization of the whole subtree, so keying a
// deeply nested result costs linear work instead of quadratic.
function componentOwnFieldsKey(
  component: GraderCalibrationGradingResult,
  assertion: GraderCalibrationGradingResult['assertion'],
  inheritedRenderedAssertionValue?: string,
): string {
  const classification = component.metadata?.classification;
  // A flattened copy carrying the rendered label of the
  // assertion it inherited must key the same as the
  // unannotated original scored under that label, so an
  // inherited label fills in where the node records none of
  // its own and its metadata container could carry one:
  // absent metadata gains the label on the copy, while null
  // or primitive metadata is preserved without it.
  const renderedAssertionValue =
    typeof component.metadata?.renderedAssertionValue === 'string'
      ? component.metadata.renderedAssertionValue
      : component.metadata === undefined ||
          (component.metadata !== null && typeof component.metadata === 'object')
        ? inheritedRenderedAssertionValue
        : undefined;
  const metadata =
    component.metadata === null ||
    (component.metadata === undefined && renderedAssertionValue === undefined)
      ? undefined
      : {
          ...(classification !== undefined &&
            classification !== null &&
            typeof classification === 'object' && {
              classification: Object.entries(classification),
            }),
          ...(renderedAssertionValue !== undefined && { renderedAssertionValue }),
        };
  return stableStringify({
    assertion: calibrationAssertionKey(assertion),
    metadata,
    pass: component.pass,
    score: component.score,
    reason: component.reason,
    tokensUsed: component.tokensUsed,
    namedScores: component.namedScores,
  });
}

interface GraderCalibrationResult {
  gradingResult?: GraderCalibrationGradingResult | null;
}

interface ScoredAssertion {
  expected: string;
  predicted: string;
  confidence: number;
  correct: boolean;
  brier: number;
}

// The assertion a descendant is scored under, with the rendered
// value recorded beside that assertion: a custom grader parent
// can carry a templated classifier assertion and its rendered
// label while the child carrying the distribution has no
// assertion of its own, and inheriting only the raw assertion
// scores that child against the literal template. A descendant
// with its own assertion starts a fresh context from its own
// metadata, so an ancestor label never overrides it.
interface InheritedAssertionContext {
  assertion: GraderCalibrationGradingResult['assertion'];
  renderedAssertionValue?: string;
}

function assertionContext(
  node: GraderCalibrationGradingResult,
  inherited?: InheritedAssertionContext,
): InheritedAssertionContext | undefined {
  const rendered = node.metadata?.renderedAssertionValue;
  if (node.assertion) {
    return {
      assertion: node.assertion,
      ...(typeof rendered === 'string' && { renderedAssertionValue: rendered }),
    };
  }
  if (!inherited) {
    return undefined;
  }
  return typeof rendered === 'string'
    ? { assertion: inherited.assertion, renderedAssertionValue: rendered }
    : inherited;
}

// Context a node's children are scored under: a promoted
// verdict aliases a retained component and does not define
// the assertion context for its retained list, so children
// keep the context from above the promoted node. Every
// child-context site uses this one rule.
function childAssertionContext(
  node: GraderCalibrationGradingResult,
  inherited?: InheritedAssertionContext,
): InheritedAssertionContext | undefined {
  return node.metadata?.promotedComponentResult === true ||
    node.metadata?.promotedComponentChildContext === true
    ? inherited
    : assertionContext(node, inherited);
}

function getExpectedLabel(
  component: GraderCalibrationGradingResult,
  assertion?: GraderCalibrationGradingResult['assertion'],
  inheritedRenderedAssertionValue?: string,
): string | undefined {
  // runAssertions records the rendered value in metadata when it differs from
  // the configured template; otherwise the configured value is the rendered
  // one. Anything else (no value, a value that is not a string, or an
  // `undefined` expected, which matches any classification) has no expected
  // label.
  const ownRendered = component.metadata?.renderedAssertionValue;
  const rendered =
    typeof ownRendered === 'string'
      ? ownRendered
      : component.assertion
        ? undefined
        : inheritedRenderedAssertionValue;
  if (typeof rendered === 'string') {
    // The rendered value is authoritative: a template value
    // that happens to appear in the distribution must not
    // replace it, and an expected class missing from the
    // distribution is scored as missing, not rewritten to a
    // predicted label. Saved results holding script source
    // as the rendered value score that source as the label.
    // An explicitly empty rendered string means the template rendered to
    // nothing: there is no expected class. Do not fall back to the template,
    // whose literal text (e.g. '{{label}}') is not a class.
    return rendered.length > 0 ? rendered : undefined;
  }
  const value = assertion?.value;
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return undefined;
}

function scoreComponent(
  component: GraderCalibrationGradingResult,
  assertion?: GraderCalibrationGradingResult['assertion'],
  inheritedRenderedAssertionValue?: string,
): ScoredAssertion | undefined {
  const distribution = component.metadata?.classification;
  if (!distribution || typeof distribution !== 'object') {
    return undefined;
  }
  const entries = Object.entries(distribution);
  if (entries.length === 0) {
    return undefined;
  }
  // The quantities below are only defined for a probability distribution.
  // A provider returning scores outside [0, 1] (or scores that are not
  // finite) is
  // not one; neither is a score map whose scores do not sum to 1 within
  // DISTRIBUTION_SUM_TOLERANCE, such as the per label sigmoid scores of a
  // multi label model. Exclude the assertion rather than renormalize
  // silently.
  let scoreSum = 0;
  for (const [, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return undefined;
    }
    scoreSum += value;
  }
  if (Math.abs(scoreSum - 1) > DISTRIBUTION_SUM_TOLERANCE) {
    return undefined;
  }
  const expected = getExpectedLabel(component, assertion, inheritedRenderedAssertionValue);
  if (expected === undefined) {
    return undefined;
  }

  // Predicted class is the argmax; ties go to the first label in the
  // distribution's key order.
  let predicted = entries[0][0];
  let confidence = entries[0][1];
  for (const [label, value] of entries) {
    if (value > confidence) {
      predicted = label;
      confidence = value;
    }
  }

  // Multiclass Brier score over the union of the distribution's labels and
  // the expected label: sum_k (p_k - o_k)^2, where o_k is 1 for the expected
  // label and 0 otherwise, and an expected label missing from the
  // distribution has p = 0.
  let brier = 0;
  let expectedInDistribution = false;
  for (const [label, value] of entries) {
    const outcome = label === expected ? 1 : 0;
    if (label === expected) {
      expectedInDistribution = true;
    }
    brier += (value - outcome) ** 2;
  }
  if (!expectedInDistribution) {
    brier += 1;
  }

  return { expected, predicted, confidence, correct: predicted === expected, brier };
}

// A recorded index list from stored metadata, kept only when it is an
// array of non-negative integer indexes.
function recordedIndexSet(value: unknown): Set<number> | undefined {
  return Array.isArray(value)
    ? new Set(value.filter((index) => Number.isInteger(index) && index >= 0))
    : undefined;
}

// Recorded copy roles for nested component lists, keyed by index
// path. Entries whose value is not an index list are dropped, so a
// malformed stored record falls back to copy quotas for that list.
function recordedNestedCopyEntries(value: unknown): Map<string, Set<number>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const nested = new Map<string, Set<number>>();
  for (const [path, indexes] of Object.entries(value)) {
    const indexSet = recordedIndexSet(indexes);
    if (indexSet) {
      nested.set(path, indexSet);
    }
  }
  return nested.size > 0 ? nested : undefined;
}

// Whether an entry's component list is one aggregation flattened.
// Refreshed copy roles from an outer record describe the list as an
// outer scorer left it, so they settle the question over a raw
// marker the entry's own scorer left on an earlier list. Without
// them, a raw marker means the list was never flattened, and an
// assert-set list or one with recorded copy roles was.
function componentListFlattened(
  component: GraderCalibrationGradingResult,
  refreshedCopyIndexes: Set<number> | undefined,
  copyIndexes: Set<number> | undefined,
): boolean {
  return (
    refreshedCopyIndexes !== undefined ||
    (component.metadata?.componentResultsFlattened !== false &&
      (component.metadata?.assertionSet != null || copyIndexes !== undefined))
  );
}

// One ancestor of the node being scored, with the assertion that
// ancestor is scored under, so a promoted path recorded relative
// to its owner can climb to the holding aggregate and descend to
// the retained occurrence outside the owner's own list.
interface GraderCalibrationAncestor {
  node: GraderCalibrationGradingResult;
  context?: InheritedAssertionContext;
  parent?: GraderCalibrationAncestor;
}

export class GraderCalibrationCalculator {
  private scored: ScoredAssertion[] = [];
  private excluded = 0;
  // Per-result occurrence identity interning: each distinct subtree
  // content gets one small integer identity, computed bottom-up and
  // memoized per object, so keying every node of a deeply nested result
  // is linear work. Reset for each result so the tables stay bounded by
  // one result tree.
  private subtreeIds = new Map<GraderCalibrationGradingResult, number>();
  private internedIds = new Map<string, number>();

  addResults(results: Iterable<GraderCalibrationResult>): void {
    for (const result of results) {
      this.addResult(result);
    }
  }

  addResult(result: GraderCalibrationResult): void {
    if (!result.gradingResult) {
      return;
    }
    // Component results can nest (e.g. assert-set); walk the whole tree, as
    // repeatStability does for its cached response check. A shared
    // reference is a genuine occurrence at every index that holds it,
    // exactly as JSON storage expands it, so only a cycle back to an
    // ancestor is guarded against.
    this.subtreeIds = new Map();
    this.internedIds = new Map();
    // The root grading result is the aggregation AssertionsResult
    // .testResult() produced, so its component list is the flattened
    // one, unless a custom scoring function replaced that list with a
    // raw list of its own after the flattening pass. testResult()
    // records that replacement as componentResultsFlattened: false;
    // its absence (including results stored before the marker) keeps
    // the flattened reading. A raw root list holds no flattened
    // copies, so copy quotas there would discard a genuine sibling
    // that merely matches a classifier inside a nested group.
    this.visitComponent(
      result.gradingResult,
      undefined,
      result.gradingResult.metadata?.componentResultsFlattened !== false,
      recordedIndexSet(result.gradingResult.metadata?.componentResultsRawEntries),
      recordedIndexSet(result.gradingResult.metadata?.componentResultsCopyEntries),
      '',
      recordedNestedCopyEntries(result.gradingResult.metadata?.componentResultsNestedCopyEntries),
    );
  }

  private internIdentity(key: string): number {
    let id = this.internedIds.get(key);
    if (id === undefined) {
      id = this.internedIds.size;
      this.internedIds.set(key, id);
    }
    return id;
  }

  // Identity of a node scored with the given assertion: its own fields
  // plus the identities of its children, which keep their own assertions.
  // Children must already have identities (ensureSubtreeIds), except a
  // child that is an ancestor in a reference cycle, which JSON storage
  // would reject anyway and which takes a marker instead.
  private identityWithAssertion(
    component: GraderCalibrationGradingResult,
    assertion: GraderCalibrationGradingResult['assertion'],
    inheritedRenderedAssertionValue?: string,
  ): number {
    const children = component.componentResults;
    let childrenKey: string;
    if (Array.isArray(children)) {
      childrenKey = children
        .map((child) => {
          if (!child || typeof child !== 'object') {
            return `value:${stableStringify(child)}`;
          }
          const childId = this.subtreeIds.get(child);
          return childId === undefined ? 'circular' : `id:${childId}`;
        })
        .join(',');
    } else {
      childrenKey = `value:${stableStringify(children)}`;
    }
    return this.internIdentity(
      `${componentOwnFieldsKey(component, assertion, inheritedRenderedAssertionValue)}|${childrenKey}`,
    );
  }

  // Computes subtree identities for a node and every descendant,
  // iteratively and memoized per object, so each distinct object in the
  // tree is keyed once however many lists reference it.
  private ensureSubtreeIds(root: GraderCalibrationGradingResult): void {
    if (this.subtreeIds.has(root)) {
      return;
    }
    const visiting = new Set<GraderCalibrationGradingResult>();
    const stack: { node: GraderCalibrationGradingResult; expanded: boolean }[] = [
      { node: root, expanded: false },
    ];
    while (stack.length > 0) {
      const { node, expanded } = stack.pop()!;
      if (this.subtreeIds.has(node)) {
        continue;
      }
      if (!expanded) {
        if (visiting.has(node)) {
          continue;
        }
        visiting.add(node);
        stack.push({ node, expanded: true });
        const children = node.componentResults;
        if (Array.isArray(children)) {
          for (const child of children) {
            if (child && typeof child === 'object' && !this.subtreeIds.has(child)) {
              stack.push({ node: child, expanded: false });
            }
          }
        }
        continue;
      }
      visiting.delete(node);
      this.subtreeIds.set(node, this.identityWithAssertion(node, node.assertion));
    }
  }

  private occurrenceIdentity(
    component: GraderCalibrationGradingResult,
    assertion: GraderCalibrationGradingResult['assertion'],
    inheritedRenderedAssertionValue?: string,
  ): number {
    this.ensureSubtreeIds(component);
    if (assertion === component.assertion && inheritedRenderedAssertionValue === undefined) {
      return this.subtreeIds.get(component)!;
    }
    return this.identityWithAssertion(component, assertion, inheritedRenderedAssertionValue);
  }

  // Scores one genuine occurrence of an assertion: classifier assertions
  // are scored, and classifier assertions that cannot be scored, along
  // with inverse assertions, are counted as excluded.
  // Whether this node is a component a scorer promoted to the
  // aggregate root, with the promoted component itself still in its
  // retained subtree: the root fields then duplicate that
  // component's classifier
  // observation, and scoring both counts one execution twice. The
  // match is on the calibration identity alone (assertion,
  // classification, rendered value), so a scorer editing the
  // verdict score or reason still records one observation, while a
  // promoted component since removed from the list leaves the root
  // as the surviving occurrence, scored as usual.
  private isPromotedComponentResult(
    node: GraderCalibrationGradingResult,
    context: InheritedAssertionContext | undefined,
    ancestors?: GraderCalibrationAncestor,
    inheritedContext?: InheritedAssertionContext,
  ): boolean {
    // The retained list inherits only the context from above
    // the promoted node, exactly as the main traversal reads
    // it: starting path validation or the legacy search from
    // the root's own (possibly scorer-supplied) assertion
    // made an unannotated retained leaf appear to match the
    // labelled root and suppressed the surviving root.
    const listContext = childAssertionContext(node, inheritedContext);
    const promotedPath = node.metadata?.promotedComponentPath;
    const relativePath =
      Array.isArray(promotedPath) && promotedPath.length > 0 && promotedPath[0] === -1;
    if (
      node.metadata?.promotedComponentResult !== true ||
      (!Array.isArray(node.componentResults) && !relativePath)
    ) {
      return false;
    }
    const calibrationKey = (
      component: GraderCalibrationGradingResult,
      componentContext: InheritedAssertionContext | undefined,
    ): string => {
      const classification = component.metadata?.classification;
      const ownRendered = component.metadata?.renderedAssertionValue;
      const rendered =
        typeof ownRendered === 'string'
          ? ownRendered
          : component.assertion
            ? undefined
            : componentContext?.renderedAssertionValue;
      // Key on the effective expected label: a scorer
      // normalizing a templated assertion value to its
      // rendered label still aliases the retained component
      // carrying the template, since both resolve the same
      // expected class.
      const effectiveAssertion =
        typeof rendered === 'string' && componentContext?.assertion
          ? { ...componentContext.assertion, value: rendered }
          : componentContext?.assertion;
      return stableStringify({
        assertion: calibrationAssertionKey(effectiveAssertion),
        ...(classification !== undefined &&
          classification !== null &&
          typeof classification === 'object' && {
            classification: Object.entries(classification),
          }),
        // For a classifier the effective label already keys
        // the assertion; distinguishing redundant rendered
        // metadata presence would reject a normalized clone.
        ...(typeof rendered === 'string' &&
          componentContext?.assertion?.type !== 'classifier' && {
            renderedAssertionValue: rendered,
          }),
      });
    };
    const rootKey = calibrationKey(node, context);
    // A recorded promoted path names the retained occurrence
    // exactly, so no content search runs: identical twins elsewhere
    // in the subtree cannot settle it either way. The occurrence
    // must still match the root calibration identity, so a forged
    // or stale path pointing at a different classifier records
    // nothing. Results stored before the path was recorded keep
    // the deep content search below as the legacy reading.
    if (Array.isArray(promotedPath) && promotedPath.length > 0) {
      // Leading -1 segments climb from the owner to an ancestor
      // aggregate and the remaining segments descend from there:
      // the retained occurrence can survive outside the owner's
      // own list, as the flattened copy beside it, and a search
      // of the owner's subtree alone would score the root beside
      // that copy. A relative path that does not resolve names
      // an occurrence no longer in this result, so the root is
      // the surviving occurrence and no content search runs.
      let current: GraderCalibrationGradingResult | undefined = node;
      let pathContext = listContext;
      let ancestor = ancestors;
      let index = 0;
      while (index < promotedPath.length && promotedPath[index] === -1) {
        if (!ancestor) {
          return false;
        }
        current = ancestor.node;
        pathContext = ancestor.context;
        ancestor = ancestor.parent;
        index++;
      }
      let list: unknown = current.componentResults;
      let valid = true;
      for (; index < promotedPath.length; index++) {
        const segment = promotedPath[index];
        if (!Number.isInteger(segment) || segment < 0 || !Array.isArray(list)) {
          valid = false;
          break;
        }
        current = list[segment];
        if (!current || typeof current !== 'object') {
          valid = false;
          break;
        }
        // A promoted intermediate verdict aliases a retained
        // component; it does not define the assertion context
        // for the path below it, matching the main traversal:
        // the leaf keeps the context from above the promoted
        // node, not the promoted verdict's own assertion. The
        // terminal segment is the selected occurrence itself,
        // scored under its own assertion even when promoted:
        // discarding it there compares the wrapper assertion
        // against the selected classifier and misses the alias.
        pathContext =
          current === node
            ? listContext
            : index === promotedPath.length - 1
              ? assertionContext(current, pathContext)
              : childAssertionContext(current, pathContext);
        list = current.componentResults;
      }
      if (valid && current && current !== node) {
        if (calibrationKey(current, pathContext) === rootKey) {
          return true;
        }
        // An unannotated selected leaf scored under an
        // inherited classifier assertion in the traversal is
        // still the
        // occurrence the promoted root duplicates, even when
        // that inherited assertion differs from the root's:
        // the leaf already counts there, so the root must not
        // count again. With no inherited assertion the leaf
        // counts nowhere and the labelled root is the
        // surviving occurrence.
        return (
          !current.assertion &&
          pathContext?.assertion?.type === 'classifier' &&
          scoreComponent(current, pathContext.assertion, pathContext.renderedAssertionValue) !==
            undefined &&
          calibrationKey(current, context) === rootKey
        );
      }
      if (relativePath) {
        return false;
      }
    }
    // The promoted component can remain beneath a retained group,
    // not only among the immediate children: a scorer selecting a
    // classifier nested inside a grader group copies it onto the
    // root while the group holding it stays in the list. The
    // search therefore walks the whole retained subtree, carrying
    // the assertion each descendant is scored with, so an
    // unannotated classifier matches under the assertion it
    // inherits from its group. A cycle back to an ancestor ends
    // that branch. A shared subtree is searched once per assertion it is
    // scored under: the same unannotated child beneath groups
    // carrying different assertions matches under one of them and
    // not the other, so identity alone cannot memoize it.
    const visited = new Map<GraderCalibrationGradingResult, Set<string>>();
    const stack: {
      component: GraderCalibrationGradingResult;
      inheritedContext?: InheritedAssertionContext;
    }[] = [];
    const retained = Array.isArray(node.componentResults) ? node.componentResults : [];
    for (let index = retained.length - 1; index >= 0; index--) {
      stack.push({ component: retained[index], inheritedContext: listContext });
    }
    while (stack.length > 0) {
      const { component, inheritedContext } = stack.pop()!;
      if (!component || typeof component !== 'object') {
        continue;
      }
      const componentContext = assertionContext(component, inheritedContext);
      const childContext = childAssertionContext(component, inheritedContext);
      const visitedKey = stableStringify([
        calibrationAssertionKey(componentContext?.assertion),
        componentContext?.renderedAssertionValue,
        calibrationAssertionKey(childContext?.assertion),
        childContext?.renderedAssertionValue,
      ]);
      let visitedContexts = visited.get(component);
      if (visitedContexts?.has(visitedKey)) {
        continue;
      }
      if (!visitedContexts) {
        visitedContexts = new Set();
        visited.set(component, visitedContexts);
      }
      visitedContexts.add(visitedKey);
      if (
        calibrationKey(component, componentContext) === rootKey ||
        (!component.assertion &&
          componentContext?.assertion?.type === 'classifier' &&
          scoreComponent(
            component,
            componentContext.assertion,
            componentContext.renderedAssertionValue,
          ) !== undefined &&
          calibrationKey(component, context) === rootKey)
      ) {
        return true;
      }
      if (Array.isArray(component.componentResults)) {
        for (let index = component.componentResults.length - 1; index >= 0; index--) {
          stack.push({
            component: component.componentResults[index],
            inheritedContext: childContext,
          });
        }
      }
    }
    return false;
  }

  private scoreComponentResult(
    node: GraderCalibrationGradingResult,
    inheritedContext?: InheritedAssertionContext,
    ancestors?: GraderCalibrationAncestor,
  ): void {
    // A child without its own assertion inherits its parent's, exactly as
    // AssertionsResult.testResult() annotates the flattened copy: without
    // this the copy is skipped as a duplicate while the original is
    // visited unannotated and its valid distribution is ignored. The
    // rendered label recorded beside that assertion travels with it.
    const context = assertionContext(node, inheritedContext);
    const assertion = context?.assertion;
    const type = assertion?.type;
    if (type !== 'classifier' && type !== 'not-classifier') {
      return;
    }
    if (this.isPromotedComponentResult(node, context, ancestors, inheritedContext)) {
      return;
    }
    // Inverse assertions are excluded: their retained distribution is
    // over the original expected class, so neither the predicted class
    // nor the outcome has the meaning the aggregates assume.
    const scoredAssertion =
      type === 'classifier'
        ? scoreComponent(
            node,
            assertion,
            node.assertion ? undefined : context?.renderedAssertionValue,
          )
        : undefined;
    if (scoredAssertion) {
      this.scored.push(scoredAssertion);
    } else {
      this.excluded++;
    }
  }

  // Iterative depth-first walk, in the same order a recursive walk
  // would score: a deeply nested custom-grader result must not overflow
  // the stack on its way to being summarized.
  private visitComponent(
    root: GraderCalibrationGradingResult,
    inheritedContext?: InheritedAssertionContext,
    childrenFlattened = false,
    rawEntryIndexes?: Set<number>,
    copyEntryIndexes?: Set<number>,
    path = '',
    nestedCopyEntries?: Map<string, Set<number>>,
  ): void {
    const ancestors = new Set<GraderCalibrationGradingResult>();
    const stack: {
      node: GraderCalibrationGradingResult;
      exit?: boolean;
      inheritedContext?: InheritedAssertionContext;
      childrenFlattened?: boolean;
      rawEntryIndexes?: Set<number>;
      copyEntryIndexes?: Set<number>;
      path?: string;
      nestedCopyEntries?: Map<string, Set<number>>;
      ancestors?: GraderCalibrationAncestor;
    }[] = [
      {
        node: root,
        inheritedContext,
        childrenFlattened,
        rawEntryIndexes,
        copyEntryIndexes,
        path,
        nestedCopyEntries,
      },
    ];
    while (stack.length > 0) {
      const {
        node,
        exit,
        inheritedContext: inherited,
        childrenFlattened: flattened,
        rawEntryIndexes: rawIndexes,
        copyEntryIndexes: copyIndexes,
        path: nodePath,
        nestedCopyEntries: nestedEntries,
        ancestors: nodeAncestors,
      } = stack.pop()!;
      if (!node || typeof node !== 'object') {
        continue;
      }
      if (exit) {
        ancestors.delete(node);
        continue;
      }
      if (ancestors.has(node)) {
        continue;
      }
      ancestors.add(node);
      // The exit frame only removes the node from the ancestor set,
      // so it carries nothing else.
      stack.push({ node, exit: true });
      this.scoreComponentResult(node, inherited, nodeAncestors);
      const components = node.componentResults;
      if (!Array.isArray(components)) {
        continue;
      }
      // A promoted verdict assertion aliases one retained
      // component observation; it does not define an assertion
      // context for the retained list, so siblings do not
      // inherit it. They keep only the context from above the
      // promoted node.
      const childInherited = childAssertionContext(node, inherited);
      // Copy quotas exist only where aggregation actually flattened a
      // list: the root grading result and an assert-set result (marked
      // with metadata.assertionSet) are the lists AssertionsResult
      // .testResult() flattened one level. A raw list a custom grader
      // returned was never flattened, so every entry in it is a genuine
      // evaluation: applying quotas there discards an independent
      // sibling that merely matches a classifier inside a nested group.
      const canonical = flattened
        ? this.flattenedCanonicalComponents(components, childInherited, rawIndexes, copyIndexes)
        : components.map((component, index) => ({ component, index }));
      for (let i = canonical.length - 1; i >= 0; i--) {
        const { component, index } = canonical[i];
        if (!component || typeof component !== 'object') {
          continue;
        }
        const childPath = nodePath ? `${nodePath}.${index}` : `${index}`;
        // Recorded copy roles for this entry's own list come from the
        // root record's nested map, which a scorer run at the root
        // refreshed, or from the entry's own metadata, recorded when
        // the entry was itself an aggregate root, with or without a
        // scorer. Either replaces quota inference for that list. A
        // raw marker on the entry describes the list its own scorer
        // left behind; refreshed roles from the outer record describe
        // the list as the outer scorer left it, relocated flattened
        // entries included, so they take precedence over that stale
        // marker. A nested map the entry itself owns, recorded inside
        // a custom grader result this entry came from, is rebased under this
        // entry's path and carried into its subtree, so wrapper copy
        // roles recorded there survive outer aggregation. Roles the
        // outer record already carries for a path win, since that
        // scorer ran later.
        const refreshedCopyIndexes = nestedEntries?.get(childPath);
        const childCopyIndexes =
          refreshedCopyIndexes ?? recordedIndexSet(component.metadata?.componentResultsCopyEntries);
        const localNestedEntries = recordedNestedCopyEntries(
          component.metadata?.componentResultsNestedCopyEntries,
        );
        let childNestedEntries = nestedEntries;
        if (localNestedEntries) {
          // Clone the inherited map only when a rebased path
          // actually needs adding: an outer record that already
          // carries every sibling path would otherwise be copied
          // whole for every child, and those copies stay on the
          // pending frames, making work and peak memory
          // quadratic in the sibling count during summary export.
          let additions: [string, Set<number>][] | undefined;
          for (const [localPath, indexes] of localNestedEntries) {
            const rebasedPath = `${childPath}.${localPath}`;
            if (!nestedEntries?.has(rebasedPath)) {
              additions ??= [];
              additions.push([rebasedPath, indexes]);
            }
          }
          if (additions) {
            childNestedEntries = new Map(nestedEntries);
            for (const [rebasedPath, indexes] of additions) {
              childNestedEntries.set(rebasedPath, indexes);
            }
          }
        }
        stack.push({
          node: component,
          inheritedContext: childInherited,
          ancestors: {
            node,
            context: childInherited,
            parent: nodeAncestors,
          },
          childrenFlattened: componentListFlattened(
            component,
            refreshedCopyIndexes,
            childCopyIndexes,
          ),
          rawEntryIndexes: recordedIndexSet(component.metadata?.componentResultsRawEntries),
          copyEntryIndexes: childCopyIndexes,
          path: childPath,
          nestedCopyEntries: childNestedEntries,
        });
      }
    }
  }

  // The genuine occurrences in a list aggregation flattened, in list
  // order. Copies are skipped by index, never by object identity: the
  // same object held at a genuine index elsewhere is a genuine
  // occurrence there.
  private flattenedCanonicalComponents(
    components: GraderCalibrationGradingResult[],
    inheritedContext?: InheritedAssertionContext,
    rawEntryIndexes?: Set<number>,
    copyEntryIndexes?: Set<number>,
  ): { component: GraderCalibrationGradingResult; index: number }[] {
    // When testResult() recorded the retained copy roles for a list,
    // those roles decide: skip exactly the recorded
    // copies and score every other entry. Inferring quotas from the
    // retained groups would consume an independent identical sibling
    // when the scorer filtered the copy itself out of the list.
    if (copyEntryIndexes) {
      return this.recordedCopyCanonicalComponents(components, copyEntryIndexes);
    }
    // AssertionsResult.testResult() flattens each nested result into the
    // list that holds it: the nested result is followed by a shallow copy
    // of each of its children, with the parent assertion filled in where a
    // child has none. A copy is a second occurrence of its child, not a
    // separate assertion, so it is skipped here and the original is scored
    // when the nested result is visited. That holds for copies of nested
    // results too: the copy of a group still carries the group's children,
    // so unless it is skipped the classifier inside it is scored twice.
    // The copies are counted by occurrence identity for this list only,
    // and only as many occurrences are skipped as copies were emitted:
    // two separate assertions that merely carry the same content are both
    // genuine occurrences and both are scored. The identity covers the
    // whole subtree, so a skipped occurrence is always replaced by a copy
    // scoring the same subtree.
    // Quotas are registered only from canonical groups, in list order.
    // testResult() emits a nested result followed by its flattened
    // copies, so a copy is recognized here by a quota an earlier group
    // already registered for it, and it registers nothing from its own
    // children: only one leaf copy was emitted at this level, so a quota
    // from the copy would wrongly skip a separate genuine assertion
    // carrying the same result.
    const flattenedCopies = new Map<number, number>();
    const flattenedCopyIndexes = new Set<number>();
    for (const [index, component] of components.entries()) {
      if (!component || typeof component !== 'object' || rawEntryIndexes?.has(index)) {
        // A scorer-added entry in a mixed list is a genuine evaluation:
        // it registers no copy quota and consumes none.
        continue;
      }
      // The identity must use the assertion the node is scored with, so
      // an unannotated child matches the flattened copy testResult()
      // emitted for it.
      const key = this.occurrenceIdentity(
        component,
        component.assertion ?? inheritedContext?.assertion,
        component.assertion ? undefined : inheritedContext?.renderedAssertionValue,
      );
      const copies = flattenedCopies.get(key) ?? 0;
      if (copies > 0) {
        // This occurrence is itself a flattened copy of an earlier group:
        // consume one quota, remember it, and register nothing from it.
        flattenedCopies.set(key, copies - 1);
        flattenedCopyIndexes.add(index);
        continue;
      }
      const children = component?.componentResults;
      if (!Array.isArray(children)) {
        continue;
      }
      // A copy is keyed with the assertion the child is scored with:
      // the parent's own, or the one the parent itself inherited,
      // rendered label included.
      const parentContext = childAssertionContext(component, inheritedContext);
      for (const child of children) {
        if (!child || typeof child !== 'object') {
          continue;
        }
        const copyKey = this.occurrenceIdentity(
          child,
          child.assertion || parentContext?.assertion,
          child.assertion ? undefined : parentContext?.renderedAssertionValue,
        );
        flattenedCopies.set(copyKey, (flattenedCopies.get(copyKey) ?? 0) + 1);
      }
    }
    const canonical: { component: GraderCalibrationGradingResult; index: number }[] = [];
    for (const [index, component] of components.entries()) {
      if (!component || typeof component !== 'object') {
        continue;
      }
      if (rawEntryIndexes?.has(index)) {
        canonical.push({ component, index });
        continue;
      }
      if (flattenedCopyIndexes.has(index)) {
        continue;
      }
      // The identity must use the assertion the node is scored with, so
      // an unannotated child matches the flattened copy testResult()
      // emitted for it and is skipped exactly once, instead of being
      // skipped as a copy and then visited unannotated and ignored.
      const key = this.occurrenceIdentity(
        component,
        component.assertion ?? inheritedContext?.assertion,
        component.assertion ? undefined : inheritedContext?.renderedAssertionValue,
      );
      const copies = flattenedCopies.get(key) ?? 0;
      if (copies > 0) {
        flattenedCopies.set(key, copies - 1);
        continue;
      }
      canonical.push({ component, index });
    }
    return canonical;
  }

  private recordedCopyCanonicalComponents(
    components: GraderCalibrationGradingResult[],
    copyEntryIndexes: Set<number>,
  ): { component: GraderCalibrationGradingResult; index: number }[] {
    const canonical: { component: GraderCalibrationGradingResult; index: number }[] = [];
    for (const [index, component] of components.entries()) {
      if (!component || typeof component !== 'object' || copyEntryIndexes.has(index)) {
        continue;
      }
      canonical.push({ component, index });
    }
    return canonical;
  }

  getSummary(): GraderCalibrationSummary | undefined {
    if (this.scored.length === 0) {
      return undefined;
    }
    const total = this.scored.length;

    const labelSet = new Set<string>();
    for (const item of this.scored) {
      labelSet.add(item.expected);
      labelSet.add(item.predicted);
    }
    const labels = Array.from(labelSet).sort();

    // Observed cells are counted in a map first, so allocation
    // stays in line with the observation count however many labels
    // there are. The matrix is then materialized dense up to the
    // label bound above and sparse past it.
    const observedCells = new Map<string, Map<string, number>>();
    const classStats = new Map<
      string,
      { support: number; predicted: number; truePositives: number }
    >();
    for (const label of labels) {
      classStats.set(label, { support: 0, predicted: 0, truePositives: 0 });
    }

    const binCounts = new Array<number>(GRADER_CALIBRATION_BIN_COUNT).fill(0);
    const binCorrect = new Array<number>(GRADER_CALIBRATION_BIN_COUNT).fill(0);
    const binConfidence = new Array<number>(GRADER_CALIBRATION_BIN_COUNT).fill(0);
    let correctTotal = 0;
    let brierTotal = 0;

    for (const item of this.scored) {
      let row = observedCells.get(item.expected);
      if (!row) {
        row = new Map();
        observedCells.set(item.expected, row);
      }
      row.set(item.predicted, (row.get(item.predicted) ?? 0) + 1);
      const expectedStats = classStats.get(item.expected)!;
      expectedStats.support++;
      const predictedStats = classStats.get(item.predicted)!;
      predictedStats.predicted++;
      if (item.correct) {
        predictedStats.truePositives++;
        correctTotal++;
      }
      brierTotal += item.brier;

      // Bin m holds [m / binCount, (m + 1) / binCount); the final bin
      // also holds a confidence of exactly 1.0.
      const binIndex = Math.min(
        Math.floor(item.confidence * GRADER_CALIBRATION_BIN_COUNT),
        GRADER_CALIBRATION_BIN_COUNT - 1,
      );
      binCounts[binIndex]++;
      binConfidence[binIndex] += item.confidence;
      if (item.correct) {
        binCorrect[binIndex]++;
      }
    }

    // Labels are provider defined strings, so the matrix is built with
    // Object.fromEntries: a plain assignment such as
    // `confusionMatrix['__proto__'] = {}` would set the object's
    // prototype instead of creating the label's row, and the row would
    // silently vanish from the summary. Object.fromEntries creates an
    // own property for every label, including '__proto__'. Dense rows
    // carry every label; sparse rows carry only the observed cells
    // for labels that were expected at least once.
    const dense = labels.length <= GRADER_CALIBRATION_DENSE_LABEL_LIMIT;
    const confusionMatrix: Record<string, Record<string, number>> = Object.fromEntries(
      labels.flatMap((label) => {
        const row = observedCells.get(label);
        if (!dense && !row) {
          return [];
        }
        return [
          [
            label,
            dense
              ? Object.fromEntries(
                  labels.map((predictedLabel) => [predictedLabel, row?.get(predictedLabel) ?? 0]),
                )
              : Object.fromEntries(row!),
          ],
        ];
      }),
    );

    const perClass: GraderCalibrationClassStats[] = labels.map((label) => {
      const stats = classStats.get(label)!;
      const precision = stats.predicted > 0 ? stats.truePositives / stats.predicted : undefined;
      const recall = stats.support > 0 ? stats.truePositives / stats.support : undefined;
      // F1 is undefined only when precision or recall is: a
      // class with support and predictions but no true
      // positives has both defined at zero, and its F1 is
      // zero rather than missing.
      const f1 =
        precision === undefined || recall === undefined
          ? undefined
          : precision + recall > 0
            ? (2 * precision * recall) / (precision + recall)
            : 0;
      return {
        label,
        support: stats.support,
        predicted: stats.predicted,
        truePositives: stats.truePositives,
        ...(precision !== undefined && { precision }),
        ...(recall !== undefined && { recall }),
        ...(f1 !== undefined && { f1 }),
      };
    });

    let expectedCalibrationError = 0;
    const bins: GraderCalibrationBin[] = binCounts.map((count, index) => {
      const bin: GraderCalibrationBin = {
        index,
        lower: index / GRADER_CALIBRATION_BIN_COUNT,
        upper: (index + 1) / GRADER_CALIBRATION_BIN_COUNT,
        count,
      };
      if (count > 0) {
        bin.meanConfidence = binConfidence[index] / count;
        bin.accuracy = binCorrect[index] / count;
        expectedCalibrationError += (count / total) * Math.abs(bin.accuracy - bin.meanConfidence);
      }
      return bin;
    });

    return {
      scoredAssertions: total,
      excludedAssertions: this.excluded,
      labels,
      confusionMatrix,
      perClass,
      accuracy: correctTotal / total,
      brierScore: brierTotal / total,
      expectedCalibrationError,
      bins,
    };
  }
}

export function calculateGraderCalibration(
  results: Iterable<GraderCalibrationResult>,
): GraderCalibrationSummary | undefined {
  const calculator = new GraderCalibrationCalculator();
  calculator.addResults(results);
  return calculator.getSummary();
}
