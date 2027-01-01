import { isDeepStrictEqual } from 'node:util';

import { AGENT_OUTCOME_PLUGINS } from '../contracts/agentOutcomes';
import { addCompletionDetails } from '../contracts/completionDetails';
import { getEnvBool } from '../envars';
import { asGradingResultWithSources } from './scriptResultNormalization';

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
interface FlattenedCopyOriginal {
  ref: WeakRef<GradingResult>;
  // Weak reference to the deepest original in the copy chain, so
  // canonical identity reads that original while it is reachable
  // and the shared surrogate after it is collected, with no split
  // depending on whether an intermediate copy was collected first.
  deepRef: WeakRef<GradingResult>;
  // Compact identity surrogate for the original, shared by every
  // copy of it: no component list, no metadata, no reason text, so
  // it retains nothing of the discarded tree. Canonical identity
  // falls back to this surrogate once the original is collected,
  // so two retained copies of one original keep one identity and
  // scoring does not depend on when garbage collection runs.
  canonical: GradingResult;
}

const flattenedCopyOriginals = new WeakMap<GradingResult, FlattenedCopyOriginal>();
// The live terminal occurrence an external promoted path was
// recorded against, by owner: reaggregating the complete
// holder list keeps that alias, while detaching the owner
// beside an identical fresh entry does not, and content
// alone cannot tell the two apart.
const externalSelectionTerminals = new WeakMap<GradingResult, WeakRef<GradingResult>>();
const entryCanonicalSurrogates = new WeakMap<GradingResult, GradingResult>();

function entryCanonicalSurrogate(entry: GradingResult): GradingResult {
  // A copy of a copy shares the deepest original surrogate, so a
  // nested copy and a direct copy of one deep original keep one
  // canonical identity after collection instead of splitting at
  // the intermediate copy.
  const copyRecord = flattenedCopyOriginals.get(entry);
  if (copyRecord) {
    return copyRecord.canonical;
  }
  let surrogate = entryCanonicalSurrogates.get(entry);
  if (!surrogate) {
    surrogate = {
      pass: entry.pass,
      score: entry.score,
      reason: '',
    };
    entryCanonicalSurrogates.set(entry, surrogate);
    // One identity kind serves canonical entries,
    // originating groups, and slots: separate surrogate
    // kinds for the same entry made one group read as two
    // keys depending on whether it had been collected when
    // each key was taken. The surrogate itself is the
    // stable identity; it records no further identity, and
    // identity lookups fall back to the surrogate object.
  }
  return surrogate;
}

// The stable identity already recorded for an entry, without
// creating one: a copy names its deepest original's
// surrogate, a live entry or a surrogate names the surrogate
// recorded for it, and an entry no copy or group ever named
// has none, so it cannot match a recorded group identity.
function existingEntryIdentity(entry: GradingResult): GradingResult | undefined {
  return flattenedCopyOriginals.get(entry)?.canonical ?? entryCanonicalSurrogates.get(entry);
}

// The original a flattened copy stands for, while that original is
// still reachable. The registry value is a weak reference, not the
// entry itself: a scorer retaining only the copy must not pin the
// discarded parent tree and its siblings in memory through this
// module-wide map.
function flattenedOriginal(entry: GradingResult): GradingResult | undefined {
  return flattenedCopyOriginals.get(entry)?.ref.deref();
}

// Canonical identity of a flattened copy whose original may have
// been collected: the original while reachable, else the shared
// surrogate every copy of that original carries.
function flattenedCanonical(entry: GradingResult): GradingResult | undefined {
  const record = flattenedCopyOriginals.get(entry);
  return record ? (record.deepRef.deref() ?? record.canonical) : undefined;
}

// The originating parent itself while reachable, else its
// stable surrogate: for reading the parent list (recorded
// slots, metadata) or finding its occurrence in a tree.
// Identity comparisons and group sets must not use this
// live-or-surrogate value, since the live entry and its
// surrogate are different objects; they use the record's
// canonical stable identity instead, which is the same
// object whether the parent is alive or collected.
function flattenedOriginParent(
  record: { parent: WeakRef<GradingResult>; canonical: GradingResult } | undefined,
): GradingResult | undefined {
  return record ? (record.parent.deref() ?? record.canonical) : undefined;
}

// Copies one aggregation emitted, by copy entry: the retained group
// each copy was emitted beside and the child it stands for. The
// emitted set, not only the copies a scorer retained, settles how
// many originating occurrences an identity had.
type EmittedCopyOrigins = Map<GradingResult, { parent: GradingResult; original: GradingResult }>;

// Distinct originating occurrences emitted per canonical entry and
// effective assertion, counted once per aggregation: nested lists
// settle their copies through the same emitted set, and recounting
// it for every list is quadratic when a scorer moves each of many
// emitted copies into its own wrapper.
const emittedOriginCountsCache = new WeakMap<
  EmittedCopyOrigins,
  Map<GradingResult, Map<string, number>>
>();

// The distinct evaluations one aggregation emitted copies of,
// built once per emitted set: two canonicals in this set are
// known to be different deep originals, however alike their
// assertions read.
const emittedOriginalEntriesCache = new WeakMap<EmittedCopyOrigins, Set<GradingResult>>();

function emittedOriginalEntries(emittedCopyOrigins: EmittedCopyOrigins): Set<GradingResult> {
  let originals = emittedOriginalEntriesCache.get(emittedCopyOrigins);
  if (!originals) {
    originals = new Set([...emittedCopyOrigins.values()].map((origin) => origin.original));
    emittedOriginalEntriesCache.set(emittedCopyOrigins, originals);
  }
  return originals;
}

function emittedOriginCounts(
  emittedCopyOrigins: EmittedCopyOrigins,
): Map<GradingResult, Map<string, number>> {
  let counts = emittedOriginCountsCache.get(emittedCopyOrigins);
  if (counts) {
    return counts;
  }
  const occurrences = new Map<GradingResult, Map<string, Map<GradingResult, Set<string>>>>();
  for (const copy of emittedCopyOrigins.keys()) {
    const origin = flattenedCopyOriginParents.get(copy);
    if (!origin) {
      continue;
    }
    let canonical = copy;
    const seen = new Set<GradingResult>([canonical]);
    let next = flattenedCanonical(canonical);
    while (next && next !== canonical && !seen.has(next)) {
      canonical = next;
      seen.add(canonical);
      next = flattenedCanonical(canonical);
    }
    const assertionKey = occurrenceAssertionKey(copy, undefined);
    let byAssertion = occurrences.get(canonical);
    if (!byAssertion) {
      byAssertion = new Map();
      occurrences.set(canonical, byAssertion);
    }
    let byParent = byAssertion.get(assertionKey);
    if (!byParent) {
      byParent = new Map();
      byAssertion.set(assertionKey, byParent);
    }
    const originParent = origin.canonical;
    let slots = byParent.get(originParent);
    if (!slots) {
      slots = new Set();
      byParent.set(originParent, slots);
    }
    // Absolute and rank keys are prefixed apart: a legacy
    // origin recorded by rank and a new origin recorded by
    // absolute slot must not collapse into one key. A
    // reloaded copy carries no in-memory origin record, so
    // it never enters this emitted set beside a live copy
    // of the same slot.
    slots.add(
      `${origin.parentRank}:${origin.slotIndex === undefined ? `r:${origin.childIndex}` : `a:${origin.slotIndex}`}`,
    );
  }
  counts = new Map(
    [...occurrences].map(([canonical, byAssertion]) => [
      canonical,
      new Map(
        [...byAssertion].map(([assertionKey, byParent]) => [
          assertionKey,
          [...byParent.values()].reduce((total, slots) => total + slots.size, 0),
        ]),
      ),
    ]),
  );
  emittedOriginCountsCache.set(emittedCopyOrigins, counts);
  return counts;
}

// Originating groups emitted per canonical entry and effective
// assertion, counted with the same keying as the origin counts
// above: an occurrence under one of these groups belongs to
// that originating occurrence, while an occurrence under none
// of them is the standalone genuine entry and supports every
// copy of the identity.
const emittedOriginParentsCache = new WeakMap<
  EmittedCopyOrigins,
  Map<GradingResult, Map<string, Set<GradingResult>>>
>();

function emittedOriginParents(
  emittedCopyOrigins: EmittedCopyOrigins,
): Map<GradingResult, Map<string, Set<GradingResult>>> {
  let parents = emittedOriginParentsCache.get(emittedCopyOrigins);
  if (parents) {
    return parents;
  }
  parents = new Map();
  for (const copy of emittedCopyOrigins.keys()) {
    const origin = flattenedCopyOriginParents.get(copy);
    if (!origin) {
      continue;
    }
    let canonical = copy;
    const seen = new Set<GradingResult>([canonical]);
    let next = flattenedCanonical(canonical);
    while (next && next !== canonical && !seen.has(next)) {
      canonical = next;
      seen.add(canonical);
      next = flattenedCanonical(canonical);
    }
    const assertionKey = occurrenceAssertionKey(copy, undefined);
    let byAssertion = parents.get(canonical);
    if (!byAssertion) {
      byAssertion = new Map();
      parents.set(canonical, byAssertion);
    }
    let groups = byAssertion.get(assertionKey);
    if (!groups) {
      groups = new Set();
      byAssertion.set(assertionKey, groups);
    }
    groups.add(origin.canonical);
  }
  emittedOriginParentsCache.set(emittedCopyOrigins, parents);
  return parents;
}

// The retained group each flattened copy was emitted beside. Two
// groups reusing one child emit two distinct copies of that child,
// and support from the surviving group occurrence settles only
// the copy originating there; the copy from a dropped group is
// the surviving occurrence of that alias.
interface FlattenedCopyOrigin {
  parent: WeakRef<GradingResult>;
  canonical: GradingResult;
  childIndex: number;
  parentRank: number;
  // Absolute index in the parent list. The child index is
  // a rank among matching entries, so two distinct copy
  // entries in one aggregate list, each standing for a
  // different originating group, both carry rank zero;
  // counting emitted origins by rank alone read those two
  // originating occurrences as one.
  slotIndex?: number;
  // Compact lineage of the slot this copy was emitted
  // beside: that slot entry's own origin record, whether
  // the slot stood recorded as a skipped copy in the
  // parent list, and the originating groups named by the
  // parent list's recorded copies of this identity. The
  // parent itself is weakly held and may be collected
  // while this copy survives; without the lineage the
  // follow stopped at the parent surrogate, which holds
  // no component list, and calibration depended on
  // garbage-collection timing. The record chain holds
  // weak references, compact surrogates (pass, score, and
  // an empty reason, strongly held), and indexes, so it
  // retains nothing of the discarded tree itself. The sibling
  // set is shared by every copy emitted beside the same
  // recorded identity in one parent list.
  slotOrigin?: FlattenedCopyOrigin;
  // The slot entry itself, weakly held with its canonical
  // surrogate: a retained copy of an originating group
  // names that group through this slot, so support inside
  // the group copy ties to the group instead of reading
  // as a standalone occurrence.
  slotEntry?: WeakRef<GradingResult>;
  slotCanonical?: GradingResult;
  slotRecorded?: boolean;
  siblingOriginParents?: { parent: WeakRef<GradingResult>; canonical: GradingResult }[];
  // The record this record was copied from when its lineage
  // was rebased onto a returned tree or stamped onto a
  // serialized clone of the copy. The copy is a fresh
  // object so a shared record is never mutated in place,
  // but it stands for the same copy role the source record
  // named: role identity follows this link to the source,
  // or a rebased role stops matching the same role settled
  // at the level below and each level spends the genuine
  // occurrence under its group again. The link always
  // names an older record, so the chain is a finite DAG by
  // creation order, and it retains only what the source
  // record already retained.
  roleOrigin?: FlattenedCopyOrigin;
}

const flattenedCopyOriginParents = new WeakMap<GradingResult, FlattenedCopyOrigin>();

// The record naming a copy role: the source a rebased or
// stamped copy of the record was copied from, followed to
// the original record. Distinct originating occurrences
// carry distinct original records and stay distinct roles.
function originRoleRecord(record: FlattenedCopyOrigin): FlattenedCopyOrigin {
  let role = record;
  while (role.roleOrigin !== undefined) {
    role = role.roleOrigin;
  }
  return role;
}

// Originating groups named by one parent list's recorded
// copies, by canonical identity and assertion, built once
// per recorded list shape and shared by the copies emitted
// beside those slots. The shape alone does not identify
// the recorded entries: a scorer can replace the recorded
// group/copy pairs in a reused aggregate with new entries
// at the same indexes in a list of the same length, and a
// cache keyed by length and indexes alone then serves the
// replaced entries' sibling origins for the new copies.
// Each cached map therefore snapshots what it was built
// from, per recorded slot: the entry itself (weakly, so a
// discarded entry is not retained), its canonical
// identity, its assertion key, and its origin record with
// the originating group's canonical identity and parent
// reference. A later reading reuses the map only when
// every recorded slot still holds that entry under that
// identity, assertion, and origin; any replacement,
// in-place assertion change, or origin restamp rebuilds.
interface RecordedSiblingOriginSnapshot {
  entry: WeakRef<GradingResult> | undefined;
  canonical: GradingResult | undefined;
  assertionKey: string | undefined;
  origin: FlattenedCopyOrigin | undefined;
  originCanonical: GradingResult | undefined;
  originParent: WeakRef<GradingResult> | undefined;
}

const recordedSiblingOriginsCache = new WeakMap<
  GradingResult,
  {
    signature: string;
    snapshot: RecordedSiblingOriginSnapshot[];
    byCanonical: Map<
      GradingResult,
      Map<string, { parent: WeakRef<GradingResult>; canonical: GradingResult }[]>
    >;
  }
>();

function recordedSiblingOriginSnapshot(
  slotEntry: GradingResult | undefined,
): RecordedSiblingOriginSnapshot {
  if (!slotEntry || typeof slotEntry !== 'object') {
    return {
      entry: undefined,
      canonical: undefined,
      assertionKey: undefined,
      origin: undefined,
      originCanonical: undefined,
      originParent: undefined,
    };
  }
  const origin = flattenedCopyOriginParents.get(slotEntry);
  return {
    entry: new WeakRef(slotEntry),
    canonical: entryCanonicalSurrogate(slotEntry),
    assertionKey: occurrenceAssertionKey(slotEntry, undefined),
    origin,
    originCanonical: origin?.canonical,
    originParent: origin?.parent,
  };
}

function recordedSiblingOriginSnapshotMatches(
  snapshot: RecordedSiblingOriginSnapshot,
  slotEntry: GradingResult | undefined,
): boolean {
  if (!slotEntry || typeof slotEntry !== 'object') {
    return snapshot.entry === undefined;
  }
  if (snapshot.entry?.deref() !== slotEntry) {
    return false;
  }
  const origin = flattenedCopyOriginParents.get(slotEntry);
  return (
    snapshot.canonical === entryCanonicalSurrogate(slotEntry) &&
    snapshot.assertionKey === occurrenceAssertionKey(slotEntry, undefined) &&
    snapshot.origin === origin &&
    snapshot.originCanonical === origin?.canonical &&
    snapshot.originParent === origin?.parent
  );
}

function recordedSiblingOriginsByCanonical(
  parent: GradingResult,
):
  | Map<GradingResult, Map<string, { parent: WeakRef<GradingResult>; canonical: GradingResult }[]>>
  | undefined {
  const recorded = savedCopyIndexes(parent.metadata?.componentResultsCopyEntries);
  if (!recorded || !Array.isArray(parent.componentResults)) {
    return undefined;
  }
  const signature = `${parent.componentResults.length}:${recorded.join(',')}`;
  let cached = recordedSiblingOriginsCache.get(parent);
  if (
    !cached ||
    cached.signature !== signature ||
    !recorded.every((slot, index) =>
      recordedSiblingOriginSnapshotMatches(cached!.snapshot[index], parent.componentResults![slot]),
    )
  ) {
    const byCanonical = new Map<
      GradingResult,
      Map<string, { parent: WeakRef<GradingResult>; canonical: GradingResult }[]>
    >();
    const snapshot: RecordedSiblingOriginSnapshot[] = [];
    // Keyed group membership beside each list: scanning the
    // list per recorded copy is quadratic when many copies
    // of one identity name many originating groups.
    const seenByCanonical = new Map<GradingResult, Map<string, Set<GradingResult>>>();
    for (const slot of recorded) {
      const slotEntry = parent.componentResults[slot];
      snapshot.push(recordedSiblingOriginSnapshot(slotEntry));
      if (!slotEntry || typeof slotEntry !== 'object') {
        continue;
      }
      const origin = flattenedCopyOriginParents.get(slotEntry);
      if (origin === undefined) {
        continue;
      }
      const canonical = entryCanonicalSurrogate(slotEntry);
      let byAssertion = byCanonical.get(canonical);
      if (!byAssertion) {
        byAssertion = new Map();
        byCanonical.set(canonical, byAssertion);
      }
      const assertionKey = occurrenceAssertionKey(slotEntry, undefined);
      let groups = byAssertion.get(assertionKey);
      if (!groups) {
        groups = [];
        byAssertion.set(assertionKey, groups);
      }
      let seenByAssertion = seenByCanonical.get(canonical);
      if (!seenByAssertion) {
        seenByAssertion = new Map();
        seenByCanonical.set(canonical, seenByAssertion);
      }
      let seen = seenByAssertion.get(assertionKey);
      if (!seen) {
        seen = new Set();
        seenByAssertion.set(assertionKey, seen);
      }
      // The group key is the origin record's canonical
      // stable identity whether the parent is alive or
      // collected, never the live parent or a second
      // surrogate kind for it.
      if (!seen.has(origin.canonical)) {
        seen.add(origin.canonical);
        groups.push({ parent: origin.parent, canonical: origin.canonical });
      }
    }
    cached = { signature, snapshot, byCanonical };
    recordedSiblingOriginsCache.set(parent, cached);
  }
  return cached.byCanonical;
}

// Stamping can change a record's sibling groups, so it
// advances the epoch the inherited-multiplicity memo below
// is keyed by: a verdict memoized before a stamp is never
// read after it.
let originLineageStampEpoch = 0;

// Recorded roles are known only after a list is settled,
// which is after its copies were emitted, so the compact
// lineage on each recorded copy is stamped here: the slot
// stood recorded as skipped, and the originating groups
// named by the list's recorded copies of the same identity
// are its sibling origins. Without the stamp, a parent
// collected before a later aggregation took the sibling
// groups with it.

// The tree a scorer returned, for rebasing copied origin
// lineage onto the returned originals and groups. The
// correspondence from a received entry to the returned
// entries resolving to it is built lazily, once, and only
// when a recorded copy's origin names a parent the
// returned list does not hold: a live return whose copies
// stand beside their groups never pays for the walk.
interface ReturnedTreeCorrespondence {
  roots: GradingResult[];
  // Index paths of entries the settled lists record as
  // copies, root paths included, so a match standing as a
  // recorded copy is told apart from the genuine occurrence
  // of the same entry inside a serialized aggregate.
  recordedPaths: Set<string>;
  nodes?: Set<GradingResult>;
  genuineNodes?: Set<GradingResult>;
  byResolved?: Map<GradingResult, GradingResult[]>;
  byCanonical?: Map<GradingResult, GradingResult[]>;
  correspondingCache?: Map<GradingResult, { node: GradingResult; rebased: boolean } | undefined>;
  siblingCache?: WeakMap<
    { parent: WeakRef<GradingResult>; canonical: GradingResult }[],
    { parent: WeakRef<GradingResult>; canonical: GradingResult }[] | undefined
  >;
}

function buildReturnedTreeCorrespondence(
  returnedTree: ReturnedTreeCorrespondence,
  resolveIdentity: ResolveIdentity,
): Required<ReturnedTreeCorrespondence> {
  if (!returnedTree.nodes) {
    const nodes = new Set<GradingResult>();
    const genuineNodes = new Set<GradingResult>();
    const byResolved = new Map<GradingResult, GradingResult[]>();
    const byCanonical = new Map<GradingResult, GradingResult[]>();
    const stack = returnedTree.roots.map((node, index) => ({
      node,
      path: `${index}`,
      genuine: !returnedTree.recordedPaths.has(`${index}`),
    }));
    while (stack.length > 0) {
      const { node, path, genuine } = stack.pop()!;
      if (!node || typeof node !== 'object') {
        continue;
      }
      // A node reached first under a recorded copy and later
      // through a genuine occurrence still holds that
      // genuine occurrence, so only a genuine reach is
      // final: a non-genuine visit neither marks the node
      // genuine nor stops a later genuine visit walking its
      // children as genuine.
      if (genuine) {
        if (genuineNodes.has(node)) {
          continue;
        }
        genuineNodes.add(node);
      } else if (nodes.has(node)) {
        continue;
      }
      if (!nodes.has(node)) {
        nodes.add(node);
        const resolved = resolveIdentity(node);
        const occurrences = byResolved.get(resolved);
        if (occurrences) {
          occurrences.push(node);
        } else {
          byResolved.set(resolved, [node]);
        }
        const canonical = existingEntryIdentity(resolved);
        if (canonical) {
          const canonicalOccurrences = byCanonical.get(canonical);
          if (canonicalOccurrences) {
            canonicalOccurrences.push(node);
          } else {
            byCanonical.set(canonical, [node]);
          }
        }
      }
      if (Array.isArray(node.componentResults)) {
        // Lists inside a serialized aggregate keep the
        // aggregate's own recorded indexes where the settled
        // nested record does not address them.
        const recorded = new Set(
          savedCopyIndexes(node.metadata?.componentResultsCopyEntries) ?? [],
        );
        node.componentResults.forEach((child, index) => {
          const childPath = `${path}.${index}`;
          stack.push({
            node: child,
            path: childPath,
            genuine: genuine && !recorded.has(index) && !returnedTree.recordedPaths.has(childPath),
          });
        });
      }
    }
    returnedTree.nodes = nodes;
    returnedTree.genuineNodes = genuineNodes;
    returnedTree.byResolved = byResolved;
    returnedTree.byCanonical = byCanonical;
    returnedTree.correspondingCache = new Map();
    returnedTree.siblingCache = new WeakMap();
  }
  return returnedTree as Required<ReturnedTreeCorrespondence>;
}
// The returned entry corresponding to a received original:
// the original itself when the returned tree still holds
// it, the one returned entry resolving to it when a
// scorer serialized the list, and nothing when the
// original was filtered out or several distinct returned
// entries resolve to it. Several matches never resolve
// by saved position: identical clones share a stamp, so
// position is the only thing telling them apart, and
// attaching the lineage to the wrong occurrence recounts
// or suppresses the wrong leaf in a later aggregation.
// Matches standing as recorded copies do not make the
// correspondence ambiguous, though: a serialized
// aggregate beside the live rest holds the genuine
// occurrence of each group inside it while the flattened
// group copy beside it also resolves to that group, and
// the original group itself still stands inside the
// flattened aggregate copy, under a recorded copy. Naming
// that original left the live copies naming the
// pre-serialization groups, so the next flattening read
// their genuine support under the clone as foreign and
// counted them again. One genuine match is the
// corresponding entry when the original holds no genuine
// occurrence of its own; several genuine matches still
// drop the lineage, and a genuine original stands.
function correspondingReturnedEntry(
  returnedTree: ReturnedTreeCorrespondence,
  resolveIdentity: ResolveIdentity,
  original: GradingResult | undefined,
  canonical: GradingResult,
): { node: GradingResult; rebased: boolean } | undefined {
  const correspondence = buildReturnedTreeCorrespondence(returnedTree, resolveIdentity);
  const cacheKey = original ?? canonical;
  if (correspondence.correspondingCache.has(cacheKey)) {
    return correspondence.correspondingCache.get(cacheKey);
  }
  // The canonical surrogate is always recorded beside the
  // weak original (emission sets both, rebase clears both),
  // so a collected original still matches by canonical
  // identity alone and the reading does not depend on
  // whether collection already ran.
  const matches =
    (original ? correspondence.byResolved.get(original) : undefined) ??
    correspondence.byCanonical.get(canonical);
  const distinct = [...new Set(matches ?? [])];
  const genuine = distinct.filter((node) => correspondence.genuineNodes.has(node));
  const result =
    genuine.length === 1 && !(original && correspondence.genuineNodes.has(original))
      ? { node: genuine[0], rebased: genuine[0] !== original }
      : original && correspondence.nodes.has(original)
        ? { node: original, rebased: false }
        : distinct.length === 1
          ? { node: distinct[0], rebased: distinct[0] !== original }
          : undefined;
  correspondence.correspondingCache.set(cacheKey, result);
  return result;
}
function rebaseSiblingOriginParents(
  returnedTree: ReturnedTreeCorrespondence,
  resolveIdentity: ResolveIdentity,
  siblingOriginParents: { parent: WeakRef<GradingResult>; canonical: GradingResult }[],
): { parent: WeakRef<GradingResult>; canonical: GradingResult }[] | undefined {
  // Sibling lists are shared across every candidate naming
  // the same originating groups, so the rebased list is
  // built once per shared source list: rebuilding it per
  // candidate is quadratic in the group count.
  const correspondence = buildReturnedTreeCorrespondence(returnedTree, resolveIdentity);
  if (correspondence.siblingCache.has(siblingOriginParents)) {
    return correspondence.siblingCache.get(siblingOriginParents);
  }
  const siblings: { parent: WeakRef<GradingResult>; canonical: GradingResult }[] = [];
  let changed = false;
  for (const sibling of siblingOriginParents) {
    const match = correspondingReturnedEntry(
      returnedTree,
      resolveIdentity,
      sibling.parent.deref(),
      sibling.canonical,
    );
    if (!match) {
      changed = true;
    } else if (match.rebased) {
      changed = true;
      siblings.push({
        parent: new WeakRef(match.node),
        canonical: entryCanonicalSurrogate(match.node),
      });
    } else {
      siblings.push(sibling);
    }
  }
  const rebasedSiblings = changed
    ? siblings.length > 0
      ? siblings
      : undefined
    : siblingOriginParents;
  correspondence.siblingCache.set(siblingOriginParents, rebasedSiblings);
  return rebasedSiblings;
}

// One origin record rebased onto the returned tree, or
// undefined when its originating parent has no unique
// corresponding returned entry: the copied lineage is
// dropped rather than retained naming a group outside
// the returned tree, which a later aggregation read as
// no support and counted the already-skipped leaf again.
// The slot entry and the compact slot lineage rebase the
// same way; a slot with no unique correspondence is
// cleared instead of naming a stale slot, and sibling
// groups with no unique correspondence are dropped.
function rebaseOriginRecord(
  returnedTree: ReturnedTreeCorrespondence,
  resolveIdentity: ResolveIdentity,
  record: FlattenedCopyOrigin,
): FlattenedCopyOrigin | undefined {
  // The slot lineage always names a record created earlier:
  // emission reads the slot entry's existing record, and a
  // rebased copy points at the rebased older chain. The
  // chain is therefore a finite DAG by creation order and
  // needs no cycle guard here.
  const parent = correspondingReturnedEntry(
    returnedTree,
    resolveIdentity,
    record.parent.deref(),
    record.canonical,
  );
  if (!parent) {
    return undefined;
  }
  let rebased = record;
  const copyOnWrite = (): FlattenedCopyOrigin => {
    if (rebased === record) {
      // The rebased copy keeps the source record's role
      // identity, so the role still matches the same role
      // settled below the serialized aggregate.
      rebased = { ...record, roleOrigin: record.roleOrigin ?? record };
    }
    return rebased;
  };
  if (parent.rebased) {
    const copy = copyOnWrite();
    copy.parent = new WeakRef(parent.node);
    copy.canonical = entryCanonicalSurrogate(parent.node);
  }
  if (record.slotCanonical) {
    const slot = correspondingReturnedEntry(
      returnedTree,
      resolveIdentity,
      record.slotEntry?.deref(),
      record.slotCanonical,
    );
    if (!slot) {
      const copy = copyOnWrite();
      copy.slotEntry = undefined;
      copy.slotCanonical = undefined;
    } else if (slot.rebased) {
      const copy = copyOnWrite();
      copy.slotEntry = new WeakRef(slot.node);
      copy.slotCanonical = entryCanonicalSurrogate(slot.node);
    }
  }
  if (record.slotOrigin) {
    const slotOrigin = rebaseOriginRecord(returnedTree, resolveIdentity, record.slotOrigin);
    if (slotOrigin !== record.slotOrigin) {
      copyOnWrite().slotOrigin = slotOrigin;
    }
  }
  if (record.siblingOriginParents) {
    const rebasedSiblings = rebaseSiblingOriginParents(
      returnedTree,
      resolveIdentity,
      record.siblingOriginParents,
    );
    if (rebasedSiblings !== record.siblingOriginParents) {
      copyOnWrite().siblingOriginParents = rebasedSiblings;
    }
  }
  return rebased;
}

function stampRecordedOriginLineage(
  components: GradingResult[],
  recordedIndexes: number[],
  resolveIdentity: ResolveIdentity,
  returnedTree: ReturnedTreeCorrespondence,
): void {
  originLineageStampEpoch++;
  const componentSet = new Set(components);
  // The origin record to stamp for an entry. A record found
  // only through identity resolution belongs to the resolved
  // entry, which other lists may share, so the stamp lands
  // on a shallow copy recorded for this entry instead of
  // mutating the shared record's history. A record whose
  // originating parent is not in this list, whether the
  // entry is a serialized clone of the copy or the live
  // copy beside a serialized group, is first rebased onto
  // the corresponding returned group above; with no unique
  // correspondence the lineage is dropped for this entry,
  // so no later aggregation inherits an orphan record.
  const originFor = (entry: GradingResult): FlattenedCopyOrigin | undefined => {
    const direct = flattenedCopyOriginParents.get(entry);
    const source = direct ?? flattenedCopyOriginParents.get(resolveIdentity(entry));
    if (!source) {
      return undefined;
    }
    const parent = source.parent.deref();
    if (direct && parent && componentSet.has(parent)) {
      return direct;
    }
    const rebased = rebaseOriginRecord(returnedTree, resolveIdentity, source);
    if (!rebased) {
      if (direct) {
        flattenedCopyOriginParents.delete(entry);
      }
      return undefined;
    }
    const stamped =
      rebased === source && direct
        ? direct
        : { ...rebased, roleOrigin: rebased.roleOrigin ?? rebased };
    flattenedCopyOriginParents.set(entry, stamped);
    return stamped;
  };
  const byCanonical = new Map<
    GradingResult,
    Map<string, { parent: WeakRef<GradingResult>; canonical: GradingResult }[]>
  >();
  const seenByCanonical = new Map<GradingResult, Map<string, Set<GradingResult>>>();
  for (const index of recordedIndexes) {
    const entry = components[index];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const origin = originFor(entry);
    if (!origin) {
      continue;
    }
    const canonical = entryCanonicalSurrogate(entry);
    let byAssertion = byCanonical.get(canonical);
    if (!byAssertion) {
      byAssertion = new Map();
      byCanonical.set(canonical, byAssertion);
    }
    const assertionKey = occurrenceAssertionKey(entry, undefined);
    let groups = byAssertion.get(assertionKey);
    if (!groups) {
      groups = [];
      byAssertion.set(assertionKey, groups);
    }
    let seenByAssertion = seenByCanonical.get(canonical);
    if (!seenByAssertion) {
      seenByAssertion = new Map();
      seenByCanonical.set(canonical, seenByAssertion);
    }
    let seen = seenByAssertion.get(assertionKey);
    if (!seen) {
      seen = new Set();
      seenByAssertion.set(assertionKey, seen);
    }
    if (!seen.has(origin.canonical)) {
      seen.add(origin.canonical);
      groups.push({ parent: origin.parent, canonical: origin.canonical });
    }
  }
  for (const index of recordedIndexes) {
    const entry = components[index];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const origin = originFor(entry);
    if (!origin) {
      continue;
    }
    origin.slotRecorded = true;
    const stamped = byCanonical
      .get(entryCanonicalSurrogate(entry))
      ?.get(occurrenceAssertionKey(entry, undefined));
    if (stamped) {
      // The latest settled list replaces the sibling groups
      // outright, shrinking included: keeping the longest
      // list ever stamped made a later calculation over the
      // same objects read lineage from an earlier list
      // shape. The stamped array is fresh for this call and
      // never mutated afterwards, so records stamped
      // together share it; copying it per record is
      // quadratic memory when many copies name many groups.
      origin.siblingOriginParents = stamped;
    }
  }
}

// Inherited lineage matters only when recorded sibling
// copies named more than one originating group; a single
// group is the candidate's own, and following it changed
// plain single-origin candidates into origin-matched ones
// that standalone genuine occurrences no longer settled.
const inheritedMultiplicityMemo = new WeakMap<
  FlattenedCopyOrigin,
  { epoch: number; value: boolean }
>();

function hasInheritedMultiplicity(record: FlattenedCopyOrigin | undefined): boolean {
  if (record === undefined) {
    return false;
  }
  const memoized = inheritedMultiplicityMemo.get(record);
  if (memoized && memoized.epoch === originLineageStampEpoch) {
    return memoized.value;
  }
  // Walk the chain once, memoizing every suffix verdict:
  // asking per candidate and per compact step otherwise
  // rewalks the chain each time, quadratic in chain depth
  // on the timed cyclic shape. A stamp advances the epoch,
  // so no verdict survives the sibling groups changing.
  const chain: FlattenedCopyOrigin[] = [];
  const seen = new Set<FlattenedCopyOrigin>();
  let value = false;
  for (
    let current: FlattenedCopyOrigin | undefined = record;
    current !== undefined && !seen.has(current);
    current = current.slotOrigin
  ) {
    const cached = inheritedMultiplicityMemo.get(current);
    if (cached && cached.epoch === originLineageStampEpoch) {
      value = cached.value;
      break;
    }
    seen.add(current);
    chain.push(current);
  }
  for (let index = chain.length - 1; index >= 0; index--) {
    value = value || (chain[index].siblingOriginParents?.length ?? 0) > 1;
    inheritedMultiplicityMemo.set(chain[index], { epoch: originLineageStampEpoch, value });
  }
  return value;
}

// Origin-parent sets are immutable once built: consumers only
// test membership and iterate, never add. That lets one set be
// shared by every candidate naming the same recorded sibling
// list, and unions be memoized by the pair of sets combined.
// Rebuilding the set per candidate scanned the whole inherited
// sibling list each time, quadratic when many emitted copies
// share one wide sibling list; the stamped array is fresh per
// stamp and never mutated afterwards, so keying the cache by
// that array cannot serve a stale list shape.
const siblingOriginParentSets = new WeakMap<
  { parent: WeakRef<GradingResult>; canonical: GradingResult }[],
  Set<GradingResult>
>();
const originParentSetUnions = new WeakMap<
  Set<GradingResult>,
  WeakMap<Set<GradingResult>, Set<GradingResult>>
>();

function unionOriginParentSets(
  first: Set<GradingResult>,
  second: Set<GradingResult>,
): Set<GradingResult> {
  if (first === second) {
    return first;
  }
  let union = originParentSetUnions.get(first)?.get(second);
  if (union === undefined) {
    union = new Set(first);
    for (const group of second) {
      union.add(group);
    }
    let bySecond = originParentSetUnions.get(first);
    if (bySecond === undefined) {
      bySecond = new WeakMap();
      originParentSetUnions.set(first, bySecond);
    }
    bySecond.set(second, union);
    let byFirst = originParentSetUnions.get(second);
    if (byFirst === undefined) {
      byFirst = new WeakMap();
      originParentSetUnions.set(second, byFirst);
    }
    byFirst.set(first, union);
  }
  return union;
}

function collectSiblingOriginParents(
  record: FlattenedCopyOrigin,
  into: Set<GradingResult> | undefined,
): Set<GradingResult> | undefined {
  if (!record.siblingOriginParents) {
    return into;
  }
  let siblings = siblingOriginParentSets.get(record.siblingOriginParents);
  if (siblings === undefined) {
    siblings = new Set<GradingResult>();
    for (const group of record.siblingOriginParents) {
      // Stable group identity, alive or collected: adding the
      // live parent here and its surrogate after collection
      // made one group count as two in the set.
      siblings.add(group.canonical);
    }
    siblingOriginParentSets.set(record.siblingOriginParents, siblings);
  }
  return into === undefined ? siblings : unionOriginParentSets(into, siblings);
}

// Compact lineage advance when the live slot cannot be
// read: the origin parent was collected, or its list no
// longer holds the slot. The lineage recorded at emission
// still names the slot's origin, under the same
// recorded-or-genuine rule the live slot reading applies,
// and only where sibling copies named more than one
// originating group.
function compactSlotOrigin(
  record: FlattenedCopyOrigin,
  followGenuineSlots: boolean,
): FlattenedCopyOrigin | undefined {
  return record.slotOrigin &&
    record.slotOrigin !== record &&
    hasInheritedMultiplicity(record) &&
    (record.slotRecorded || followGenuineSlots)
    ? record.slotOrigin
    : undefined;
}

// Returned lists a scorer repeated as a whole received list, entry
// for entry in order, marked while provenance stamps resolve. Only
// those lists share one copy allowance across their repeats: two
// fresh lists that merely hold the same entries, such as wrappers
// a scorer built around one standalone copy, were never received
// from aggregation, and the copy in the second is a genuine
// addition. The mark records the entries it was made for and is
// revalidated against the current contents, so a list shrunk or
// refilled in a later aggregation does not keep an exemption its
// new contents never earned. Weak keys keep the registry from
// retaining lists, and the snapshot holds weak references to
// its entries: a scorer that later trims the marked list in
// place while retaining the wrapper must not keep the removed
// entries and their payloads alive through this registry. A
// collected entry can no longer be the list's current entry,
// so identity validation reads exactly as before.
const wholeListRepeatHole = Symbol('wholeListRepeatHole');
const wholeListRepeatLists = new WeakMap<
  GradingResult[],
  (WeakRef<GradingResult> | GradingResult | typeof wholeListRepeatHole)[]
>();

function markWholeListRepeat(list: GradingResult[]): void {
  // Array.from visits holes as undefined, where map would keep
  // them holes and every would skip them; a non-object entry
  // cannot be weakly held and is stored as itself.
  wholeListRepeatLists.set(
    list,
    Array.from(list, (entry) =>
      entry && typeof entry === 'object'
        ? new WeakRef(entry)
        : entry === undefined
          ? wholeListRepeatHole
          : entry,
    ),
  );
}

function isWholeListRepeat(list: GradingResult[]): boolean {
  const marked = wholeListRepeatLists.get(list);
  if (marked === undefined) {
    return false;
  }
  // A collected entry dereferences to undefined, which must
  // not match a hole or undefined slot at the same index.
  // The mark itself stays: a list shrunk and later refilled
  // with the same entry objects reads as the repeat it was
  // marked for, exactly as the strong snapshot read.
  return (
    marked.length === list.length &&
    marked.every((entry, index) => {
      if (entry === wholeListRepeatHole) {
        // A hole and an undefined slot read the same, as they
        // did in the strong snapshot; a collected entry is a
        // WeakRef dereferencing to undefined and never matches.
        return list[index] === undefined;
      }
      const dereferenced = entry instanceof WeakRef ? entry.deref() : entry;
      return dereferenced !== undefined && dereferenced === list[index];
    })
  );
}

// Whole-list repeat validation rescans the marked list entry by
// entry, and a provenance walk asks it once per copy in a repeated
// list, which is quadratic in that list. A list cannot change
// during one synchronous provenance pass, so each distinct list
// validates once per pass through this cache; a later aggregation
// builds a fresh cache and revalidates against the contents the
// list then holds.
function wholeListRepeatValidator(): (list: GradingResult[]) => boolean {
  const cache = new Map<GradingResult[], boolean>();
  return (list) => {
    let repeat = cache.get(list);
    if (repeat === undefined) {
      repeat = isWholeListRepeat(list);
      cache.set(list, repeat);
    }
    return repeat;
  };
}

// Maps an entry in the list a scoring function leaves behind to the
// entry it stands for. Identity for most entries; the legacy result
// conversion clones a component that omits a field and its ancestors,
// and those clones resolve to the received entries they came from, so
// copy provenance survives the conversion.
type ResolveIdentity = (entry: GradingResult) => GradingResult;

const identityResolve: ResolveIdentity = (entry) => entry;

// Canonical identity through both copy registries: a fresh flattened
// copy resolves through the process registry, a saved copy through
// the provenance recorded when its roles were written, and a copy of
// either through both in turn, so every copy lands on the genuine
// occurrence it stands for. A legacy saved copy, recorded before
// provenance paths existed, maps to itself: its role follows the
// entry object, and no content match invents an original for it.
function canonicalWithSaved(
  entry: GradingResult,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): GradingResult {
  let current = resolveIdentity(entry);
  let next = flattenedCanonical(current) ?? savedCopyOriginals.get(current);
  if (!next || next === current) {
    return current;
  }
  const seen = new Set<GradingResult>([current]);
  while (next && next !== current && !seen.has(next)) {
    current = next;
    seen.add(current);
    next = flattenedCanonical(current) ?? savedCopyOriginals.get(current);
  }
  return current;
}

// Entries in a saved-originals map that are themselves recorded
// copies, as opposed to descendants of a copied group mapped only
// so their canonical identity matches the corresponding descendant
// of the original group. A descendant occurrence inside a copied
// group is the genuine evaluation that group carries, so it
// supports skipping a leaf copy beside the group; treating it as a
// copy entry would withdraw that support and score both. Keyed by
// the snapshot map itself, which every consumer shares.
// Structural key for the assertion an occurrence is scored under.
// Two classifier groups can share one unannotated child while
// carrying different expected classes: the child beneath each group
// is a separate scored observation, so copy identity and supporting
// occurrence matching key on the canonical entry plus this effective
// assertion, never on the entry alone. The key is structural (type
// and value, plus the rendered value recorded on the occurrence),
// not object identity: after a JSON reload the flattened copy
// carries its own assertion object while the genuine occurrence
// inherits the group's, and the two must still match. Assertions
// with equal type and value are the same calibration observation,
// so merging them is exact for counting; the key does not carry
// threshold, provider, or weight. An absent assertion is one
// constant key. Serialization never throws on untrusted metadata:
// a cycle records a circular marker, a value with no enumerable
// keys records an empty object, and a value whose serialization
// throws (a BigInt, a throwing getter) falls back to its typeof.
function assertionValueKey(value: unknown, seen = new Set<object>()): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? typeof value;
  }
  if (seen.has(value)) {
    return '"[Circular]"';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => assertionValueKey(item, seen)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${assertionValueKey(record[key], seen)}`)
      .join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

// Assertion keys by assertion object, for string values: every
// descendant of a group inherits the same assertion, and a script
// value can be kilobytes, so serializing it per descendant made
// recording quadratic in memory and time for a small result. The
// cached entry validates type, value, and rendered value, so a
// mutated assertion recomputes. Object values cache by identity
// within one traversal phase: serializing a large schema per
// descendant multiplied descendant count by schema size. The
// phase cache clears at each aggregation and after a scoring
// callback returns, so in-place mutation across those
// boundaries recomputes.
const assertionKeyCache = new Map<
  object,
  { type: unknown; value: unknown; rendered: string | undefined; key: string }
>();

function effectiveAssertionKey(
  assertion: GradingResult['assertion'],
  renderedAssertionValue?: unknown,
): string {
  const rendered = typeof renderedAssertionValue === 'string' ? renderedAssertionValue : undefined;
  if (!assertion && rendered === undefined) {
    return '';
  }
  if (assertion && typeof assertion === 'object') {
    const assertionObject = assertion as { type?: unknown; value?: unknown };
    const cached = assertionKeyCache.get(assertion);
    if (
      cached &&
      cached.type === assertionObject.type &&
      cached.value === assertionObject.value &&
      cached.rendered === rendered
    ) {
      return cached.key;
    }
    let cachedValueKey: string;
    try {
      // Classifier identity keys on the effective expected
      // label: normalizing a templated value to its rendered
      // label does not change the expected class.
      cachedValueKey =
        assertionObject.type === 'classifier' && rendered !== undefined
          ? assertionValueKey(rendered)
          : assertionValueKey(assertionObject.value);
    } catch {
      cachedValueKey = typeof assertionObject.value;
    }
    const key = JSON.stringify([
      assertionObject.type ?? null,
      cachedValueKey,
      assertionObject.type === 'classifier' ? null : (rendered ?? null),
    ]);
    assertionKeyCache.set(assertion, {
      type: assertionObject.type,
      value: assertionObject.value,
      rendered,
      key,
    });
    return key;
  }
  const fallback = assertion as { type?: unknown; value?: unknown } | undefined;
  let valueKey: string;
  try {
    valueKey =
      fallback?.type === 'classifier' && rendered !== undefined
        ? assertionValueKey(rendered)
        : assertionValueKey(fallback?.value);
  } catch {
    valueKey = typeof fallback?.value;
  }
  return JSON.stringify([
    fallback?.type ?? null,
    valueKey,
    fallback?.type === 'classifier' ? null : (rendered ?? null),
  ]);
}

// The assertion an entry is scored under, with the rendered
// value recorded beside that assertion: a flattened copy that
// inherits a templated assertion also carries its rendered
// label, while the original child beneath the parent carries
// neither, so identity keys must inherit the label along with
// the assertion or the copy and the original stop matching. A
// descendant with its own assertion starts a fresh context
// from its own metadata, exactly as summaries inherit it.
interface InheritedAssertionContext {
  assertion: GradingResult['assertion'];
  renderedAssertionValue?: string;
}

// Contexts are read-only. The cache keys on the assertion
// object alone and compares the rendered value, so the
// latest context per assertion object is shared: every
// provenance walk asks for the context of every entry it
// visits, and allocating a fresh object per visit made
// wide lists pay garbage collection for no verdict. Only
// the latest rendered value is retained per assertion: a
// templated assertion reused across grading runs renders
// a fresh value each run, and keeping every rendered
// value ever seen would retain each discarded rendered
// script body for as long as the assertion object lives
// in a test configuration. Alternating rendered values
// allocate a new context; consumers key contexts by
// their assertion key string, never by object identity,
// so that costs allocation only.
const assertionContextCache = new WeakMap<object, InheritedAssertionContext>();

function internedAssertionContext(
  assertion: GradingResult['assertion'],
  rendered: string | undefined,
): InheritedAssertionContext {
  if (!assertion || typeof assertion !== 'object') {
    return {
      assertion,
      ...(rendered !== undefined && { renderedAssertionValue: rendered }),
    };
  }
  const cached = assertionContextCache.get(assertion);
  if (cached && cached.renderedAssertionValue === rendered) {
    return cached;
  }
  const context: InheritedAssertionContext = {
    assertion,
    ...(rendered !== undefined && { renderedAssertionValue: rendered }),
  };
  assertionContextCache.set(assertion, context);
  return context;
}

function assertionContext(
  node: GradingResult,
  inherited?: InheritedAssertionContext,
): InheritedAssertionContext | undefined {
  const rendered = node.metadata?.renderedAssertionValue;
  if (node.assertion) {
    return internedAssertionContext(
      node.assertion,
      typeof rendered === 'string' ? rendered : undefined,
    );
  }
  if (!inherited) {
    return undefined;
  }
  return typeof rendered === 'string'
    ? internedAssertionContext(inherited.assertion, rendered)
    : inherited;
}

// The context a node's children inherit. A promoted verdict
// assertion aliases one retained component observation; it
// does not define an assertion context for the retained
// list, so children of a promoted node keep only the
// context from above that node, exactly as flattening and
// the summary traversal read them. Indexing the retained
// group under the promoted assertion instead left its
// emitted copy, which correctly carries no assertion,
// looking genuine beside it and counted its classifier
// twice on re-aggregation.
function childAssertionContext(
  node: GradingResult,
  inherited?: InheritedAssertionContext,
): InheritedAssertionContext | undefined {
  return node.metadata?.promotedComponentResult === true ||
    node.metadata?.promotedComponentChildContext === true
    ? inherited
    : assertionContext(node, inherited);
}

function assertionContextKey(context: InheritedAssertionContext | undefined): string {
  return effectiveAssertionKey(context?.assertion, context?.renderedAssertionValue);
}

// The assertion an entry is scored under: its own, or the nearest
// ancestor's, exactly as summaries inherit it.
function occurrenceAssertionKey(
  entry: GradingResult,
  inherited?: InheritedAssertionContext,
): string {
  const context = assertionContext(entry, inherited);
  if (context) {
    return assertionContextKey(context);
  }
  // No assertion anywhere on the path: a rendered value recorded
  // on the entry itself still distinguishes its occurrence.
  return effectiveAssertionKey(undefined, entry.metadata?.renderedAssertionValue);
}

// Memo key for a traversal state that expands a node's
// children: the assertion the node itself is scored under
// paired with the context its children inherit. A promoted
// node's own assertion aliases a retained component and does
// not define its children's context, so the same promoted
// aggregate retained directly and under a javascript wrapper
// has one own key but two child inheritances. Keying a
// visited or expansion memo on the own key alone merges
// those occurrences, indexes only one descendant context,
// and leaves a redundant emitted copy genuine. Identity
// matching keeps using occurrenceAssertionKey alone; only
// state that expands children uses this pair.
// Interned identifiers for assertion-context keys: a large
// assertion value makes its key string tens of kilobytes, and
// serializing the pair on every provenance visit multiplied
// descendant count by assertion payload size. Each distinct
// key string earns one small identifier; a context object
// caches its identifier beside the exact key string it was
// earned under, so a mutated assertion value re-earns it.
const assertionKeyIds = new Map<string, number>();
const contextKeyIds = new WeakMap<InheritedAssertionContext, { key: string; id: number }>();
let nextAssertionKeyId = 1;
function assertionKeyId(key: string): number {
  let id = assertionKeyIds.get(key);
  if (id === undefined) {
    // Bound retention of key strings (a rendered script body
    // can be one) in a long-lived process: identifiers stay
    // monotonic across a clear, so a re-earned key can split
    // a memo but never collide with a live one.
    if (assertionKeyIds.size >= 8192) {
      assertionKeyIds.clear();
    }
    id = nextAssertionKeyId++;
    assertionKeyIds.set(key, id);
  }
  return id;
}
function contextKeyId(context: InheritedAssertionContext | undefined): number {
  if (!context) {
    return 0;
  }
  const key = assertionContextKey(context);
  const cached = contextKeyIds.get(context);
  if (cached && cached.key === key) {
    return cached.id;
  }
  const id = key === '' ? 0 : assertionKeyId(key);
  contextKeyIds.set(context, { key, id });
  return id;
}
function occurrenceStateKey(entry: GradingResult, inherited?: InheritedAssertionContext): string {
  const ownContext = assertionContext(entry, inherited);
  const ownId = ownContext
    ? contextKeyId(ownContext)
    : assertionKeyId(effectiveAssertionKey(undefined, entry.metadata?.renderedAssertionValue));
  return `${ownId}:${contextKeyId(childAssertionContext(entry, inherited))}`;
}

// Metadata for a flattened copy carrying the rendered label of
// the assertion it inherited: the child's own metadata entries
// survive, and so does its container type. Only a plain object,
// an array, or absent metadata can carry the label without
// changing shape; spreading an array into a plain object, or
// replacing null or primitive metadata with an object, would
// hand the scorer a different container than the grader
// returned, so those stay exactly as they were and the label
// does not travel on them.
function withInheritedRenderedAssertionValue(
  entry: GradingResult,
  renderedAssertionValue: string,
): GradingResult['metadata'] {
  const metadata = entry.metadata;
  if (metadata === undefined) {
    return { renderedAssertionValue };
  }
  if (Array.isArray(metadata)) {
    const clone = [...metadata] as unknown as Record<string, unknown>;
    Object.assign(clone, metadata);
    clone.renderedAssertionValue = renderedAssertionValue;
    return clone as GradingResult['metadata'];
  }
  if (!hasStampableMetadata(entry)) {
    return metadata;
  }
  return { ...metadata, renderedAssertionValue };
}

const savedCopyEntries = new WeakMap<Map<GradingResult, GradingResult>, Set<GradingResult>>();

function isSavedCopyEntry(
  entry: GradingResult,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): boolean {
  if (!savedCopyOriginals.has(entry)) {
    return false;
  }
  const recorded = savedCopyEntries.get(savedCopyOriginals);
  return recorded === undefined || recorded.has(entry);
}

function isLegacySavedCopy(
  entry: GradingResult,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): boolean {
  return savedCopyOriginals.get(entry) === entry;
}

// A fresh copy of a legacy copy is legacy too: its canonical
// identity is the legacy copy itself, whose original was never
// recorded, so no surviving occurrence can settle it either way.
function isLegacyCanonical(
  entry: GradingResult,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): boolean {
  return isLegacySavedCopy(
    canonicalWithSaved(entry, resolveIdentity, savedCopyOriginals),
    savedCopyOriginals,
  );
}

// Index path resolution inside one aggregate's component list.
// Saved metadata is untrusted input: a custom grader or scorer can
// forge it, so every segment must be a non-negative integer and
// every step must land on an entry object, or the path resolves to
// nothing and the provenance carrying it is ignored wholesale.
function resolveIndexPath(components: GradingResult[], path: unknown): GradingResult | undefined {
  if (!Array.isArray(path) || path.length === 0) {
    return undefined;
  }
  let current: GradingResult | undefined;
  let list: unknown = components;
  for (const segment of path) {
    if (!Number.isInteger(segment) || segment < 0 || !Array.isArray(list)) {
      return undefined;
    }
    current = list[segment];
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    list = current.componentResults;
  }
  return current;
}

function recordedCopyPaths(owner: GradingResult): Set<string> {
  const paths = new Set<string>();
  const direct = owner.metadata?.componentResultsCopyEntries;
  if (Array.isArray(direct)) {
    for (const index of direct) {
      if (Number.isInteger(index) && index >= 0) {
        paths.add(`${index}`);
      }
    }
  }
  const nested = owner.metadata?.componentResultsNestedCopyEntries;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    for (const [savedPath, savedIndexes] of Object.entries(nested)) {
      if (!Array.isArray(savedIndexes)) {
        continue;
      }
      for (const index of savedIndexes) {
        if (Number.isInteger(index) && index >= 0) {
          paths.add(savedPath === '' ? `${index}` : `${savedPath}.${index}`);
        }
      }
    }
  }
  return paths;
}

// Whether a provenance original names a different
// evaluation than its copy: both entries carry an assertion
// value and the values differ. An edited original path must
// not pair the copy with that entry; the whole record falls
// back to the legacy reading instead of recounting or
// suppressing by the edit. A copy inheriting a wrapper
// assertion beside an unannotated original carries no value
// on the original side and still validates.
function provenanceOriginalEdited(copy: GradingResult, original: GradingResult): boolean {
  return (
    copy.assertion?.value !== undefined &&
    original.assertion?.value !== undefined &&
    !sameAssertionValue(copy.assertion.value, original.assertion.value)
  );
}

// Validated copy-to-original provenance for one aggregate, or
// undefined when the aggregate carries none or it does not check
// out: copy paths must name exactly the recorded copy entries, each
// original must resolve inside the same list, differ from its copy,
// and sit outside the copy's own subtree. Any failure makes the
// whole array legacy, never a partial reading.
function validatedCopyProvenance(
  owner: GradingResult,
): Map<string, { copy: GradingResult; original: GradingResult }> | undefined {
  const provenance = owner.metadata?.componentResultCopyProvenance;
  if (!Array.isArray(provenance) || !Array.isArray(owner.componentResults)) {
    return undefined;
  }
  const recorded = recordedCopyPaths(owner);
  if (provenance.length !== recorded.size) {
    return undefined;
  }
  const resolved = new Map<string, { copy: GradingResult; original: GradingResult }>();
  const seenCopyPaths = new Set<string>();
  for (const entry of provenance) {
    if (!entry || typeof entry !== 'object') {
      return undefined;
    }
    const { copyPath, originalPath } = entry as {
      copyPath?: unknown;
      originalPath?: unknown;
    };
    if (!Array.isArray(copyPath) || !(Array.isArray(originalPath) || originalPath === null)) {
      return undefined;
    }
    const copyKey = copyPath.join('.');
    if (!recorded.has(copyKey) || seenCopyPaths.has(copyKey)) {
      return undefined;
    }
    seenCopyPaths.add(copyKey);
    if (originalPath === null) {
      const legacyCopy = resolveIndexPath(owner.componentResults, copyPath);
      if (!legacyCopy) {
        return undefined;
      }
      resolved.set(copyKey, { copy: legacyCopy, original: legacyCopy });
      continue;
    }
    if (
      copyPath.length === originalPath.length &&
      copyPath.every((segment, index) => segment === originalPath[index])
    ) {
      return undefined;
    }
    if (
      originalPath.length > copyPath.length &&
      copyPath.every((segment, index) => segment === originalPath[index])
    ) {
      return undefined;
    }
    const copy = resolveIndexPath(owner.componentResults, copyPath);
    const original = resolveIndexPath(owner.componentResults, originalPath);
    if (!copy || !original || copy === original) {
      return undefined;
    }
    if (provenanceOriginalEdited(copy, original)) {
      return undefined;
    }
    resolved.set(copyKey, { copy, original });
  }
  return resolved;
}

// A recorded copy-index list from stored metadata, or undefined
// when the value is not an index list at all. A present list,
// including an empty one, is a record: an ancestor aggregate that
// refreshed an embedded list and recorded no copies there has
// settled that list's roles, whatever older record the embedded
// aggregate still carries.
function savedCopyIndexes(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((index) => Number.isInteger(index) && index >= 0);
}

// Copy roles an ancestor aggregate recorded for one nested list,
// with each copy's original already resolved in the ancestor's
// list. A null original is a legacy copy: the ancestor recorded
// indexes only, or an explicit null provenance entry, so no
// original was ever recorded for it.
interface CopyRoleOverride {
  indexes: number[];
  originals: Map<number, GradingResult | null>;
}

// Saved copy identity resolved before a scorer runs, from the
// provenance each aggregate recorded with its copy roles. An
// aggregate reloaded from persistence keeps those paths, so each
// saved copy resolves positionally to the exact original occurrence
// it stands for, at any nesting depth, and roles then follow the
// entry objects wherever the scorer moves them. Aggregates stored
// before provenance recording carry indexes only: their copies map
// to themselves as legacy copies, whose recorded roles stay
// authoritative for lists this aggregation does not mutate, and
// whose role follows the entry object when it does. No content
// matching runs here: identical evaluations are indistinguishable
// by content, and pairing them by resemblance is what made deeper
// reload shapes double count.
// Whether a descendant of a copied group still stands for the
// descendant at the same position in the original group: same
// assertion, same classification, same rendered value, and the
// same component shape below. A scorer that reordered or extended
// only the copied group before it was saved breaks the positional
// pairing, and mapping by position alone would give two different
// evaluations one canonical identity and skip a genuine leaf.
type DescendantIdentityCache = Map<GradingResult, Map<GradingResult, boolean>>;

// Assertion values compare structurally: an array or object
// value reloaded from persistence is a distinct object with the
// same contents, and reference comparison would reject pairing
// the descendant subtree it sits on with its original. A
// function value has no persisted form, so it still compares
// by reference alone.
function sameAssertionValue(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (typeof left === 'function' || typeof right === 'function') {
    return false;
  }
  if (typeof left !== typeof right || left === null || right === null) {
    return false;
  }
  try {
    // A nested function, a bigint, or a non-plain object has no
    // persisted form either: stringifying would drop it or
    // throw, so decline to pair instead of comparing what is
    // left. Key order differences also decline, which is the
    // conservative reading; a JSON round trip preserves order.
    const persisted = (_key: string, value: unknown): unknown => {
      if (typeof value === 'function' || typeof value === 'bigint') {
        throw new TypeError('not a persisted assertion value');
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new TypeError('not a persisted assertion value');
        }
      }
      return value;
    };
    return JSON.stringify(left, persisted) === JSON.stringify(right, persisted);
  } catch {
    return false;
  }
}

// Pair equivalence is memoized in the cache shared by every copy
// registration in one snapshot, and each pair is settled bottom-up
// once: the pairing walk asks about every descendant pair, so
// rescanning the remaining subtree for each question made
// restoring a large copied branch quadratic in its size.
function sameDescendantIdentity(
  a: GradingResult,
  b: GradingResult,
  cache: DescendantIdentityCache,
): boolean {
  const cached = cache.get(a)?.get(b);
  if (cached !== undefined) {
    return cached;
  }
  const visiting = new Map<GradingResult, Set<GradingResult>>();
  let result = false;
  const stack: { left: GradingResult; right: GradingResult; expanded?: boolean }[] = [
    { left: a, right: b },
  ];
  while (stack.length > 0) {
    const { left, right, expanded } = stack.pop()!;
    if (cache.get(left)?.has(right)) {
      continue;
    }
    if (!expanded) {
      let partners = visiting.get(left);
      if (partners?.has(right)) {
        // A cycle back to a pair already being settled adds no
        // new descendant to compare; the outer frame settles it.
        continue;
      }
      if (!partners) {
        partners = new Set();
        visiting.set(left, partners);
      }
      partners.add(right);
      stack.push({ left, right, expanded: true });
      const leftChildren = left.componentResults;
      const rightChildren = right.componentResults;
      if (
        Array.isArray(leftChildren) &&
        Array.isArray(rightChildren) &&
        leftChildren.length === rightChildren.length
      ) {
        for (let index = 0; index < leftChildren.length; index++) {
          const leftChild = leftChildren[index];
          const rightChild = rightChildren[index];
          if (
            leftChild &&
            typeof leftChild === 'object' &&
            rightChild &&
            typeof rightChild === 'object'
          ) {
            stack.push({ left: leftChild, right: rightChild });
          }
        }
      }
      continue;
    }
    visiting.get(left)?.delete(right);
    // A pair settled while a child pair is still open, through a
    // cycle back to an ancestor pair, or while a child pair was
    // itself left uncached for that reason, is not cached: the
    // ancestor can still settle as different, and a cached same
    // would then pair a genuine leaf as a copy in a later
    // registration. The settled value still answers this call.
    let cacheable = true;
    let same =
      left.assertion?.type === right.assertion?.type &&
      sameAssertionValue(left.assertion?.value, right.assertion?.value) &&
      left.metadata?.renderedAssertionValue === right.metadata?.renderedAssertionValue &&
      JSON.stringify(left.metadata?.classification) ===
        JSON.stringify(right.metadata?.classification);
    const leftChildren = left.componentResults;
    const rightChildren = right.componentResults;
    if (Array.isArray(leftChildren) !== Array.isArray(rightChildren)) {
      same = false;
    } else if (Array.isArray(leftChildren) && Array.isArray(rightChildren)) {
      if (leftChildren.length === rightChildren.length) {
        for (let index = 0; index < leftChildren.length && same; index++) {
          const leftChild = leftChildren[index];
          const rightChild = rightChildren[index];
          if (
            !leftChild ||
            typeof leftChild !== 'object' ||
            !rightChild ||
            typeof rightChild !== 'object'
          ) {
            same = false;
          } else {
            // A child pair still being settled is a cycle back
            // to an ancestor pair, which the ancestor frame
            // settles; it does not break this pair on its own.
            const childSame = cache.get(leftChild)?.get(rightChild);
            if (childSame === undefined) {
              cacheable = false;
            } else if (childSame === false) {
              same = false;
            }
          }
        }
      } else {
        same = false;
      }
    }
    if (left === a && right === b) {
      result = same;
    }
    if (cacheable) {
      let partners = cache.get(left);
      if (!partners) {
        partners = new Map();
        cache.set(left, partners);
      }
      partners.set(right, same);
    }
  }
  return result;
}

function snapshotSavedNestedCopyOriginals(
  roots: GradingResult[],
): Map<GradingResult, GradingResult> {
  const savedOriginals = new Map<GradingResult, GradingResult>();
  const recordedCopies = new Set<GradingResult>();
  savedCopyEntries.set(savedOriginals, recordedCopies);
  const legacyCopies = new Set<GradingResult>();
  const seen = new Set<GradingResult>();
  const descendantIdentityCache: DescendantIdentityCache = new Map();

  function pairDescendantIdentity(copyChild: GradingResult, originalChild: GradingResult): void {
    // When the recorded holder is the serialized
    // clone, the copy side of the pairing holds the
    // live entries and the original side holds their
    // clones. Mapping the live leaf onto its clone
    // then split its canonical identity from the
    // other clone of the same leaf, so support from
    // one group matched only the copy emitted beside
    // that group. The side already carrying a stable
    // recorded identity is the live original the
    // other side stands for, so the clone descendant
    // maps onto it instead.
    if (copyChild === originalChild) {
      // Shared descendant object: no identity change
      // to record, and a self mapping would read as
      // a legacy copy.
    } else if (
      !flattenedCopyOriginals.has(copyChild) &&
      !flattenedCopyOriginals.has(originalChild) &&
      existingEntryIdentity(copyChild) &&
      !existingEntryIdentity(originalChild)
    ) {
      if (!savedOriginals.has(originalChild)) {
        savedOriginals.set(originalChild, copyChild);
      }
    } else if (!flattenedCopyOriginals.has(copyChild) && !savedOriginals.has(copyChild)) {
      savedOriginals.set(copyChild, originalChild);
    }
    // The genuine descendant inside a serialized
    // aggregate stands for the deep original its
    // paired copy descendant was emitted from, as the
    // top-level pairing above already records for the
    // copy itself. Without the reverse mapping the
    // genuine leaf inside the clone kept its own
    // canonical identity, so support from it never
    // matched the copy beside the aggregate and that
    // copy counted again at the next flattening. A
    // descendant that is itself a flattened copy keeps
    // its own recorded role instead.
    const deepOriginal = flattenedOriginal(copyChild);
    if (
      deepOriginal &&
      deepOriginal !== originalChild &&
      !flattenedCopyOriginals.has(originalChild)
    ) {
      savedOriginals.set(originalChild, deepOriginal);
    }
    // A descendant already paired to a deep original
    // in an earlier registration carries that identity
    // to its pair here: the leaf clone inside a
    // serialized aggregate pairs with the leaf clone
    // inside the live aggregate, whose own pairing
    // already named the pre-serialization leaf, and
    // without propagation the serialized clone kept a
    // separate canonical identity no retained copy
    // matched.
    if (!flattenedCopyOriginals.has(originalChild) && savedOriginals.has(copyChild)) {
      const pairedCanonical = canonicalWithSaved(copyChild, identityResolve, savedOriginals);
      if (
        pairedCanonical !== originalChild &&
        !recordedCopies.has(pairedCanonical) &&
        !flattenedCopyOriginals.has(pairedCanonical)
      ) {
        savedOriginals.set(originalChild, pairedCanonical);
      }
    }
    if (!flattenedCopyOriginals.has(copyChild) && savedOriginals.has(originalChild)) {
      const pairedCanonical = canonicalWithSaved(originalChild, identityResolve, savedOriginals);
      if (
        pairedCanonical !== copyChild &&
        !recordedCopies.has(pairedCanonical) &&
        !flattenedCopyOriginals.has(pairedCanonical)
      ) {
        savedOriginals.set(copyChild, pairedCanonical);
      }
    }
  }

  function registerCopy(copy: GradingResult, original: GradingResult): void {
    recordedCopies.add(copy);
    // A self pairing records no identity change; mapping
    // the entry onto itself would read as a legacy copy
    // whose original was never recorded.
    if (copy !== original && !flattenedCopyOriginals.has(copy) && !savedOriginals.has(copy)) {
      savedOriginals.set(copy, original);
    }
    // A live flattened copy retained beside a serialized
    // group: the saved provenance pairs the copy with the
    // leaf clone inside the returned group, while the
    // copy's canonical identity is the pre-serialization
    // leaf. Mapping the clone original onto that leaf
    // gives the supporting occurrence inside the returned
    // group the copy's canonical identity, exactly as the
    // live leaf inside a live group already has it;
    // without the mapping a later aggregation counted the
    // already-skipped copy again beside the clone. The
    // clone is not a recorded copy, so it keeps supporting
    // as the genuine occurrence it is.
    const flattenedOriginalEntry = flattenedOriginal(copy);
    if (
      flattenedOriginalEntry &&
      original !== flattenedOriginalEntry &&
      !flattenedCopyOriginals.has(original)
    ) {
      savedOriginals.set(original, flattenedOriginalEntry);
    }
    if (copy === original) {
      return;
    }
    // Descendants of a copied group are distinct objects after
    // reload, but they stand for the corresponding descendants
    // of the original group. Mapping them in parallel gives a
    // leaf copy beside the group the same canonical identity
    // as the leaf inside the copied group, so removing the
    // genuine group scores the evaluation once through the
    // copied group instead of again through the leaf copy.
    const pairs: [GradingResult, GradingResult][] = [[copy, original]];
    const paired = new Set<GradingResult>();
    while (pairs.length > 0) {
      const [copyNode, originalNode] = pairs.pop()!;
      if (paired.has(copyNode)) {
        continue;
      }
      paired.add(copyNode);
      const copyChildren = copyNode.componentResults;
      const originalChildren = originalNode.componentResults;
      if (!Array.isArray(copyChildren) || !Array.isArray(originalChildren)) {
        continue;
      }
      const shared = Math.min(copyChildren.length, originalChildren.length);
      for (let index = 0; index < shared; index++) {
        const copyChild = copyChildren[index];
        const originalChild = originalChildren[index];
        if (
          copyChild &&
          typeof copyChild === 'object' &&
          originalChild &&
          typeof originalChild === 'object'
        ) {
          if (!sameDescendantIdentity(copyChild, originalChild, descendantIdentityCache)) {
            continue;
          }
          pairDescendantIdentity(copyChild, originalChild);
          pairs.push([copyChild, originalChild]);
        }
      }
    }
  }

  function registerLegacyCopy(copy: GradingResult): void {
    if (!flattenedCopyOriginals.has(copy)) {
      legacyCopies.add(copy);
    }
  }

  // Effective copy roles are computed top-down. An ancestor
  // aggregate's nested record for a list is the later record of
  // that list, so it overrides the list owner's own older record
  // and any nearer ancestor's: when an outer scorer removed a
  // flattened child and recorded no copies in the embedded list,
  // the embedded aggregate's stale index must not map the genuine
  // entry that moved into that index to the removed copy's
  // original on a later pass. Overrides are keyed by index path
  // relative to the node being visited, '' for its own list, and
  // the outermost record addressing a path wins. A list no
  // ancestor addresses keeps its owner's own record, and the
  // owner's nested record still governs deeper lists no ancestor
  // addresses. A node shared under two parents with conflicting
  // overrides keeps the first registration in traversal order:
  // the registry is keyed by entry, so it cannot hold both roles.
  interface SnapshotFrame {
    node: GradingResult;
    overrides: Map<string, CopyRoleOverride>;
  }
  const emptyOverrides = new Map<string, CopyRoleOverride>();
  const stack: SnapshotFrame[] = roots.map((node) => ({ node, overrides: emptyOverrides }));
  while (stack.length > 0) {
    const { node, overrides } = stack.pop()!;
    if (!node || typeof node !== 'object' || seen.has(node)) {
      continue;
    }
    seen.add(node);
    const components = Array.isArray(node.componentResults) ? node.componentResults : undefined;
    const provenance = validatedCopyProvenance(node);
    // This node's own record for deeper lists, as overrides for
    // the children holding those lists, unless an ancestor record
    // already addresses the same list.
    const ownDeeper = new Map<string, CopyRoleOverride>();
    if (provenance) {
      for (const [copyKey, { original }] of provenance) {
        const segments = copyKey.split('.').map(Number);
        if (segments.length < 2) {
          continue;
        }
        const ownerPath = segments.slice(0, -1).join('.');
        let override = ownDeeper.get(ownerPath);
        if (!override) {
          override = { indexes: [], originals: new Map() };
          ownDeeper.set(ownerPath, override);
        }
        const index = segments[segments.length - 1];
        override.indexes.push(index);
        // A validated null original resolves to the copy itself;
        // that is the legacy reading, recorded as null here.
        const copy = components ? resolveIndexPath(components, segments) : undefined;
        override.originals.set(index, original === copy ? null : original);
      }
      // The nested record written beside the provenance also
      // settles lists the provenance names no copy in, an empty
      // list included: without this, an ancestor record holding
      // one recorded copy elsewhere would leave an embedded list
      // it settled as copy free to its own older record. Indexes
      // the provenance does not name are legacy copies.
      const savedNested = node.metadata?.componentResultsNestedCopyEntries;
      if (savedNested && typeof savedNested === 'object' && !Array.isArray(savedNested)) {
        for (const [savedPath, savedIndexes] of Object.entries(savedNested)) {
          const indexes = savedCopyIndexes(savedIndexes);
          if (!indexes || savedPath === '') {
            continue;
          }
          if (!savedPath.split('.').every((segment) => /^\d+$/.test(segment))) {
            continue;
          }
          const existing = ownDeeper.get(savedPath);
          if (existing) {
            const known = new Set(existing.indexes);
            for (const index of indexes) {
              if (!known.has(index)) {
                known.add(index);
                existing.indexes.push(index);
              }
            }
          } else {
            ownDeeper.set(savedPath, { indexes, originals: new Map() });
          }
        }
      }
    } else {
      const savedNested = node.metadata?.componentResultsNestedCopyEntries;
      if (savedNested && typeof savedNested === 'object' && !Array.isArray(savedNested)) {
        for (const [savedPath, savedIndexes] of Object.entries(savedNested)) {
          const indexes = savedCopyIndexes(savedIndexes);
          if (!indexes || savedPath === '') {
            continue;
          }
          if (!savedPath.split('.').every((segment) => /^\d+$/.test(segment))) {
            continue;
          }
          ownDeeper.set(savedPath, { indexes, originals: new Map() });
        }
      }
    }
    const ownListOverride = overrides.get('');
    if (ownListOverride) {
      // The ancestor record settles this list, indexes alone
      // included: the owner's own direct record and provenance
      // for it are not registered at all.
      if (components) {
        for (const index of ownListOverride.indexes) {
          const copy = components[index];
          if (!copy || typeof copy !== 'object') {
            continue;
          }
          const original = ownListOverride.originals.get(index);
          if (original) {
            registerCopy(copy, original);
          } else {
            registerLegacyCopy(copy);
          }
        }
      }
    } else if (provenance) {
      for (const [copyKey, { copy, original }] of provenance) {
        if (copyKey.includes('.')) {
          continue;
        }
        if (original === copy) {
          registerLegacyCopy(copy);
        } else {
          registerCopy(copy, original);
        }
      }
    } else if (components) {
      const directIndexes = [
        ...(savedCopyIndexes(node.metadata?.componentResultsCopyEntries) ?? []),
        ...(savedCopyIndexes(
          (
            node.metadata?.componentResultsNestedCopyEntries as Record<string, unknown> | undefined
          )?.[''],
        ) ?? []),
      ];
      for (const index of directIndexes) {
        const copy = components[index];
        if (copy && typeof copy === 'object') {
          registerLegacyCopy(copy);
        }
      }
    }
    if (components) {
      // Overrides for each child: ancestor records rebased under
      // the child's index first, since the outermost record wins,
      // then this node's own deeper records where no ancestor
      // record addresses the same list.
      const childOverrides = new Map<number, Map<string, CopyRoleOverride>>();
      const addOverride = (path: string, override: CopyRoleOverride): void => {
        const dot = path.indexOf('.');
        const childIndex = Number(dot >= 0 ? path.slice(0, dot) : path);
        if (!Number.isInteger(childIndex) || childIndex < 0) {
          return;
        }
        const rest = dot >= 0 ? path.slice(dot + 1) : '';
        let forChild = childOverrides.get(childIndex);
        if (!forChild) {
          forChild = new Map();
          childOverrides.set(childIndex, forChild);
        }
        if (!forChild.has(rest)) {
          forChild.set(rest, override);
        }
      };
      for (const [path, override] of overrides) {
        if (path !== '') {
          addOverride(path, override);
        }
      }
      for (const [path, override] of ownDeeper) {
        addOverride(path, override);
      }
      for (let index = 0; index < components.length; index++) {
        stack.push({
          node: components[index],
          overrides: childOverrides.get(index) ?? emptyOverrides,
        });
      }
    }
  }
  for (const copy of legacyCopies) {
    recordedCopies.add(copy);
    if (!savedOriginals.has(copy) && !flattenedCopyOriginals.has(copy)) {
      savedOriginals.set(copy, copy);
    }
  }
  return savedOriginals;
}

// Child positions in a returned parent list by every
// identity a retained copy may name its original by: the
// resolved entry, its canonical identity (which follows
// saved provenance and the live-copy clone mapping to the
// pre-serialization leaf), and the flattened original. A
// live copy beside a cloned group names the leaf itself,
// while the child inside the returned group clone is that
// leaf's clone; keying only on the resolved child missed
// the holder and provenance fell back to the first genuine
// occurrence under a sibling group.
function childPositionsByIdentity(
  children: GradingResult[],
  resolveIdentity: ResolveIdentity,
  canonicalOf: (entry: GradingResult) => GradingResult,
): Map<GradingResult, number[]> {
  const positionsByIdentity = new Map<GradingResult, number[]>();
  // Children come from a normalized returned tree, which
  // already drops non-object entries, so every child here
  // is an entry object.
  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    const identities = new Set([
      resolveIdentity(child),
      canonicalOf(child),
      flattenedOriginal(child),
    ]);
    for (const identity of identities) {
      if (!identity) {
        continue;
      }
      let positions = positionsByIdentity.get(identity);
      if (!positions) {
        positions = [];
        positionsByIdentity.set(identity, positions);
      }
      positions.push(index);
    }
  }
  return positionsByIdentity;
}

// Provenance paths for the copy roles just recorded on one list:
// each recorded copy, root or nested, paired with the first genuine
// occurrence of its canonical evaluation in traversal order, found
// by identity while skipping recorded copy subtrees. That occurrence
// is a supporting occurrence for the decision that skipped the
// copy. A copy with no genuine occurrence left, or a legacy copy
// whose original was never recorded, gets a null original path, so
// the other copies in the aggregate keep their exact provenance
// instead of the whole record falling back to legacy.
function recordedCopyProvenance(
  components: GradingResult[],
  copyEntryIndexes: number[] | undefined,
  nestedCopyEntries: Record<string, number[]>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): Array<{ copyPath: number[]; originalPath: number[] | null }> | undefined {
  const copyPaths: number[][] = [];
  for (const index of copyEntryIndexes ?? []) {
    copyPaths.push([index]);
  }
  for (const [savedPath, indexes] of Object.entries(nestedCopyEntries)) {
    const prefix = savedPath === '' ? [] : savedPath.split('.').map(Number);
    for (const index of indexes) {
      copyPaths.push([...prefix, index]);
    }
  }
  if (copyPaths.length === 0) {
    return undefined;
  }
  // Resolve the recorded copies first and collect the occurrence
  // identities a genuine path is actually needed for: the canonical
  // entry plus the effective assertion the copy is scored under, so
  // a copy of a child shared by groups carrying different expected
  // classes records the occurrence beneath the matching group, not
  // whichever occurrence traversal reaches first. Legacy copies
  // need no path. Materializing a path for every node in the tree
  // instead made aggregation allocate depth-times-node count
  // ancestry arrays for a deep genuine branch no recorded copy
  // referenced. A needed identity that no longer occurs keeps the
  // walk going to the end of the tree, and the recorded paths
  // themselves cost copies times depth, which the output carries.
  const canonicalCache = new Map<GradingResult, GradingResult>();
  const canonicalOf = (entry: GradingResult): GradingResult => {
    let canonical = canonicalCache.get(entry);
    if (!canonical) {
      canonical = canonicalWithSaved(entry, resolveIdentity, savedCopyOriginals);
      canonicalCache.set(entry, canonical);
    }
    return canonical;
  };
  interface CopyRecord {
    copyPath: number[];
    canonical: GradingResult;
    assertionKey: string;
    legacy: boolean;
    originParent?: GradingResult;
    originOriginal?: GradingResult;
    originChildIndex?: number;
    originParentRank?: number;
  }
  const records: CopyRecord[] = [];
  const needed = new Map<GradingResult, Map<string, number[] | undefined>>();
  let remaining = 0;
  for (const copyPath of copyPaths) {
    const copy = resolveIndexPath(components, copyPath);
    if (!copy) {
      return undefined;
    }
    // The effective assertion at the copy, inherited along its path.
    let inheritedContext: InheritedAssertionContext | undefined;
    let list: GradingResult[] | undefined = components;
    for (let position = 0; position < copyPath.length; position++) {
      const entry: GradingResult | undefined = list?.[copyPath[position]];
      if (!entry) {
        break;
      }
      if (position < copyPath.length - 1) {
        inheritedContext = childAssertionContext(entry, inheritedContext);
      }
      list = Array.isArray(entry.componentResults) ? entry.componentResults : undefined;
    }
    const legacy = isLegacyCanonical(copy, resolveIdentity, savedCopyOriginals);
    const canonical = canonicalOf(copy);
    const assertionKey = occurrenceAssertionKey(copy, inheritedContext);
    const resolvedCopy = resolveIdentity(copy);
    records.push({
      copyPath,
      canonical,
      assertionKey,
      legacy,
      originParent: flattenedOriginParent(flattenedCopyOriginParents.get(resolvedCopy)),
      originChildIndex: flattenedCopyOriginParents.get(resolvedCopy)?.childIndex,
      originParentRank: flattenedCopyOriginParents.get(resolvedCopy)?.parentRank,
      originOriginal: flattenedOriginal(resolvedCopy),
    });
    if (!legacy) {
      let byAssertion = needed.get(canonical);
      if (!byAssertion) {
        byAssertion = new Map();
        needed.set(canonical, byAssertion);
      }
      if (!byAssertion.has(assertionKey)) {
        byAssertion.set(assertionKey, undefined);
        remaining++;
      }
    }
  }
  if (remaining > 0) {
    // Recorded copy paths as a trie, and genuine paths rebuilt from
    // parent pointers only for a needed identity when its first
    // genuine occurrence in traversal order is reached: carrying a
    // full path array or string per node makes a wide list beneath
    // a deep wrapper chain quadratic in the wrapper depth. The
    // traversal stops once every needed identity has its path; it
    // has no other side effect to skip. A shared subtree aliased
    // at every branch level would still expand once per
    // root to leaf path, so a subtree explored to exhaustion is
    // remembered under its assertion context and skipped copy
    // trie node, together with the ancestors above its root that
    // cut branches inside it. An alias revisited under the same
    // context with those cutting ancestors still above it holds
    // nothing new: every branch cut on the first pass is cut
    // again, by the trie, by an ancestor inside the subtree, or
    // by a remembered cutting ancestor, and every needed
    // identity on an explored branch was recorded then or
    // already had its path. Cutting ancestors are carried up
    // frame by frame, merging smaller sets into larger ones.
    interface SkippedTrie {
      terminal: boolean;
      children: Map<number, SkippedTrie>;
    }
    const skippedRoot: SkippedTrie = { terminal: false, children: new Map() };
    for (const copyPath of copyPaths) {
      let trie = skippedRoot;
      for (const segment of copyPath) {
        let next: SkippedTrie | undefined = trie.children.get(segment);
        if (!next) {
          next = { terminal: false, children: new Map() };
          trie.children.set(segment, next);
        }
        trie = next;
      }
      trie.terminal = true;
    }
    interface GenuineFrame {
      node: GradingResult;
      index: number;
      parent: GenuineFrame | undefined;
      trie: SkippedTrie | undefined;
      inheritedContext?: InheritedAssertionContext;
      depth: number;
      contextKey?: string;
      // Ancestors that cut a branch in this frame's subtree,
      // by the depth each ancestor sits at.
      cutAncestors?: Map<GradingResult, number>;
      exit?: boolean;
    }
    // Exhausted subtrees by node, assertion context, and
    // skipped copy trie node, each entry holding the cutting
    // ancestors above the subtree root on that pass.
    const exhausted = new Map<
      GradingResult,
      Map<string, Map<SkippedTrie | undefined, Set<GradingResult>[]>>
    >();
    const contextKeys = new WeakMap<InheritedAssertionContext, string>();
    const contextKeyOf = (context: InheritedAssertionContext | undefined): string => {
      if (!context) {
        return '';
      }
      let key = contextKeys.get(context);
      if (key === undefined) {
        key = assertionContextKey(context);
        contextKeys.set(context, key);
      }
      return key;
    };
    const isSubset = (subset: Set<GradingResult>, superset: Set<GradingResult>): boolean => {
      for (const ancestor of subset) {
        if (!superset.has(ancestor)) {
          return false;
        }
      }
      return true;
    };
    // The stored cutting ancestors of an exhausted entry this
    // visit may skip under, or undefined when no entry applies.
    const exhaustedCuts = (
      node: GradingResult,
      contextKey: string,
      trie: SkippedTrie | undefined,
      ancestors: Set<GradingResult>,
    ): Set<GradingResult> | undefined => {
      const entries = exhausted.get(node)?.get(contextKey)?.get(trie);
      return entries?.find((cutAncestors) => isSubset(cutAncestors, ancestors));
    };
    const markExhausted = (frame: GenuineFrame): void => {
      const { node, trie } = frame;
      if (!Array.isArray(node.componentResults) || node.componentResults.length === 0) {
        return;
      }
      const cutAncestors = new Set<GradingResult>();
      for (const [ancestor, depth] of frame.cutAncestors ?? []) {
        if (depth < frame.depth) {
          cutAncestors.add(ancestor);
        }
      }
      let byContext = exhausted.get(node);
      if (!byContext) {
        byContext = new Map();
        exhausted.set(node, byContext);
      }
      let byTrie = byContext.get(frame.contextKey ?? '');
      if (!byTrie) {
        byTrie = new Map();
        byContext.set(frame.contextKey ?? '', byTrie);
      }
      const entries = byTrie.get(trie) ?? [];
      if (!entries.some((entry) => isSubset(entry, cutAncestors))) {
        byTrie.set(trie, [
          ...entries.filter((entry) => !isSubset(cutAncestors, entry)),
          cutAncestors,
        ]);
      }
    };
    const ancestors = new Set<GradingResult>();
    const ancestorFrames = new Map<GradingResult, GenuineFrame>();
    const stack: GenuineFrame[] = [];
    for (let index = components.length - 1; index >= 0; index--) {
      stack.push({
        node: components[index],
        index,
        parent: undefined,
        trie: skippedRoot.children.get(index),
        inheritedContext: undefined,
        depth: 0,
      });
    }
    while (stack.length > 0 && remaining > 0) {
      const frame = stack.pop()!;
      const { node, trie, exit } = frame;
      if (!node || typeof node !== 'object') {
        continue;
      }
      if (exit) {
        ancestors.delete(node);
        ancestorFrames.delete(node);
        // Cuts by ancestors inside this subtree repeat on any
        // revisit through the subtree itself, so only cuts by
        // ancestors above the frame travel upward. Pruning the
        // internal entries here keeps the merged map bounded by
        // the path above the frame instead of growing with
        // every distinct cutting node in explored siblings.
        if (frame.cutAncestors) {
          for (const [ancestor, depth] of frame.cutAncestors) {
            if (depth >= frame.depth) {
              frame.cutAncestors.delete(ancestor);
            }
          }
        }
        // Mark before merging upward: when the parent adopts
        // this frame's map, the parent's own entries are copied
        // into it, and a stored set read after that merge
        // would carry cutting ancestors that only cut inside
        // this frame's siblings.
        markExhausted(frame);
        if (frame.parent && frame.cutAncestors) {
          const parentCuts = frame.parent.cutAncestors;
          if (parentCuts) {
            const [larger, smaller] =
              parentCuts.size >= frame.cutAncestors.size
                ? [parentCuts, frame.cutAncestors]
                : [frame.cutAncestors, parentCuts];
            for (const [ancestor, depth] of smaller) {
              larger.set(ancestor, depth);
            }
            frame.parent.cutAncestors = larger;
          } else {
            frame.parent.cutAncestors = frame.cutAncestors;
          }
        }
        continue;
      }
      if (trie?.terminal) {
        continue;
      }
      if (ancestors.has(node)) {
        const blocker = ancestorFrames.get(node);
        if (frame.parent && blocker) {
          frame.parent.cutAncestors ??= new Map();
          frame.parent.cutAncestors.set(node, blocker.depth);
        }
        continue;
      }
      // Leaves are never stored as exhausted, so they skip the
      // context key and memo check entirely.
      if (Array.isArray(node.componentResults) && node.componentResults.length > 0) {
        frame.contextKey = contextKeyOf(frame.inheritedContext);
        const storedCuts = exhaustedCuts(node, frame.contextKey, trie, ancestors);
        if (storedCuts) {
          // The skipped subtree's stored cuts cut branches
          // inside the parent too, so they travel up with the
          // parent: without them the parent could be marked
          // exhausted missing a cutting ancestor, and a later
          // visit to the parent without that ancestor above it
          // would skip a branch that visit would open. A cut
          // by the parent itself repeats through the parent
          // and stays behind.
          if (frame.parent) {
            for (const ancestor of storedCuts) {
              const depth = ancestorFrames.get(ancestor)?.depth;
              if (depth !== undefined && depth < frame.parent.depth) {
                frame.parent.cutAncestors ??= new Map();
                frame.parent.cutAncestors.set(ancestor, depth);
              }
            }
          }
          continue;
        }
      }
      const byAssertion = needed.get(canonicalOf(node));
      if (byAssertion) {
        const assertionKey = occurrenceAssertionKey(node, frame.inheritedContext);
        if (byAssertion.has(assertionKey) && byAssertion.get(assertionKey) === undefined) {
          const path: number[] = [];
          let current: GenuineFrame | undefined = frame;
          while (current) {
            path.push(current.index);
            current = current.parent;
          }
          path.reverse();
          byAssertion.set(assertionKey, path);
          remaining--;
          if (remaining === 0) {
            break;
          }
        }
      }
      ancestors.add(node);
      ancestorFrames.set(node, frame);
      frame.exit = true;
      stack.push(frame);
      if (Array.isArray(node.componentResults)) {
        const childInherited = childAssertionContext(node, frame.inheritedContext);
        for (let index = node.componentResults.length - 1; index >= 0; index--) {
          stack.push({
            node: node.componentResults[index],
            index,
            parent: frame,
            trie: trie?.children.get(index),
            inheritedContext: childInherited,
            depth: frame.depth + 1,
          });
        }
      }
    }
  }
  // A copy emitted beside a group records the occurrence in
  // that group, not the first genuine occurrence of a shared
  // child: two groups reusing one child emit copies originating
  // at different paths, and sharing the first path makes a
  // reloaded aggregate retaining only the second group read
  // its copy as a genuine addition.
  const originPaths = new Map<CopyRecord, number[]>();
  {
    const neededParents = new Map<GradingResult, CopyRecord[]>();
    for (const record of records) {
      if (record.legacy || !record.originParent || !record.originOriginal) {
        continue;
      }
      // Occurrence finding keys on the live parent object:
      // a collected parent arrives as its stable surrogate,
      // matches no tree occurrence, and its copy falls back
      // to the genuine occurrence path below. Group identity
      // sets elsewhere use the stable identity, so counts
      // do not depend on this fallback.
      const parentKey = resolveIdentity(record.originParent);
      let list = neededParents.get(parentKey);
      if (!list) {
        list = [];
        neededParents.set(parentKey, list);
      }
      list.push(record);
    }
    if (neededParents.size > 0) {
      // Recorded copy paths as a trie: an origin parent found
      // inside a skipped copy is not a genuine occurrence, and
      // recording that path puts the original inside its own
      // copy, which provenance validation rejects.
      interface CopyTrie {
        terminal: boolean;
        children: Map<number, CopyTrie>;
      }
      interface ContributionEntry {
        parentKey: GradingResult;
        id: number;
        count: number;
        priority: number;
        left: ContributionEntry | undefined;
        right: ContributionEntry | undefined;
      }
      interface ParentFrame {
        node: GradingResult;
        index: number;
        parent: ParentFrame | undefined;
        trie: CopyTrie | undefined;
        siblingTrie?: CopyTrie | undefined;
        exit?: boolean;
        foundNeededParent?: boolean;
        foundStaticNeededParent?: boolean;
        searchTainted?: boolean;
        taintAncestors?: Set<GradingResult>;
        relevantChildren?: number[];
        contribution?: ContributionEntry | undefined;
        contributionSize?: number;
        siblingRejected?: boolean;
      }
      interface ParentOccurrence {
        node: GradingResult;
        prefix?: number[];
        index?: number;
        frame?: ParentFrame;
        positionsByIdentity?: Map<GradingResult, number[]>;
      }
      const copyTrieRoot: CopyTrie = { terminal: false, children: new Map() };
      for (const copyPath of copyPaths) {
        let trie = copyTrieRoot;
        for (const segment of copyPath) {
          let next: CopyTrie | undefined = trie.children.get(segment);
          if (!next) {
            next = { terminal: false, children: new Map() };
            trie.children.set(segment, next);
          }
          trie = next;
        }
        trie.terminal = true;
      }
      // Genuine occurrences of each needed parent, up to the
      // highest originating rank its copies name: one group
      // object at two slots emits copies from two occurrences,
      // and assigning both to the first match makes a reloaded
      // aggregate retaining only the second group read its copy
      // as a genuine addition. The rank was assigned among the
      // occurrences in the list the copy was emitted into, so
      // occurrences standing in a list that holds a retained
      // copy of that same parent come first, in traversal
      // order. A matching group nested inside another entry
      // is a different occurrence from the direct one beside
      // the copy, and counting it first would assign the
      // direct occurrence rank to the nested alias. A list
      // holding a retained copy of a different parent gives
      // no evidence about this parent and does not promote
      // its nested alias. Occurrences elsewhere follow in
      // traversal order as surviving support when an
      // originating occurrence is gone.
      const neededOccurrences = new Map<GradingResult, number>();
      for (const [parentKey, waiting] of neededParents) {
        let maxRank = 0;
        for (const record of waiting) {
          maxRank = Math.max(maxRank, record.originParentRank ?? 0);
        }
        neededOccurrences.set(parentKey, maxRank + 1);
      }
      // Candidates stay lightweight until selection: building
      // a child positions map for every candidate occurrence
      // can cost more than the search itself when one wide
      // parent stands in many lists and only one occurrence
      // is needed. Positions are built once per selected
      // parent object and shared across its occurrence paths.
      // Occurrences stay compact until a retained rank is
      // assigned to one: a high retained rank can require
      // counting thousands of occurrences in a deep list
      // while only one final path is needed, so building a
      // full path for every counted occurrence is quadratic.
      // Only occurrence indexes a retained rank can name are
      // kept in the occurrence maps. The sibling trie also
      // marks selected occurrences so fallback traversal does
      // not count them again.
      const wantedOccurrenceIndexes = new Map<GradingResult, Set<number>>();
      for (const [parentKey, waiting] of neededParents) {
        const ranks = [...new Set(waiting.map((record) => record.originParentRank ?? 0))];
        const wanted = new Set<number>(ranks);
        for (let rankOrder = 0; rankOrder < ranks.length; rankOrder++) {
          wanted.add(rankOrder);
        }
        wantedOccurrenceIndexes.set(parentKey, wanted);
      }
      const occurrencePath = (occurrence: ParentOccurrence): number[] => {
        if (occurrence.prefix) {
          return [...occurrence.prefix, occurrence.index ?? 0];
        }
        const path: number[] = [];
        let current: ParentFrame | undefined = occurrence.frame;
        while (current) {
          path.push(current.index);
          current = current.parent;
        }
        path.reverse();
        return path;
      };
      const positionsByParent = new Map<GradingResult, Map<GradingResult, number[]>>();
      const occurrencePositions = (occurrence: ParentOccurrence): Map<GradingResult, number[]> => {
        if (occurrence.positionsByIdentity) {
          return occurrence.positionsByIdentity;
        }
        let positionsByIdentity = positionsByParent.get(occurrence.node);
        if (!positionsByIdentity) {
          // Locate each origin child in the returned parent
          // list, not the pre-callback snapshot: a serialized
          // scorer can reorder the children, and the recorded
          // index must name the returned occurrence.
          const returnedChildren = Array.isArray(occurrence.node.componentResults)
            ? occurrence.node.componentResults
            : [];
          positionsByIdentity = childPositionsByIdentity(
            returnedChildren,
            resolveIdentity,
            canonicalOf,
          );
          positionsByParent.set(occurrence.node, positionsByIdentity);
        }
        occurrence.positionsByIdentity = positionsByIdentity;
        return positionsByIdentity;
      };
      const underRecordedCopy = (path: number[]): boolean => {
        let trie: CopyTrie | undefined = copyTrieRoot;
        for (const segment of path) {
          trie = trie?.children.get(segment);
          if (!trie) {
            return false;
          }
          if (trie.terminal) {
            return true;
          }
        }
        return false;
      };
      const siblingOccurrences = new Map<GradingResult, Map<number, ParentOccurrence>>();
      const siblingCounts = new Map<GradingResult, number>();
      const siblingTrieRoot: CopyTrie = { terminal: false, children: new Map() };
      {
        // A list is scanned once, and only for the parents
        // whose retained copies stand in it. Admitting every
        // needed parent in every scanned list would let an
        // unrelated copy promote a nested alias of another
        // group ahead of the direct occurrence beside its own
        // copy. Grouping by list keeps one scan per list even
        // when many copies share it.
        const parentsByList = new Map<string, { prefix: number[]; parents: Set<GradingResult> }>();
        for (const [originParentKey, waiting] of neededParents) {
          for (const record of waiting) {
            const prefix = record.copyPath.slice(0, -1);
            const prefixKey = prefix.join('.');
            let entry = parentsByList.get(prefixKey);
            if (!entry) {
              entry = { prefix, parents: new Set() };
              parentsByList.set(prefixKey, entry);
            }
            entry.parents.add(originParentKey);
          }
        }
        // Candidates carry the shared list prefix and their
        // index in it, not a materialized path: building a
        // full path and key for every candidate in a deep,
        // wide list is quadratic in the returned tree, while
        // only the first needed occurrences are kept. The
        // retained set is pruned to the needed count as it
        // grows, and paths are built only for the selected
        // occurrences.
        interface SiblingCandidate {
          node: GradingResult;
          prefix: number[];
          index: number;
        }
        // Traversal order is the order of the complete paths,
        // prefix plus index, compared without building them:
        // when one prefix ends first, its candidate index is
        // compared with the next segment of the longer prefix,
        // so a nested occurrence reached before a direct one
        // sorts first. Candidates from one list share the
        // prefix array and compare by index alone.
        const compareCandidates = (a: SiblingCandidate, b: SiblingCandidate): number => {
          if (a.prefix === b.prefix) {
            return a.index - b.index;
          }
          const length = Math.max(a.prefix.length, b.prefix.length) + 1;
          for (let position = 0; position < length; position++) {
            const aSegment =
              position < a.prefix.length
                ? a.prefix[position]
                : position === a.prefix.length
                  ? a.index
                  : undefined;
            const bSegment =
              position < b.prefix.length
                ? b.prefix[position]
                : position === b.prefix.length
                  ? b.index
                  : undefined;
            if (aSegment === undefined || bSegment === undefined) {
              return (aSegment === undefined ? 0 : 1) - (bSegment === undefined ? 0 : 1);
            }
            if (aSegment !== bSegment) {
              return aSegment - bSegment;
            }
          }
          return 0;
        };
        const candidatesByParent = new Map<GradingResult, SiblingCandidate[]>();
        for (const { prefix, parents } of parentsByList.values()) {
          const owner = prefix.length === 0 ? undefined : resolveIndexPath(components, prefix);
          const list =
            prefix.length === 0
              ? components
              : Array.isArray(owner?.componentResults)
                ? owner.componentResults
                : undefined;
          if (!list || underRecordedCopy(prefix)) {
            continue;
          }
          let prefixTrie: CopyTrie | undefined = copyTrieRoot;
          for (const segment of prefix) {
            prefixTrie = prefixTrie?.children.get(segment);
          }
          const ancestorIdentities = new Set<GradingResult>();
          let ancestorList: GradingResult[] | undefined = components;
          for (const segment of prefix) {
            const ancestor: GradingResult | undefined = ancestorList?.[segment];
            if (!ancestor || typeof ancestor !== 'object') {
              break;
            }
            ancestorIdentities.add(resolveIdentity(ancestor));
            ancestorList = Array.isArray(ancestor.componentResults)
              ? ancestor.componentResults
              : undefined;
          }
          const admittedByParent = new Map<GradingResult, number>();
          for (let index = 0; index < list.length; index++) {
            const entry = list[index];
            if (!entry || typeof entry !== 'object') {
              continue;
            }
            const parentKey = resolveIdentity(entry);
            if (!parents.has(parentKey) || ancestorIdentities.has(parentKey)) {
              continue;
            }
            if (prefixTrie?.children.get(index)?.terminal) {
              continue;
            }
            // Only the first needed occurrences from one list
            // can be among the needed occurrences overall, so
            // later entries in the list are not retained or
            // compared at all.
            const admitted = admittedByParent.get(parentKey) ?? 0;
            if (admitted >= (neededOccurrences.get(parentKey) ?? 1)) {
              continue;
            }
            admittedByParent.set(parentKey, admitted + 1);
            let candidates = candidatesByParent.get(parentKey);
            if (!candidates) {
              candidates = [];
              candidatesByParent.set(parentKey, candidates);
            }
            candidates.push({ node: entry, prefix, index });
            const needed = neededOccurrences.get(parentKey) ?? 1;
            if (candidates.length > needed * 2 + 16) {
              candidates.sort(compareCandidates);
              candidates.length = needed;
            }
          }
        }
        const siblingTrieByPrefix = new Map<string, CopyTrie>();
        for (const [parentKey, candidates] of candidatesByParent) {
          candidates.sort(compareCandidates);
          const needed = neededOccurrences.get(parentKey) ?? 1;
          const selected = candidates.slice(0, needed);
          siblingCounts.set(parentKey, selected.length);
          const retained = new Map<number, ParentOccurrence>();
          const wanted = wantedOccurrenceIndexes.get(parentKey) ?? new Set<number>();
          selected.forEach((candidate, occurrenceIndex) => {
            if (wanted.has(occurrenceIndex)) {
              retained.set(occurrenceIndex, {
                node: candidate.node,
                prefix: candidate.prefix,
                index: candidate.index,
              });
            }
            // Selected paths go into a trie grouped by their
            // shared list prefix, walked once per list, so
            // the fallback search can tell an occurrence it
            // already counted from a new one without building
            // a path or key per occurrence.
            const prefixKey = candidate.prefix.join(',');
            let trie = siblingTrieByPrefix.get(prefixKey);
            if (!trie) {
              trie = siblingTrieRoot;
              for (const segment of candidate.prefix) {
                let next: CopyTrie | undefined = trie.children.get(segment);
                if (!next) {
                  next = { terminal: false, children: new Map() };
                  trie.children.set(segment, next);
                }
                trie = next;
              }
              siblingTrieByPrefix.set(prefixKey, trie);
            }
            let leaf = trie.children.get(candidate.index);
            if (!leaf) {
              leaf = { terminal: false, children: new Map() };
              trie.children.set(candidate.index, leaf);
            }
            leaf.terminal = true;
          });
          siblingOccurrences.set(parentKey, retained);
        }
      }
      const neededOtherOccurrences = new Map<GradingResult, number>();
      for (const parentKey of neededParents.keys()) {
        neededOtherOccurrences.set(
          parentKey,
          Math.max(
            0,
            (neededOccurrences.get(parentKey) ?? 1) - (siblingCounts.get(parentKey) ?? 0),
          ),
        );
      }
      const otherOccurrences = new Map<GradingResult, Map<number, ParentOccurrence>>();
      const otherCounts = new Map<GradingResult, number>();
      let unsatisfiedParents = [...neededOtherOccurrences.values()].filter(
        (needed) => needed > 0,
      ).length;
      // Distinct subtrees a clean search settled as holding no
      // parent with occurrences still outstanding. A shared
      // branch beside a missing rank otherwise expands once
      // per path through it, which doubles at each shared
      // level. A subtree that does hold a needed parent
      // remembers which child entries can supply one, so a
      // later visit follows only those entries instead of
      // rebuilding a frame for every entry in a wide shared
      // wrapper while occurrences remain outstanding. A
      // search that skipped a subtree through a recorded copy
      // path settles nothing about that subtree at another
      // position, so it taints every ancestor frame instead.
      // An ancestor guard skip taints only until the skipped
      // ancestor frame itself exits: a cycle internal to a
      // shared branch is resolved there, while a skip of an
      // ancestor above the branch stays path dependent.
      const barrenSubtrees = new Set<GradingResult>();
      const conditionalBarren = new Map<GradingResult, Set<GradingResult>[]>();
      interface ContributionRecord {
        activeRoot: ContributionEntry | undefined;
        activeSize: number;
      }
      const contributionByNode = new Map<GradingResult, ContributionRecord>();
      const contributionRecordByRoot = new Map<ContributionEntry, ContributionRecord>();
      const relevantChildrenByNode = new Map<GradingResult, number[]>();
      const neededAncestorObjects = new Set<GradingResult>();
      const ancestorObjectsByIdentity = new Map<GradingResult, Set<GradingResult>>();
      const sortedWantedByParent = new Map<GradingResult, number[]>();
      const wantedInInterval = (parentKey: GradingResult, start: number, count: number) => {
        let sorted = sortedWantedByParent.get(parentKey);
        if (!sorted) {
          sorted = [...(wantedOccurrenceIndexes.get(parentKey) ?? [])].sort((a, b) => a - b);
          sortedWantedByParent.set(parentKey, sorted);
        }
        let low = 0;
        let high = sorted.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (sorted[middle] < start) {
            low = middle + 1;
          } else {
            high = middle;
          }
        }
        return low < sorted.length && sorted[low] < start + count;
      };
      // Contributions are persistent treaps keyed by parent
      // identity, shared with child frames. Updating one
      // parent copies only the path to it, so a chain of
      // distinct productive parents stores a logarithmic
      // number of entries per level instead of a copied map,
      // and a repeated visit reads only distinct parents.
      const contributionIds = new Map<GradingResult, number>();
      const contributionIdOf = (parentKey: GradingResult): number => {
        let id = contributionIds.get(parentKey);
        if (id === undefined) {
          id = contributionIds.size + 1;
          contributionIds.set(parentKey, id);
        }
        return id;
      };
      // Splitmix style finalizer over the sequential id.
      // Every step is one to one over 32 bit values, so
      // distinct ids keep distinct priorities, and the
      // mixed priorities do not follow the regular spacing
      // a plain multiplier gives sequential ids.
      const contributionPriority = (id: number): number => {
        let mixed = (id + 0x9e3779b9) >>> 0;
        mixed = Math.imul(mixed ^ (mixed >>> 16), 0x21f0aaad) >>> 0;
        mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97) >>> 0;
        return (mixed ^ (mixed >>> 15)) >>> 0;
      };
      const updateContribution = (
        root: ContributionEntry | undefined,
        parentKey: GradingResult,
        count: number,
      ): { root: ContributionEntry; added: boolean } => {
        const id = contributionIdOf(parentKey);
        if (!root) {
          return {
            root: {
              parentKey,
              id,
              count,
              priority: contributionPriority(id),
              left: undefined,
              right: undefined,
            },
            added: true,
          };
        }
        if (root.id === id) {
          return { root: { ...root, count: root.count + count }, added: false };
        }
        const priority = contributionPriority(id);
        if (priority > root.priority) {
          const split = (
            node: ContributionEntry | undefined,
          ): [ContributionEntry | undefined, ContributionEntry | undefined] => {
            if (!node) {
              return [undefined, undefined];
            }
            if (node.id < id) {
              const [left, right] = split(node.right);
              return [{ ...node, right: left }, right];
            }
            const [left, right] = split(node.left);
            return [left, { ...node, left: right }];
          };
          const [left, right] = split(root);
          return {
            root: { parentKey, id, count, priority, left, right },
            added: true,
          };
        }
        if (id < root.id) {
          const updated = updateContribution(root.left, parentKey, count);
          return { root: { ...root, left: updated.root }, added: updated.added };
        }
        const updated = updateContribution(root.right, parentKey, count);
        return { root: { ...root, right: updated.root }, added: updated.added };
      };
      // Treap roots are immutable once built, so the entry
      // list for a root is built once and reused on later
      // visits instead of walking the whole active set each
      // time. Callers only read the list.
      const contributionEntriesByRoot = new Map<ContributionEntry, [GradingResult, number][]>();
      const contributionEntries = (
        root: ContributionEntry | undefined,
      ): [GradingResult, number][] => {
        if (root) {
          const cachedEntries = contributionEntriesByRoot.get(root);
          if (cachedEntries) {
            return cachedEntries;
          }
        }
        const entries: [GradingResult, number][] = [];
        const pending: ContributionEntry[] = root ? [root] : [];
        while (pending.length > 0) {
          const entry = pending.pop()!;
          entries.push([entry.parentKey, entry.count]);
          if (entry.left) {
            pending.push(entry.left);
          }
          if (entry.right) {
            pending.push(entry.right);
          }
        }
        if (root) {
          contributionEntriesByRoot.set(root, entries);
        }
        return entries;
      };
      const prunedContributionByEntry = new Map<
        ContributionEntry,
        { version: number; root: ContributionEntry | undefined; size: number }
      >();
      const joinContribution = (
        left: ContributionEntry | undefined,
        right: ContributionEntry | undefined,
      ): ContributionEntry | undefined => {
        if (!left) {
          return right;
        }
        if (!right) {
          return left;
        }
        if (left.priority > right.priority) {
          return { ...left, right: joinContribution(left.right, right) };
        }
        return { ...right, left: joinContribution(left, right.left) };
      };
      const pruneContribution = (
        root: ContributionEntry | undefined,
      ): { root: ContributionEntry | undefined; size: number } => {
        if (!root) {
          return { root: undefined, size: 0 };
        }
        // The version moves only when a parent becomes
        // satisfied, which is exactly when an entry can stop
        // being active, so a cached prune stays valid between
        // those points.
        const version = -unsatisfiedParents;
        const cached = prunedContributionByEntry.get(root);
        if (cached && (cached.size === 0 || cached.version === version)) {
          return cached;
        }
        const left = pruneContribution(root.left);
        const right = pruneContribution(root.right);
        const active =
          (otherCounts.get(root.parentKey) ?? 0) <
          (neededOtherOccurrences.get(root.parentKey) ?? 0);
        let pruned: { version: number; root: ContributionEntry | undefined; size: number };
        if (!active) {
          pruned = {
            version,
            root: joinContribution(left.root, right.root),
            size: left.size + right.size,
          };
        } else if (left.root === root.left && right.root === root.right) {
          pruned = { version, root, size: left.size + right.size + 1 };
        } else {
          pruned = {
            version,
            root: { ...root, left: left.root, right: right.root },
            size: left.size + right.size + 1,
          };
        }
        prunedContributionByEntry.set(root, pruned);
        return pruned;
      };
      const addContribution = (frame: ParentFrame, parentKey: GradingResult, count: number) => {
        const updated = updateContribution(frame.contribution, parentKey, count);
        frame.contribution = updated.root;
        if (updated.added) {
          frame.contributionSize = (frame.contributionSize ?? 0) + 1;
        }
      };
      const mergeContribution = (frame: ParentFrame, other: ParentFrame) => {
        if (!other.contribution) {
          return;
        }
        if (!frame.contribution) {
          frame.contribution = other.contribution;
          frame.contributionSize = other.contributionSize;
          return;
        }
        const largerFirst = (frame.contributionSize ?? 0) >= (other.contributionSize ?? 0);
        const larger = largerFirst ? frame : other;
        const smaller = largerFirst ? other : frame;
        const smallerRoot = smaller.contribution;
        frame.contribution = larger.contribution;
        frame.contributionSize = larger.contributionSize;
        for (const [parentKey, count] of contributionEntries(smallerRoot)) {
          addContribution(frame, parentKey, count);
        }
      };
      // Whether a parent with fallback demand is reachable
      // from each distinct node, ignoring the current
      // ancestor path and recorded copy paths. A shared
      // branch that leads back to an ancestor above it
      // otherwise expands along every path before the
      // ancestor taint clears, even when the branch holds
      // nothing the search still needs. The summary settles
      // that from the graph itself, computed once per
      // distinct node over its reachable graph, cycles
      // included, by condensing strongly connected
      // components.
      const reachableNeededByNode = new Map<GradingResult, boolean>();
      let nextComponentId = 0;
      const componentByNode = new Map<GradingResult, number>();
      const nontrivialComponent = new Set<number>();
      const reachableNeeded = (root: GradingResult): boolean => {
        const cached = reachableNeededByNode.get(root);
        if (cached !== undefined) {
          return cached;
        }
        const childrenOf = (node: GradingResult): GradingResult[] => {
          if (!Array.isArray(node.componentResults)) {
            return [];
          }
          return node.componentResults.filter(
            (child): child is GradingResult => !!child && typeof child === 'object',
          );
        };
        // Iterative Tarjan over the uncached reachable graph.
        const indexByNode = new Map<GradingResult, number>();
        const lowByNode = new Map<GradingResult, number>();
        const onStack = new Set<GradingResult>();
        const tarjanStack: GradingResult[] = [];
        const componentsInOrder: GradingResult[][] = [];
        let nextIndex = 0;
        interface TarjanFrame {
          node: GradingResult;
          children: GradingResult[];
          position: number;
        }
        const frames: TarjanFrame[] = [];
        const pushFrame = (node: GradingResult) => {
          indexByNode.set(node, nextIndex);
          lowByNode.set(node, nextIndex);
          nextIndex++;
          tarjanStack.push(node);
          onStack.add(node);
          frames.push({ node, children: childrenOf(node), position: 0 });
        };
        pushFrame(root);
        while (frames.length > 0) {
          const frame = frames[frames.length - 1];
          if (frame.position < frame.children.length) {
            const child = frame.children[frame.position++];
            if (reachableNeededByNode.has(child)) {
              continue;
            }
            if (!indexByNode.has(child)) {
              pushFrame(child);
            } else if (onStack.has(child)) {
              lowByNode.set(
                frame.node,
                Math.min(lowByNode.get(frame.node)!, indexByNode.get(child)!),
              );
            }
            continue;
          }
          frames.pop();
          const parentFrame = frames[frames.length - 1];
          if (parentFrame) {
            lowByNode.set(
              parentFrame.node,
              Math.min(lowByNode.get(parentFrame.node)!, lowByNode.get(frame.node)!),
            );
          }
          if (lowByNode.get(frame.node) === indexByNode.get(frame.node)) {
            const component: GradingResult[] = [];
            for (;;) {
              const member = tarjanStack.pop()!;
              onStack.delete(member);
              component.push(member);
              if (member === frame.node) {
                break;
              }
            }
            componentsInOrder.push(component);
          }
        }
        // Tarjan emits components sink first, so successor
        // summaries are ready when each component is
        // processed. The summary is one boolean, whether a
        // parent with fallback demand is reachable at all:
        // storing the full reachable set per component is
        // quadratic for a chain of distinct needed parents,
        // while the ancestor route question is settled by
        // the conditional check below.
        for (const component of componentsInOrder) {
          const memberSet = new Set(component);
          let reachable = false;
          for (const member of component) {
            if ((neededOtherOccurrences.get(resolveIdentity(member)) ?? 0) > 0) {
              reachable = true;
            }
            for (const child of childrenOf(member)) {
              if (!memberSet.has(child) && reachableNeededByNode.get(child)) {
                reachable = true;
              }
            }
          }
          const componentId = nextComponentId++;
          if (component.length > 1 || childrenOf(component[0]).includes(component[0])) {
            nontrivialComponent.add(componentId);
          }
          for (const member of component) {
            reachableNeededByNode.set(member, reachable);
            componentByNode.set(member, componentId);
          }
        }
        return reachableNeededByNode.get(root)!;
      };
      // Unrestricted reachability can route through an
      // ancestor the search may not revisit: a shared branch
      // below an ancestor that also holds the needed group
      // reaches that group only by going back through the
      // ancestor. That route exists only when an ancestor
      // stands in the same strongly connected component as
      // the branch, so the conditional check runs only then,
      // over distinct nodes avoiding the ancestors, and its
      // result is remembered for the same relevant ancestors.
      const supplyCache = new Map<GradingResult, Map<string, boolean>>();
      const ancestorIds = new WeakMap<GradingResult, number>();
      let nextAncestorId = 0;
      const ancestorComponentMembers = new Map<number, Set<GradingResult>>();
      const supplyWitness = new Map<
        GradingResult,
        { targetKey: GradingResult; next: GradingResult | undefined }
      >();
      const relevantAncestorsOf = (node: GradingResult): GradingResult[] => {
        const relevant = new Set<GradingResult>();
        const componentId = componentByNode.get(node);
        if (componentId !== undefined && nontrivialComponent.has(componentId)) {
          for (const member of ancestorComponentMembers.get(componentId) ?? []) {
            relevant.add(member);
          }
        }
        for (const ancestor of neededAncestorObjects) {
          const identity = resolveIdentity(ancestor);
          if ((otherCounts.get(identity) ?? 0) < (neededOtherOccurrences.get(identity) ?? 0)) {
            relevant.add(ancestor);
          }
        }
        return [...relevant];
      };
      const canSupplyAvoidingAncestors = (
        node: GradingResult,
        ancestors: Set<GradingResult>,
      ): boolean => {
        const witness = supplyWitness.get(node);
        if (
          witness &&
          (otherCounts.get(witness.targetKey) ?? 0) <
            (neededOtherOccurrences.get(witness.targetKey) ?? 0) &&
          (!witness.next || !ancestors.has(witness.next))
        ) {
          return true;
        }
        const relevantAncestors = relevantAncestorsOf(node);
        if (relevantAncestors.length === 0) {
          return true;
        }
        const key =
          relevantAncestors.length > 64
            ? undefined
            : relevantAncestors
                .map((ancestor) => {
                  let id = ancestorIds.get(ancestor);
                  if (id === undefined) {
                    id = nextAncestorId++;
                    ancestorIds.set(ancestor, id);
                  }
                  return id;
                })
                .sort((a, b) => a - b)
                .join('.');
        const byKey = key === undefined ? undefined : supplyCache.get(node);
        if (key !== undefined && byKey?.get(key) === false) {
          return false;
        }
        let supplies = false;
        let targetKey: GradingResult | undefined;
        const visited = new Set<GradingResult>();
        const parentByNode = new Map<GradingResult, GradingResult>();
        const pending: GradingResult[] = [node];
        while (pending.length > 0 && !supplies) {
          const current = pending.pop()!;
          if (visited.has(current) || ancestors.has(current)) {
            continue;
          }
          visited.add(current);
          const currentKey = resolveIdentity(current);
          if (
            (otherCounts.get(currentKey) ?? 0) < (neededOtherOccurrences.get(currentKey) ?? 0) &&
            !ancestorIdentityCounts.has(currentKey)
          ) {
            supplies = true;
            targetKey = currentKey;
            // Remember the route found, for this node and
            // every node along it, so a descent following the
            // route does not search the remaining graph from
            // each wrapper. The witness is checked against
            // remaining demand before reuse.
            let routeNode: GradingResult | undefined = current;
            while (routeNode) {
              const routeParent: GradingResult | undefined = parentByNode.get(routeNode);
              if (routeParent) {
                supplyWitness.set(routeParent, { targetKey, next: routeNode });
              }
              routeNode = routeParent;
            }
            break;
          }
          if (!Array.isArray(current.componentResults)) {
            continue;
          }
          for (const child of current.componentResults) {
            if (child && typeof child === 'object' && !visited.has(child)) {
              if (!parentByNode.has(child)) {
                parentByNode.set(child, current);
              }
              pending.push(child);
            }
          }
        }
        // Only a negative answer is remembered: it stays
        // negative as demand is satisfied, while a positive
        // answer can go stale when the group it found is
        // matched elsewhere.
        if (!supplies && key !== undefined) {
          const cache = byKey ?? new Map<string, boolean>();
          cache.set(key, false);
          supplyCache.set(node, cache);
        }
        return supplies;
      };
      const ancestors = new Set<GradingResult>();
      const ancestorIdentityCounts = new Map<GradingResult, number>();
      const stack: ParentFrame[] = [];
      for (let index = components.length - 1; index >= 0; index--) {
        stack.push({
          node: components[index],
          index,
          parent: undefined,
          trie: copyTrieRoot.children.get(index),
          siblingTrie: siblingTrieRoot.children.get(index),
        });
      }
      while (stack.length > 0 && unsatisfiedParents > 0) {
        const frame = stack.pop()!;
        const { node, exit } = frame;
        if (!node || typeof node !== 'object') {
          continue;
        }
        if (exit) {
          ancestors.delete(node);
          neededAncestorObjects.delete(node);
          ancestorObjectsByIdentity.get(resolveIdentity(node))?.delete(node);
          const exitComponent = componentByNode.get(node);
          if (exitComponent !== undefined) {
            ancestorComponentMembers.get(exitComponent)?.delete(node);
          }
          const exitIdentity = resolveIdentity(node);
          const identityCount = (ancestorIdentityCounts.get(exitIdentity) ?? 1) - 1;
          if (identityCount <= 0) {
            ancestorIdentityCounts.delete(exitIdentity);
          } else {
            ancestorIdentityCounts.set(exitIdentity, identityCount);
          }
          frame.taintAncestors?.delete(node);
          const clean = !frame.searchTainted && (frame.taintAncestors?.size ?? 0) === 0;
          if (clean) {
            relevantChildrenByNode.set(node, frame.relevantChildren ?? []);
            if (!frame.foundNeededParent) {
              barrenSubtrees.add(node);
            }
            if (!frame.siblingRejected && frame.contribution) {
              let record = contributionRecordByRoot.get(frame.contribution);
              if (!record) {
                record = {
                  activeRoot: frame.contribution,
                  activeSize: frame.contributionSize ?? 0,
                };
                contributionRecordByRoot.set(frame.contribution, record);
              }
              contributionByNode.set(node, record);
            }
          } else if (
            !frame.searchTainted &&
            !frame.foundNeededParent &&
            frame.taintAncestors &&
            frame.taintAncestors.size > 0
          ) {
            // Keep only minimal blocker sets: a context
            // whose blockers are a subset of another matches
            // whenever the larger one would, so larger sets
            // add checks on every visit without adding
            // coverage.
            const contexts = conditionalBarren.get(node) ?? [];
            const blockers = new Set(frame.taintAncestors);
            const dominated = contexts.some((context) =>
              [...context].every((blocker) => blockers.has(blocker)),
            );
            if (!dominated) {
              conditionalBarren.set(node, [
                ...contexts.filter(
                  (context) => ![...blockers].every((blocker) => context.has(blocker)),
                ),
                blockers,
              ]);
            }
          }
          if (frame.parent) {
            frame.parent.foundNeededParent =
              frame.parent.foundNeededParent || frame.foundNeededParent;
            frame.parent.foundStaticNeededParent =
              frame.parent.foundStaticNeededParent || frame.foundStaticNeededParent;
            frame.parent.searchTainted = frame.parent.searchTainted || frame.searchTainted;
            if (frame.taintAncestors && frame.taintAncestors.size > 0) {
              frame.parent.taintAncestors ??= new Set();
              for (const tainted of frame.taintAncestors) {
                frame.parent.taintAncestors.add(tainted);
              }
            }
            if (frame.foundStaticNeededParent) {
              frame.parent.relevantChildren ??= [];
              frame.parent.relevantChildren.push(frame.index);
            }
            frame.parent.siblingRejected = frame.parent.siblingRejected || frame.siblingRejected;
            mergeContribution(frame.parent, frame);
          }
          continue;
        }
        if (barrenSubtrees.has(node)) {
          continue;
        }
        if (ancestors.has(node)) {
          if (frame.parent) {
            frame.parent.taintAncestors ??= new Set();
            frame.parent.taintAncestors.add(node);
          }
          continue;
        }
        if (frame.trie?.terminal) {
          if (frame.parent) {
            frame.parent.searchTainted = true;
          }
          continue;
        }
        const barrenContexts = conditionalBarren.get(node);
        const matchedBarrenContext = barrenContexts?.find((blockers) =>
          [...blockers].every((blocker) => ancestors.has(blocker)),
        );
        if (matchedBarrenContext) {
          if (frame.parent) {
            frame.parent.foundStaticNeededParent = true;
            frame.parent.relevantChildren ??= [];
            frame.parent.relevantChildren.push(frame.index);
            frame.parent.taintAncestors ??= new Set();
            for (const blocker of matchedBarrenContext) {
              frame.parent.taintAncestors.add(blocker);
            }
          }
          continue;
        }
        const contributionComponent = componentByNode.get(node);
        const contributionRecord =
          !frame.siblingTrie &&
          !frame.trie &&
          !(
            contributionComponent !== undefined &&
            nontrivialComponent.has(contributionComponent) &&
            (ancestorComponentMembers.get(contributionComponent)?.size ?? 0) > 0
          )
            ? contributionByNode.get(node)
            : undefined;
        if (contributionRecord) {
          const pruned = pruneContribution(contributionRecord.activeRoot);
          contributionRecord.activeRoot = pruned.root;
          contributionRecord.activeSize = pruned.size;
        }
        const cachedContribution = contributionEntries(contributionRecord?.activeRoot);
        if (contributionRecord && cachedContribution.length === 0) {
          barrenSubtrees.add(node);
          continue;
        }
        if (
          cachedContribution.length > 0 &&
          !cachedContribution.some(([parentKey]) => ancestorIdentityCounts.has(parentKey))
        ) {
          let canShortcut = true;
          for (const [parentKey, count] of cachedContribution) {
            const remaining =
              (neededOtherOccurrences.get(parentKey) ?? 0) - (otherCounts.get(parentKey) ?? 0);
            if (remaining <= 0) {
              continue;
            }
            if (count > remaining) {
              canShortcut = false;
              break;
            }
            const startIndex =
              (siblingCounts.get(parentKey) ?? 0) + (otherCounts.get(parentKey) ?? 0);
            if (wantedInInterval(parentKey, startIndex, count)) {
              canShortcut = false;
              break;
            }
          }
          if (canShortcut) {
            let supplied = false;
            for (const [parentKey, count] of cachedContribution) {
              const remaining =
                (neededOtherOccurrences.get(parentKey) ?? 0) - (otherCounts.get(parentKey) ?? 0);
              if (remaining <= 0) {
                continue;
              }
              supplied = true;
              otherCounts.set(parentKey, (otherCounts.get(parentKey) ?? 0) + count);
              if (
                (otherCounts.get(parentKey) ?? 0) >= (neededOtherOccurrences.get(parentKey) ?? 0)
              ) {
                unsatisfiedParents--;
              }
            }
            if (frame.parent && supplied) {
              frame.parent.foundNeededParent = true;
              frame.parent.foundStaticNeededParent = true;
              frame.parent.relevantChildren ??= [];
              frame.parent.relevantChildren.push(frame.index);
              for (const [parentKey, count] of cachedContribution) {
                addContribution(frame.parent, parentKey, count);
              }
            }
            if (unsatisfiedParents === 0) {
              break;
            }
            continue;
          }
        }
        if (!reachableNeeded(node)) {
          barrenSubtrees.add(node);
          continue;
        }
        if (!canSupplyAvoidingAncestors(node, ancestors)) {
          if (frame.parent) {
            frame.parent.foundStaticNeededParent = true;
            frame.parent.relevantChildren ??= [];
            frame.parent.relevantChildren.push(frame.index);
            frame.parent.taintAncestors ??= new Set();
            for (const ancestor of relevantAncestorsOf(node)) {
              frame.parent.taintAncestors.add(ancestor);
            }
          }
          continue;
        }
        const parentKey = resolveIdentity(node);
        if (neededParents.has(parentKey)) {
          if ((neededOtherOccurrences.get(parentKey) ?? 0) > 0) {
            frame.foundStaticNeededParent = true;
          }
          // Only a parent with occurrences still outstanding
          // keeps this subtree unsettled. A parent already
          // fully matched cannot supply a missing rank, so a
          // shared branch holding only that parent settles
          // like a branch holding no needed parent. Needs
          // only shrink, so a settled branch stays settled.
          if ((otherCounts.get(parentKey) ?? 0) < (neededOtherOccurrences.get(parentKey) ?? 0)) {
            if (ancestorIdentityCounts.has(parentKey)) {
              frame.taintAncestors ??= new Set();
              for (const ancestor of ancestorObjectsByIdentity.get(parentKey) ?? []) {
                frame.taintAncestors.add(ancestor);
              }
            } else {
              frame.foundNeededParent = true;
            }
            if (frame.siblingTrie?.terminal) {
              frame.siblingRejected = true;
            }
          }
          const otherCount = otherCounts.get(parentKey) ?? 0;
          if (
            otherCount < (neededOtherOccurrences.get(parentKey) ?? 0) &&
            !frame.siblingTrie?.terminal &&
            !ancestorIdentityCounts.has(parentKey)
          ) {
            const combinedIndex = (siblingCounts.get(parentKey) ?? 0) + otherCount;
            if (wantedOccurrenceIndexes.get(parentKey)?.has(combinedIndex)) {
              let occurrences = otherOccurrences.get(parentKey);
              if (!occurrences) {
                occurrences = new Map();
                otherOccurrences.set(parentKey, occurrences);
              }
              occurrences.set(combinedIndex, { node, frame });
            }
            otherCounts.set(parentKey, otherCount + 1);
            addContribution(frame, parentKey, 1);
            if (otherCount + 1 >= (neededOtherOccurrences.get(parentKey) ?? 0)) {
              unsatisfiedParents--;
              if (unsatisfiedParents === 0) {
                break;
              }
            }
          }
        }
        ancestors.add(node);
        const enteredComponent = componentByNode.get(node);
        if (enteredComponent !== undefined) {
          let members = ancestorComponentMembers.get(enteredComponent);
          if (!members) {
            members = new Set();
            ancestorComponentMembers.set(enteredComponent, members);
          }
          members.add(node);
        }
        const enteredIdentity = resolveIdentity(node);
        if ((neededOtherOccurrences.get(enteredIdentity) ?? 0) > 0) {
          neededAncestorObjects.add(node);
        }
        let identityObjects = ancestorObjectsByIdentity.get(enteredIdentity);
        if (!identityObjects) {
          identityObjects = new Set();
          ancestorObjectsByIdentity.set(enteredIdentity, identityObjects);
        }
        identityObjects.add(node);
        ancestorIdentityCounts.set(
          enteredIdentity,
          (ancestorIdentityCounts.get(enteredIdentity) ?? 0) + 1,
        );
        frame.exit = true;
        stack.push(frame);
        if (Array.isArray(node.componentResults)) {
          const relevant = relevantChildrenByNode.get(node);
          if (relevant) {
            for (let position = relevant.length - 1; position >= 0; position--) {
              const index = relevant[position];
              stack.push({
                node: node.componentResults[index],
                index,
                parent: frame,
                trie: frame.trie?.children.get(index),
                siblingTrie: frame.siblingTrie?.children.get(index),
              });
            }
          } else {
            for (let index = node.componentResults.length - 1; index >= 0; index--) {
              stack.push({
                node: node.componentResults[index],
                index,
                parent: frame,
                trie: frame.trie?.children.get(index),
                siblingTrie: frame.siblingTrie?.children.get(index),
              });
            }
          }
        }
      }
      for (const [parentKey, waiting] of neededParents) {
        const occurrenceCount =
          (siblingCounts.get(parentKey) ?? 0) + (otherCounts.get(parentKey) ?? 0);
        if (occurrenceCount === 0) {
          continue;
        }
        const occurrenceAt = (occurrenceIndex: number): ParentOccurrence | undefined =>
          siblingOccurrences.get(parentKey)?.get(occurrenceIndex) ??
          otherOccurrences.get(parentKey)?.get(occurrenceIndex);
        // When every retained originating rank fits in the
        // returned population, each copy keeps its
        // originating rank, including ranks whose emitted
        // copy was filtered out. Otherwise retained ranks
        // take surviving occurrences in ascending rank order,
        // starting at the first surviving occurrence.
        // Remaining copies have no parent path from this step
        // and can still match a surviving original child.
        // Occurrences of one parent object carry no
        // identity of their own, so list membership and order
        // are the only rank signals the returned tree holds:
        // a scorer that reorders repeated occurrences, moves
        // one into or out of a copy list, or adds a genuine
        // repeat ahead of them shifts which occurrence each
        // rank names, and the copies read against the
        // occurrences in the order they now appear.
        const byRank = new Map<number, CopyRecord[]>();
        let maxRank = 0;
        for (const record of waiting) {
          const rank = record.originParentRank ?? 0;
          maxRank = Math.max(maxRank, rank);
          let group = byRank.get(rank);
          if (!group) {
            group = [];
            byRank.set(rank, group);
          }
          group.push(record);
        }
        const ranks = [...byRank.keys()].sort((a, b) => a - b);
        for (let rankOrder = 0; rankOrder < ranks.length; rankOrder++) {
          const rank = ranks[rankOrder];
          const occurrence =
            occurrenceCount > maxRank ? occurrenceAt(rank) : occurrenceAt(rankOrder);
          if (!occurrence) {
            continue;
          }
          const waitingByIdentity = new Map<GradingResult, CopyRecord[]>();
          for (const record of byRank.get(rank)!) {
            const identity = resolveIdentity(record.originOriginal!);
            let group = waitingByIdentity.get(identity);
            if (!group) {
              group = [];
              waitingByIdentity.set(identity, group);
            }
            group.push(record);
          }
          for (const [identity, group] of waitingByIdentity) {
            const positions = occurrencePositions(occurrence).get(identity) ?? [];
            group.sort((a, b) => (a.originChildIndex ?? 0) - (b.originChildIndex ?? 0));
            // Retained copies keep their originating slot rank
            // when every source slot survives in the returned
            // parent, including slots whose emitted copy was
            // filtered out. When a source slot itself is gone,
            // the surviving positions go to the earliest
            // originating copies and the rest stay genuine.
            let maxOrigin = 0;
            for (const record of group) {
              maxOrigin = Math.max(maxOrigin, record.originChildIndex ?? 0);
            }
            for (let childRank = 0; childRank < group.length; childRank++) {
              const record = group[childRank];
              const position =
                positions.length > maxOrigin
                  ? positions[record.originChildIndex ?? childRank]
                  : positions[childRank];
              if (position !== undefined) {
                originPaths.set(record, [...occurrencePath(occurrence), position]);
              }
            }
          }
        }
      }
    }
  }
  const provenance: Array<{ copyPath: number[]; originalPath: number[] | null }> = [];
  for (const record of records) {
    if (record.legacy) {
      // A legacy copy carried into this aggregate keeps an explicit
      // null entry, so mixed aggregates validate as a whole and
      // fresh copies beside it stay exact instead of the whole
      // record falling back to legacy.
      provenance.push({ copyPath: record.copyPath, originalPath: null });
      continue;
    }
    const originalPath =
      originPaths.get(record) ?? needed.get(record.canonical)?.get(record.assertionKey);
    // A copy whose genuine occurrence is gone gets an explicit
    // null entry, like a legacy copy, so the other copies in the
    // aggregate keep their exact provenance instead of the whole
    // record falling back to legacy.
    provenance.push({ copyPath: record.copyPath, originalPath: originalPath ?? null });
  }
  return provenance;
}

// A promoted selection recorded on an embedded aggregate: the
// canonical entry its promoted path names, and the effective
// assertion that entry is scored under. The path itself describes
// only the list state it was recorded against, so an outer scorer
// that reorders the embedded list leaves it naming another entry,
// and summaries trusting the stale path score the promoted root
// again beside the selected occurrence that survived elsewhere in
// the list. Snapshotting the selection before the scorer runs lets
// the path be refreshed against the list the scorer leaves behind,
// or cleared when the selected occurrence is gone and the root is
// the surviving occurrence. Legacy aggregates carrying only the
// promoted boolean are not snapshotted: their content search is
// already order-insensitive.
interface PromotedSelection {
  canonical: GradingResult;
  assertionKey: string;
  // Effective assertion key of the owner occurrence this
  // selection was read at: the same owner retained under two
  // inherited contexts holds one selection per context, and
  // refresh matches the occurrence it is visiting against
  // the selection read in that occurrence context.
  ownerAssertionKey: string;
}

// Selections are keyed by canonical owner and the owner
// occurrence effective assertion, so a promoted owner shared
// under two groups carrying different assertions keeps the
// selection read at each occurrence instead of collapsing
// both to the first occurrence key.
function snapshotPromotedSelections(
  roots: GradingResult[],
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): Map<GradingResult, PromotedSelection[]> {
  const selections = new Map<GradingResult, PromotedSelection[]>();
  // Revisited under a foreign inherited context, since the
  // selection below it reads under that context; the state
  // keys are assertion-key pairs drawn from the finite
  // assertions in the tree, so revisits terminate on cycles.
  const seen = new Map<GradingResult, Set<string>>();
  // A recorded path can also name an occurrence outside the
  // owner's own list: leading -1 segments climb to an ancestor
  // aggregate and the remaining segments descend from there, so
  // a selection surviving only as the flattened copy beside the
  // owner stays resolvable. The roots sit in a virtual aggregate
  // for that climb, since a root entry's holding list is the
  // flattened list itself.
  interface AncestorFrame {
    node: GradingResult;
    context?: InheritedAssertionContext;
    inheritedContext?: InheritedAssertionContext;
    parent?: AncestorFrame;
  }
  const virtualRoot: GradingResult = {
    pass: true,
    score: 1,
    reason: '',
    componentResults: roots,
  };
  const stack: {
    node: GradingResult;
    inheritedContext?: InheritedAssertionContext;
    ancestors: AncestorFrame;
    // Document order, so an owner nested in a retained aggregate
    // is read at that genuine occurrence before the flattened
    // copy of it beside the aggregate: a relative path recorded
    // on the owner resolves from the genuine occurrence, and
    // reading it from the copy would name the copy itself.
  }[] = [...roots].reverse().map((node) => ({
    node,
    inheritedContext: undefined,
    ancestors: { node: virtualRoot },
  }));
  while (stack.length > 0) {
    const { node, inheritedContext, ancestors } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const stateKey = occurrenceStateKey(node, inheritedContext);
    let seenStates = seen.get(node);
    if (seenStates?.has(stateKey)) {
      continue;
    }
    if (!seenStates) {
      seenStates = new Set();
      seen.set(node, seenStates);
    }
    seenStates.add(stateKey);
    const childContext = childAssertionContext(node, inheritedContext);
    const promotedPath = node.metadata?.promotedComponentPath;
    if (
      node.metadata?.promotedComponentResult === true &&
      Array.isArray(promotedPath) &&
      promotedPath.length > 0 &&
      (Array.isArray(node.componentResults) || promotedPath[0] === -1)
    ) {
      let current: GradingResult | undefined = node;
      let contextBeforeCurrent = inheritedContext;
      let effectiveContext = childContext;
      let ancestor: AncestorFrame | undefined = ancestors;
      let index = 0;
      while (index < promotedPath.length && promotedPath[index] === -1) {
        if (!ancestor) {
          current = undefined;
          break;
        }
        current = ancestor.node;
        contextBeforeCurrent = ancestor.inheritedContext;
        effectiveContext = ancestor.context;
        ancestor = ancestor.parent;
        index++;
      }
      let list: GradingResult[] | undefined =
        current && Array.isArray(current.componentResults) ? current.componentResults : undefined;
      while (current && index < promotedPath.length) {
        const segment = promotedPath[index];
        if (!Number.isInteger(segment) || segment < 0 || !list) {
          current = undefined;
          break;
        }
        const entry: GradingResult | undefined = list[segment];
        if (!entry || typeof entry !== 'object') {
          current = undefined;
          break;
        }
        contextBeforeCurrent = effectiveContext;
        // A nonterminal promoted aggregate aliases a retained
        // component and does not define the context below it:
        // the path keeps the enclosing child context, exactly
        // as the summary traversal reads the leaf. Only the
        // terminal segment contributes its own context, which
        // contextBeforeCurrent already carries into the key.
        effectiveContext =
          index === promotedPath.length - 1
            ? assertionContext(entry, effectiveContext)
            : childAssertionContext(entry, effectiveContext);
        current = entry;
        list = Array.isArray(entry.componentResults) ? entry.componentResults : undefined;
        index++;
      }
      // Keyed by the canonical owner, so a flattened or saved
      // copy of the owner that a later scorer retains as the
      // genuine occurrence refreshes from the same selection.
      // The first recording wins: document order reads the
      // genuine occurrence before the copy beside its aggregate,
      // and a relative path resolves from the genuine position,
      // not from the copy.
      const canonicalOwner = canonicalWithSaved(node, identityResolve, savedCopyOriginals);
      if (current && current !== virtualRoot) {
        // Owner plus child context: the same promoted owner
        // retained bare and under a wrapper has one own key
        // but its children inherit different contexts, and
        // keying on the own assertion alone dropped the
        // second snapshot.
        const ownerAssertionKey = occurrenceStateKey(node, inheritedContext);
        let ownerSelections = selections.get(canonicalOwner);
        if (!ownerSelections) {
          ownerSelections = [];
          selections.set(canonicalOwner, ownerSelections);
        }
        if (!ownerSelections.some((entry) => entry.ownerAssertionKey === ownerAssertionKey)) {
          ownerSelections.push({
            canonical: canonicalWithSaved(current, identityResolve, savedCopyOriginals),
            assertionKey: occurrenceAssertionKey(current, contextBeforeCurrent),
            ownerAssertionKey,
          });
        }
      }
    }
    if (Array.isArray(node.componentResults)) {
      for (let index = node.componentResults.length - 1; index >= 0; index--) {
        stack.push({
          node: node.componentResults[index],
          inheritedContext: childContext,
          ancestors: { node, context: childContext, inheritedContext, parent: ancestors },
        });
      }
    }
  }
  return selections;
}

// The retained occurrence of a snapshotted promoted selection in
// the owner's final list, as an index path from that list, or
// undefined when no occurrence summaries would score survives.
// Recorded copy subtrees are skipped exactly as summaries skip
// them, through the outer aggregate's nested record where it
// addresses a list and the owner's own record where it does not,
// so a selection surviving only inside a skipped copy does not
// suppress the root. The occurrence must match the selection's
// canonical entry and effective assertion: an identical twin, or
// the same entry scored under a different inherited assertion,
// does not settle it.
function findPromotedOccurrence(
  components: GradingResult[],
  selection: PromotedSelection,
  ownerPath: string,
  ownerContext: InheritedAssertionContext | undefined,
  skippedIndexesForPath: (path: string) => Set<number>,
  pathsWithSkippedEntries: Set<string>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
): number[] | undefined {
  const ancestors = new Set<GradingResult>();
  const searched = new Map<GradingResult, Set<string>>();
  let cyclePrunes = 0;
  const stack: {
    node: GradingResult;
    path: string;
    inheritedContext?: InheritedAssertionContext;
    exit?: boolean;
    prunesAtEntry?: number;
  }[] = [];
  const rootSkipped = skippedIndexesForPath(ownerPath);
  for (let index = components.length - 1; index >= 0; index--) {
    if (!rootSkipped.has(index)) {
      stack.push({
        node: components[index],
        path: ownerPath ? `${ownerPath}.${index}` : `${index}`,
        inheritedContext: ownerContext,
      });
    }
  }
  while (stack.length > 0) {
    const { node, path, inheritedContext, exit, prunesAtEntry } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const contextKey = occurrenceStateKey(node, inheritedContext);
    if (exit) {
      ancestors.delete(node);
      // A search that pruned a cycle back to an ancestor may have
      // missed the selection through that edge under a different
      // ancestor set, and below a recorded copy entry the skipped
      // indexes depend on the exact occurrence path, so only an
      // unpruned search outside such a path memoizes the entry.
      if (prunesAtEntry === cyclePrunes && !pathsWithSkippedEntries.has(path)) {
        let contexts = searched.get(node);
        if (!contexts) {
          contexts = new Set();
          searched.set(node, contexts);
        }
        contexts.add(contextKey);
      }
      continue;
    }
    if (ancestors.has(node)) {
      cyclePrunes++;
      continue;
    }
    if (searched.get(node)?.has(contextKey) && !pathsWithSkippedEntries.has(path)) {
      continue;
    }
    if (
      canonicalWithSaved(node, resolveIdentity, savedCopyOriginals) === selection.canonical &&
      occurrenceAssertionKey(node, inheritedContext) === selection.assertionKey
    ) {
      const relative = ownerPath ? path.slice(ownerPath.length + 1) : path;
      return relative.split('.').map(Number);
    }
    ancestors.add(node);
    stack.push({ node, path, inheritedContext, exit: true, prunesAtEntry: cyclePrunes });
    if (Array.isArray(node.componentResults)) {
      const skippedIndexes = skippedIndexesForPath(path);
      const childInherited = childAssertionContext(node, inheritedContext);
      for (let index = node.componentResults.length - 1; index >= 0; index--) {
        if (!skippedIndexes.has(index)) {
          stack.push({
            node: node.componentResults[index],
            path: `${path}.${index}`,
            inheritedContext: childInherited,
          });
        }
      }
    }
  }
  return undefined;
}

function recordedSkippedIndexes(value: unknown): Set<number> {
  return new Set(savedCopyIndexes(value) ?? []);
}

// Refreshes every snapshotted promoted selection retained in the
// final tree against the list state the scorer left behind: the
// recorded path is rewritten to the selected occurrence's new
// position, or the promoted record is cleared when that occurrence
// is gone. Entries inside recorded copy subtrees are not visited,
// since summaries skip those subtrees with the copy.
function refreshPromotedSelections(
  finalComponents: GradingResult[],
  copyEntryIndexes: number[] | undefined,
  nestedCopyEntries: Record<string, number[]>,
  selections: Map<GradingResult, PromotedSelection[]>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  returnedRoot?: GradingResult,
  resolveLineage: ResolveIdentity = identityResolve,
): void {
  if (selections.size === 0) {
    return;
  }
  // Refreshed record per owner object: a shared owner whose
  // occurrences refresh to different records keeps each
  // occurrence record in its own parent slot instead of the
  // last write overwriting the shared metadata.
  const refreshedOwners = new Map<GradingResult, string>();
  // Metadata writes defer until every occurrence context is
  // resolved: clearing a shared owner's first occurrence
  // changed the child context its next occurrence refreshes
  // under, missing a valid outside selection.
  const pendingWrites: {
    owner: GradingResult;
    parentList: GradingResult[];
    index: number;
    path: string;
    metadata: GradingResult['metadata'];
  }[] = [];
  // A nested owner's parent list can belong to the previous
  // result: writing refreshed metadata there, or onto the
  // shared owner object, rewrites the original holder.
  // Clone the holder spine from the final list instead,
  // sharing one clone per list and holder.
  const clonedLists = new WeakMap<GradingResult[], GradingResult[]>();
  const clonedHolders = new WeakMap<GradingResult, GradingResult>();
  const holderClones = new Set<GradingResult>();
  const replaceAtPath = (segments: number[], replacement: GradingResult): void => {
    if (segments.length === 1) {
      finalComponents[segments[0]] = replacement;
      return;
    }
    const holders: GradingResult[] = [];
    let list: GradingResult[] = finalComponents;
    for (const segment of segments.slice(0, -1)) {
      const holder = list[segment];
      holders.push(holder);
      list = holder.componentResults!;
    }
    const replacedNode = list[segments[segments.length - 1]];
    if (replacedNode && typeof replacedNode === 'object') {
      const clonedChildList = holderClones.has(replacedNode)
        ? replacedNode.componentResults
        : Array.isArray(replacedNode.componentResults)
          ? clonedLists.get(replacedNode.componentResults)
          : undefined;
      const based = clonedChildList
        ? { ...replacement, componentResults: clonedChildList }
        : replacement;
      clonedHolders.set(replacedNode, based);
      holderClones.add(based);
      replacement = based;
    }
    let child = replacement;
    for (let depth = segments.length - 1; depth >= 1; depth--) {
      const holder = holders[depth - 1];
      const originalList = holder.componentResults!;
      let clonedList = clonedLists.get(originalList);
      if (!clonedList) {
        clonedList = [...originalList];
        clonedLists.set(originalList, clonedList);
      }
      clonedList[segments[depth]] = child;
      let holderClone = clonedHolders.get(holder);
      if (holderClone) {
        holderClone.componentResults = clonedList;
      } else if (holderClones.has(holder)) {
        holderClone = holder;
        holderClone.componentResults = clonedList;
      } else {
        holderClone = { ...holder, componentResults: clonedList };
        clonedHolders.set(holder, holderClone);
        holderClones.add(holderClone);
      }
      child = holderClone;
    }
    finalComponents[segments[0]] = child;
  };
  const ancestors = new Set<GradingResult>();
  const stack: {
    node: GradingResult;
    path: string;
    parentList: GradingResult[];
    index: number;
    inheritedContext?: InheritedAssertionContext;
    exit?: boolean;
  }[] = [];
  const rootCopies = new Set(copyEntryIndexes ?? []);
  // Occurrences in the final tree by canonical entry and effective
  // assertion, in document order, indexed once and shared by every
  // promoted owner whose selection is not found in its own list.
  // Searching the whole tree separately per owner made refreshing
  // many promoted aggregates quadratic in the tree size. The index
  // follows the same reading as that search: root copies and
  // recorded nested copies are skipped with their subtrees, and a
  // cycle back to an ancestor is not descended into again. Built
  // lazily on first need, so a refresh where every selection is
  // found in its owner's list pays nothing for it.
  let outsideIndex: Map<GradingResult, Map<string, string[]>> | undefined;
  const survivesOutside = (selection: PromotedSelection, ownerPath: string): string | undefined => {
    if (!outsideIndex) {
      outsideIndex = new Map();
      if (returnedRoot) {
        // The returned root itself can be the surviving
        // selected occurrence, with its former owner nested
        // beneath it.
        const rootAssertionKey = occurrenceAssertionKey(returnedRoot, undefined);
        const resolvedRoot = resolveLineage(returnedRoot);
        for (const canonical of new Set([
          canonicalWithSaved(returnedRoot, resolveLineage, savedCopyOriginals),
          resolvedRoot,
          entryCanonicalSurrogate(resolvedRoot),
          flattenedOriginal(resolvedRoot),
          savedCopyOriginals.get(resolvedRoot),
          canonicalWithSaved(returnedRoot, identityResolve, savedCopyOriginals),
          canonicalWithSaved(resolvedRoot, identityResolve, savedCopyOriginals),
        ])) {
          if (!canonical) {
            continue;
          }
          outsideIndex.set(canonical, new Map([[rootAssertionKey, ['']]]));
        }
      }
      const indexAncestors = new Set<GradingResult>();
      const indexStack: {
        node: GradingResult;
        path: string;
        inheritedContext?: InheritedAssertionContext;
        exit?: boolean;
      }[] = [];
      for (let rootIndex = finalComponents.length - 1; rootIndex >= 0; rootIndex--) {
        if (!rootCopies.has(rootIndex)) {
          indexStack.push({
            node: finalComponents[rootIndex],
            path: `${rootIndex}`,
            inheritedContext: undefined,
          });
        }
      }
      while (indexStack.length > 0) {
        const frame = indexStack.pop()!;
        const node = frame.node;
        if (!node || typeof node !== 'object') {
          continue;
        }
        if (frame.exit) {
          indexAncestors.delete(node);
          continue;
        }
        if (indexAncestors.has(node)) {
          continue;
        }
        const canonical = canonicalWithSaved(node, resolveIdentity, savedCopyOriginals);
        let byAssertion = outsideIndex.get(canonical);
        if (!byAssertion) {
          byAssertion = new Map();
          outsideIndex.set(canonical, byAssertion);
        }
        const assertionKey = occurrenceAssertionKey(node, frame.inheritedContext);
        let paths = byAssertion.get(assertionKey);
        if (!paths) {
          paths = [];
          byAssertion.set(assertionKey, paths);
        }
        paths.push(frame.path);
        indexAncestors.add(node);
        indexStack.push({ ...frame, exit: true });
        if (Array.isArray(node.componentResults)) {
          const skippedIndexes = new Set(nestedCopyEntries[frame.path] ?? []);
          const childInherited = childAssertionContext(node, frame.inheritedContext);
          for (let childIndex = node.componentResults.length - 1; childIndex >= 0; childIndex--) {
            if (!skippedIndexes.has(childIndex)) {
              indexStack.push({
                node: node.componentResults[childIndex],
                path: `${frame.path}.${childIndex}`,
                inheritedContext: childInherited,
              });
            }
          }
        }
      }
    }
    // A fresh returned root identical in fields to the
    // selected occurrence has no received provenance and
    // is a genuine addition: only the canonical-indexed
    // root entry above (emitted copy, original, or stamp
    // clone resolving to the selection) survives outside.
    const paths =
      outsideIndex.get(selection.canonical)?.get(selection.assertionKey) ??
      outsideIndex.get(entryCanonicalSurrogate(selection.canonical))?.get(selection.assertionKey) ??
      [];
    return paths.find(
      (candidate) =>
        candidate === '' || (candidate !== ownerPath && !candidate.startsWith(`${ownerPath}.`)),
    );
  };
  // Recorded nested paths grouped by every ancestor path, so an
  // owner reads only the records under its own path instead of
  // scanning every recorded path in the tree per owner.
  const recordedPathsByAncestor = new Map<string, string[]>();
  for (const recordedPath of Object.keys(nestedCopyEntries)) {
    let prefix = recordedPath;
    while (prefix) {
      let recorded = recordedPathsByAncestor.get(prefix);
      if (!recorded) {
        recorded = [];
        recordedPathsByAncestor.set(prefix, recorded);
      }
      recorded.push(recordedPath);
      const dot = prefix.lastIndexOf('.');
      prefix = dot >= 0 ? prefix.slice(0, dot) : '';
    }
  }
  for (let index = finalComponents.length - 1; index >= 0; index--) {
    if (!rootCopies.has(index)) {
      stack.push({
        node: finalComponents[index],
        path: `${index}`,
        parentList: finalComponents,
        index,
        inheritedContext: undefined,
      });
    }
  }
  while (stack.length > 0) {
    const { node, path, parentList, index, inheritedContext, exit } = stack.pop()!;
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
    stack.push({ node, path, parentList, index, inheritedContext, exit: true });
    const ownerSelections = selections.get(
      canonicalWithSaved(node, resolveIdentity, savedCopyOriginals),
    );
    const matchedSelection = ownerSelections?.find(
      (entry) => entry.ownerAssertionKey === occurrenceStateKey(node, inheritedContext),
    );
    const selection = matchedSelection ?? ownerSelections?.[0];
    if (selection) {
      const owner = node;
      const skippedIndexesForPath = (listPath: string): Set<number> => {
        const refreshed = nestedCopyEntries[listPath];
        if (refreshed !== undefined) {
          return new Set(refreshed);
        }
        if (listPath === path) {
          return recordedSkippedIndexes(owner.metadata?.componentResultsCopyEntries);
        }
        const relative = listPath.slice(path.length + 1);
        const nested = owner.metadata?.componentResultsNestedCopyEntries as
          | Record<string, unknown>
          | undefined;
        return recordedSkippedIndexes(nested?.[relative]);
      };
      const pathsWithSkippedEntries = new Set<string>();
      const addSkippedPaths = (recordedPath: string): void => {
        let prefix = recordedPath;
        while (prefix) {
          pathsWithSkippedEntries.add(prefix);
          const dot = prefix.lastIndexOf('.');
          prefix = dot >= 0 ? prefix.slice(0, dot) : '';
        }
      };
      for (const recordedPath of recordedPathsByAncestor.get(path) ?? []) {
        addSkippedPaths(recordedPath);
      }
      const ownerNested = owner.metadata?.componentResultsNestedCopyEntries;
      if (ownerNested && typeof ownerNested === 'object' && !Array.isArray(ownerNested)) {
        for (const relative of Object.keys(ownerNested)) {
          addSkippedPaths(relative ? `${path}.${relative}` : path);
        }
      }
      let found = findPromotedOccurrence(
        owner.componentResults ?? [],
        selection,
        path,
        // The owner's retained list inherits the context from
        // above the promoted owner, not the owner's own
        // (possibly normalizer-supplied) assertion: starting
        // the search under that assertion missed the selected
        // leaf snapshotted under the inherited context and
        // cleared the promoted flag.
        childAssertionContext(owner, inheritedContext),
        skippedIndexesForPath,
        pathsWithSkippedEntries,
        resolveIdentity,
        savedCopyOriginals,
      );
      if (!found && !matchedSelection && ownerSelections && ownerSelections.length > 1) {
        // The scorer re-homed the owner under a context no
        // selection was read in: a selection surviving in
        // the owner list still settles it before the first
        // selection decides the outside or cleared record.
        for (const entry of ownerSelections) {
          if (entry === selection) {
            continue;
          }
          found = findPromotedOccurrence(
            owner.componentResults ?? [],
            entry,
            path,
            // The owner's retained list inherits the context from
            // above the promoted owner, not the owner's own
            // (possibly normalizer-supplied) assertion: starting
            // the search under that assertion missed the selected
            // leaf snapshotted under the inherited context and
            // cleared the promoted flag.
            childAssertionContext(owner, inheritedContext),
            skippedIndexesForPath,
            pathsWithSkippedEntries,
            resolveIdentity,
            savedCopyOriginals,
          );
          if (found) {
            break;
          }
        }
      }
      // The selected occurrence can also survive outside the
      // owner's list, as the flattened copy an outer aggregation
      // emitted beside the owner. That copy scores the selected
      // evaluation, so the root still duplicates it. The record
      // names that occurrence with a path relative to the owner:
      // leading -1 segments climb to the common ancestor
      // aggregate and the remaining segments descend from there,
      // so summaries resolve it across the boundary instead of
      // searching only the owner's subtree by content. A genuine
      // repeat of the same entry under the same assertion
      // elsewhere reads the same way and also keeps the flag:
      // the two shapes are not told apart here.
      const survivesOutsidePath = found ? undefined : survivesOutside(selection, path);
      const metadata = { ...owner.metadata };
      if (found) {
        metadata.promotedComponentResult = true;
        metadata.promotedComponentPath = found;
        delete metadata.promotedComponentChildContext;
      } else if (survivesOutsidePath === undefined) {
        delete metadata.promotedComponentResult;
        delete metadata.promotedComponentPath;
        // Preserve the children's assertion context
        // independently of the alias: clearing the flag
        // alone would let unannotated children inherit the
        // verdict assertion they were never labelled with.
        metadata.promotedComponentChildContext = true;
      } else {
        const ownerSegments = path.split('.').map(Number);
        const outsideSegments =
          survivesOutsidePath === '' ? [] : survivesOutsidePath.split('.').map(Number);
        let common = 0;
        while (
          common < Math.min(ownerSegments.length, outsideSegments.length) &&
          ownerSegments[common] === outsideSegments[common]
        ) {
          common++;
        }
        metadata.promotedComponentResult = true;
        metadata.promotedComponentPath = [
          ...Array.from({ length: ownerSegments.length - common }, () => -1),
          ...outsideSegments.slice(common),
        ];
        let terminal: GradingResult | undefined;
        let terminalList: GradingResult[] | undefined = finalComponents;
        for (const segment of outsideSegments) {
          terminal = terminalList?.[segment];
          terminalList =
            terminal && Array.isArray(terminal.componentResults)
              ? terminal.componentResults
              : undefined;
        }
        if (terminal) {
          externalSelectionTerminals.set(owner, new WeakRef(terminal));
          // Persist selection provenance so an intact holder
          // list survives JSON reload: owner and terminal
          // carry one token, which a detached owner beside an
          // identical fresh entry cannot match.
          // Reuse the terminal token when one is already
          // recorded: several owners can select the same
          // terminal, and a per-owner token overwrote the
          // earlier owners' provenance on the terminal.
          const token =
            typeof terminal.metadata?.promotedComponentExternalSelectionToken === 'string'
              ? terminal.metadata.promotedComponentExternalSelectionToken
              : typeof metadata.promotedComponentExternalSelectionToken === 'string'
                ? metadata.promotedComponentExternalSelectionToken
                : (globalThis.crypto?.randomUUID?.() ??
                  `${Date.now()}-${Math.random().toString(36).slice(2)}`);
          metadata.promotedComponentExternalSelectionToken = token;
          if (terminal.metadata?.promotedComponentExternalSelectionToken !== token) {
            let parentList: GradingResult[] = finalComponents;
            for (const segment of outsideSegments.slice(0, -1)) {
              parentList = parentList[segment].componentResults!;
            }
            const terminalIndex = outsideSegments[outsideSegments.length - 1];
            const tokenTerminal = {
              ...terminal,
              metadata: {
                ...terminal.metadata,
                promotedComponentExternalSelectionToken: token,
              },
            };
            if (outsideSegments.length > 1) {
              replaceAtPath(outsideSegments, tokenTerminal);
            } else {
              try {
                parentList[terminalIndex] = tokenTerminal;
              } catch {
                // Frozen list keeps live-only provenance.
              }
            }
          }
        }
      }
      pendingWrites.push({ owner, parentList, index, path, metadata });
    }
    if (Array.isArray(node.componentResults)) {
      const skippedIndexes = new Set(nestedCopyEntries[path] ?? []);
      const childInherited = childAssertionContext(node, inheritedContext);
      for (let childIndex = node.componentResults.length - 1; childIndex >= 0; childIndex--) {
        if (!skippedIndexes.has(childIndex)) {
          stack.push({
            node: node.componentResults[childIndex],
            path: `${path}.${childIndex}`,
            parentList: node.componentResults,
            index: childIndex,
            inheritedContext: childInherited,
          });
        }
      }
    }
  }
  for (const { owner, parentList, index, path, metadata } of pendingWrites) {
    const segments = path.split('.').map(Number);
    if (segments.length > 1) {
      if (JSON.stringify(metadata ?? null) === JSON.stringify(owner.metadata ?? null)) {
        continue;
      }
      refreshedOwners.set(
        owner,
        JSON.stringify([
          metadata?.promotedComponentResult ?? null,
          metadata?.promotedComponentPath ?? null,
        ]),
      );
      replaceAtPath(segments, { ...owner, metadata });
      continue;
    }
    const refreshedRecord = JSON.stringify([
      metadata?.promotedComponentResult ?? null,
      metadata?.promotedComponentPath ?? null,
    ]);
    const priorRecord = refreshedOwners.get(owner);
    if (priorRecord !== undefined && priorRecord !== refreshedRecord) {
      try {
        parentList[index] = { ...owner, metadata };
      } catch {
        // A frozen parent list keeps the shared record.
      }
    } else {
      refreshedOwners.set(owner, refreshedRecord);
      try {
        owner.metadata = metadata;
      } catch {
        try {
          parentList[index] = { ...owner, metadata };
        } catch {
          // A frozen parent list keeps the stale record.
        }
      }
    }
  }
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
      // Push individually: spreading a wide component list into a call
      // exceeds the argument limit and rejects the aggregation.
      for (const child of children) {
        stack.push(child);
      }
    }
  }
  return snapshot;
}

// Owners whose component list changed while the scorer ran, found by
// comparing each returned list, resolved to the entries it stands
// for, against the snapshot. Re-reading only the original entries
// misses a serialized scorer: it mutates the clones it received and
// leaves every original list untouched, so an appended classifier
// beneath a group inside an assert-set went undetected and quota
// inference discarded an independent identical sibling. An in-process
// mutation is the same comparison, since the returned entries then
// resolve to themselves.
function changedNestedComponentListOwners(
  snapshot: Map<GradingResult, GradingResult[] | undefined>,
  scoringComponents: GradingResult[],
  resolveIdentity: ResolveIdentity,
): Set<GradingResult> {
  const changed = new Set<GradingResult>();
  const visited = new Set<GradingResult>();
  const stack = [...scoringComponents];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!node || typeof node !== 'object' || visited.has(node)) {
      continue;
    }
    visited.add(node);
    const resolved = resolveIdentity(node);
    const after = Array.isArray(node.componentResults) ? node.componentResults : undefined;
    if (snapshot.has(resolved)) {
      const before = snapshot.get(resolved);
      if (!before || !after) {
        if (before !== after) {
          changed.add(resolved);
        }
      } else if (
        after.length !== before.length ||
        after.some((component, index) => {
          const resolvedComponent =
            component && typeof component === 'object' ? resolveIdentity(component) : component;
          return resolvedComponent !== before[index];
        })
      ) {
        changed.add(resolved);
      }
    }
    if (after) {
      for (const child of after) {
        stack.push(child);
      }
    }
  }
  return changed;
}

// Settles copy candidates from their occurrence roots: a decision
// settles the copies whose occurrences sat under the decided entry,
// a genuine decision making its dependents redundant and a skipped
// decision leaving a dependent genuine once every root it occurred
// under is skipped. Copies already settled redundant by an
// occurrence under a genuine entry keep that verdict whatever order
// the other copies decide in, which a reordered list makes
// arbitrary. Copies left undecided occur only under each other;
// skipping any of them would lose the evaluation, so they all count
// as genuine.
function resolveCopyDecisions(
  candidateIndexes: number[],
  undecidedRoots: Map<number, Set<number>>,
  dependents: Map<number, number[]>,
  settledSkipped: Set<number>,
  decisionQueue: { index: number; skipped: boolean }[],
): number[] {
  const skipped = new Set<number>();
  const decided = new Set<number>();
  while (decisionQueue.length > 0) {
    const { index, skipped: isSkipped } = decisionQueue.pop()!;
    if (decided.has(index)) {
      continue;
    }
    decided.add(index);
    if (isSkipped) {
      skipped.add(index);
    }
    for (const dependent of dependents.get(index) ?? []) {
      if (decided.has(dependent) || settledSkipped.has(dependent)) {
        continue;
      }
      if (!isSkipped) {
        // The occurrence under this genuine entry settles the
        // dependent copy as redundant.
        decisionQueue.push({ index: dependent, skipped: true });
        continue;
      }
      const roots = undecidedRoots.get(dependent)!;
      roots.delete(index);
      if (roots.size === 0) {
        // Every occurrence sat under a skipped entry, so this copy
        // is the surviving occurrence and counts as genuine.
        decisionQueue.push({ index: dependent, skipped: false });
      }
    }
  }
  return candidateIndexes.filter((index) => skipped.has(index));
}

// Same-record absorption allowance, shared by the root and
// nested resolvers so both read a settled copy the same way:
// a settled copy naming the same followed origin record as a
// candidate is that candidate's own copy role re-emitted, not
// a competing distinct copy, and each candidate absorbs one
// such settled slot. Further settled copies of the same
// record still compete for a genuine occurrence. A record
// rebased onto a returned tree is a fresh object naming the
// same role, so the allowance keys on the role record the
// followed record was copied from, not the followed object
// itself. The allowance is keyed by every field that names
// the copy role (role record, canonical identity,
// originating parent, and assertion), so settled slots
// differing in any field draw on
// separate allowances and the order slots are visited cannot
// change which allowance a slot spends; slots identical in
// every field are indistinguishable in the counts either
// resolver keeps. The nested resolver spends the allowance by
// not counting the absorbed slot as externally consumed,
// while the root resolver, which counted every slot up
// front, refunds it; the net external count is the same.
function sameRecordAbsorption(
  candidates: Iterable<{
    originRecord?: FlattenedCopyOrigin;
    canonical: GradingResult;
    originParent?: GradingResult;
    assertionKey: string;
  }>,
): (slot: {
  originRecord?: FlattenedCopyOrigin;
  canonical: GradingResult;
  originParent: GradingResult;
  assertionKey: string;
}) => boolean {
  const remaining = new Map<
    FlattenedCopyOrigin,
    Map<GradingResult, Map<GradingResult | undefined, Map<string, number>>>
  >();
  for (const candidate of candidates) {
    if (candidate.originRecord === undefined) {
      continue;
    }
    const roleRecord = originRoleRecord(candidate.originRecord);
    let byCanonical = remaining.get(roleRecord);
    if (!byCanonical) {
      byCanonical = new Map();
      remaining.set(roleRecord, byCanonical);
    }
    let byOrigin = byCanonical.get(candidate.canonical);
    if (!byOrigin) {
      byOrigin = new Map();
      byCanonical.set(candidate.canonical, byOrigin);
    }
    let byAssertion = byOrigin.get(candidate.originParent);
    if (!byAssertion) {
      byAssertion = new Map();
      byOrigin.set(candidate.originParent, byAssertion);
    }
    byAssertion.set(candidate.assertionKey, (byAssertion.get(candidate.assertionKey) ?? 0) + 1);
  }
  return (slot) => {
    if (slot.originRecord === undefined) {
      return false;
    }
    const byAssertion = remaining
      .get(originRoleRecord(slot.originRecord))
      ?.get(slot.canonical)
      ?.get(slot.originParent);
    const allowance = byAssertion?.get(slot.assertionKey) ?? 0;
    if (allowance === 0) {
      return false;
    }
    byAssertion!.set(slot.assertionKey, allowance - 1);
    return true;
  };
}

// Retained flattened copies in one list that summaries may skip. A
// copy is redundant only while the evaluation it stands for still
// occurs inside an entry the traversal actually reaches: an
// occurrence inside another skipped copy does not count, because
// that subtree is skipped with it. A scorer that empties the
// original group inside an assert-set and removes the flattened
// leaf from the set list leaves the root group copy redundant, its
// original group surviving in the set, while the root classifier
// copy beside it is the only classifier occurrence left outside
// that skipped subtree and counts as genuine. Roles are therefore
// resolved against the canonical tree: a copy with an occurrence
// under a genuine entry is skipped, a copy with no occurrence
// outside itself is genuine, and each decision settles the copies
// whose occurrences sat under it. An entry that is itself a
// flattened copy does not count as an occurrence of the evaluation
// it stands for; only its nested entries do. Occurrence roots are
// found by walking parent edges from every occurrence of a copy's
// evaluation, so a shared subtree is mapped once however many lists
// reference it.
function retainedCopyEntryIndexes(
  components: GradingResult[],
  isCopyEntry: (entry: GradingResult) => boolean,
  resolveIdentity: ResolveIdentity = identityResolve,
  excludedEntries: Set<GradingResult> = new Set(),
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
  emittedCopyOrigins?: EmittedCopyOrigins,
  // Origin slots copies outside this list already settled
  // skipped consumed, shared across resolvers so one retained
  // group occurrence settles one copy in a child column: a
  // copy settled inside a wrapper holding the group and the
  // next copy at the root otherwise both spend that occurrence
  // and lose the dropped group occurrence.
  externalOriginSlots: ExternalOriginSlot[] = [],
): number[] {
  const canonicalOf = (entry: GradingResult): GradingResult =>
    canonicalWithSaved(entry, resolveIdentity, savedCopyOriginals);
  // Stable group identities an occurrence context names its
  // group by. A retained copy names its originating group by
  // the identity recorded when it was emitted, or by the
  // returned clone's identity when its lineage was rebased
  // onto a serialized aggregate beside it, while support
  // beneath that clone reaches the group through canonical
  // pairing, which can land on a copy entry naming neither.
  // The resolved occurrence still carries the recorded
  // identity, as the root support walk already reads it, so
  // support and ancestors key on both identities: keying on
  // the canonical entry alone read the genuine occurrence
  // under a serialized aggregate as foreign support and
  // counted the already-skipped copy again at the next
  // flattening. An entry with no recorded stable identity
  // keeps its canonical entry, which no recorded group
  // identity can equal.
  const groupIdentitiesOf = (node: GradingResult, resolved: GradingResult): GradingResult[] => {
    const canonical = canonicalOf(node);
    const identities = new Set<GradingResult>([
      existingEntryIdentity(canonical) ?? canonical,
      existingEntryIdentity(resolved) ?? resolved,
    ]);
    const nodeGroup = existingEntryIdentity(node);
    if (nodeGroup) {
      identities.add(nodeGroup);
    }
    // A lineage rebased onto this exact returned group
    // names the group's own surrogate, which neither the
    // canonical pairing nor the resolved identity carries
    // when both land on a sibling copy entry.
    identities.add(entryCanonicalSurrogate(node));
    identities.add(entryCanonicalSurrogate(resolved));
    return [...identities];
  };
  const allCandidateIndexes = components.flatMap((component, index) =>
    component && typeof component === 'object' && isCopyEntry(resolveIdentity(component))
      ? [index]
      : [],
  );
  if (allCandidateIndexes.length === 0) {
    return [];
  }
  // A copy object was emitted into this list once. A scorer that
  // repeats that same entry, as in [...components, components[1]],
  // adds a genuine evaluation at each repeat, the same addition a
  // serialized duplicate makes when it resolves past the provenance
  // allowance. Only the first occurrence can be the redundant copy,
  // and a repeat does not support skipping it: with the original
  // group removed, the first occurrence is the surviving evaluation
  // and the repeat counts beside it.
  const candidateIndexes: number[] = [];
  const repeatIndexes = new Set<number>();
  const seenCandidates = new Set<GradingResult>();
  for (const index of allCandidateIndexes) {
    const resolved = resolveIdentity(components[index]);
    if (seenCandidates.has(resolved)) {
      repeatIndexes.add(index);
    } else {
      seenCandidates.add(resolved);
      candidateIndexes.push(index);
    }
  }
  const candidateSet = new Set(candidateIndexes);
  if (
    components.length === 1 &&
    candidateIndexes.length === 1 &&
    !isLegacyCanonical(components[0], resolveIdentity, savedCopyOriginals)
  ) {
    // A lone copy in its list has no supporting occurrence
    // outside itself in that list, so the list-local reading
    // leaves it canonical for cross-list resolution to settle.
    // Walking its subtree here only to reach that verdict made
    // every wrapper holding one copy pay a full occurrence
    // mapping of the subtree beneath it.
    return [];
  }
  const externalConsumedByIdentity = new Map<
    GradingResult,
    Map<string, { total: number; byOrigin: Map<GradingResult, number> }>
  >();
  for (const slot of externalOriginSlots) {
    let byAssertion = externalConsumedByIdentity.get(slot.canonical);
    if (!byAssertion) {
      byAssertion = new Map();
      externalConsumedByIdentity.set(slot.canonical, byAssertion);
    }
    let consumed = byAssertion.get(slot.assertionKey);
    if (!consumed) {
      consumed = { total: 0, byOrigin: new Map() };
      byAssertion.set(slot.assertionKey, consumed);
    }
    consumed.total++;
    consumed.byOrigin.set(slot.originParent, (consumed.byOrigin.get(slot.originParent) ?? 0) + 1);
  }
  const externalConsumedFor = (
    identity: { canonical: GradingResult; assertionKey: string },
    originParent?: GradingResult,
  ): number => {
    const consumed = externalConsumedByIdentity.get(identity.canonical)?.get(identity.assertionKey);
    if (!consumed) {
      return 0;
    }
    return originParent === undefined ? consumed.total : (consumed.byOrigin.get(originParent) ?? 0);
  };
  // An occurrence is a canonical entry scored under one effective
  // assertion. A child shared by groups carrying different expected
  // classes occurs once per class, and a flattened copy of it is
  // redundant only while the occurrence under its own class
  // survives: keying support by the entry alone let the remaining
  // group's child support skipping both copies when a scorer
  // removed the other group. Contexts intern one entry under one
  // effective assertion, so a shared subtree is still mapped once
  // per assertion it is scored under, and once in total when every
  // occurrence carries the same assertion.
  interface OccurrenceContext {
    node: GradingResult;
    resolved: GradingResult;
    context?: InheritedAssertionContext;
  }
  interface OccurrenceIdentity {
    canonical: GradingResult;
    assertionKey: string;
  }
  const contexts = new Map<GradingResult, Map<string, OccurrenceContext>>();
  const contextFor = (
    node: GradingResult,
    inheritedContext?: InheritedAssertionContext,
  ): OccurrenceContext => {
    const resolved = resolveIdentity(node);
    const effectiveContext = assertionContext(node, inheritedContext);
    const key = occurrenceStateKey(node, inheritedContext);
    let byAssertion = contexts.get(resolved);
    if (!byAssertion) {
      byAssertion = new Map();
      contexts.set(resolved, byAssertion);
    }
    let context = byAssertion.get(key);
    if (!context) {
      context = { node, resolved, context: effectiveContext };
      byAssertion.set(key, context);
    }
    return context;
  };
  const identities = new Map<GradingResult, Map<string, OccurrenceIdentity>>();
  const identityFor = (canonical: GradingResult, assertionKey: string): OccurrenceIdentity => {
    let byAssertion = identities.get(canonical);
    if (!byAssertion) {
      byAssertion = new Map();
      identities.set(canonical, byAssertion);
    }
    let identity = byAssertion.get(assertionKey);
    if (!identity) {
      identity = { canonical, assertionKey };
      byAssertion.set(assertionKey, identity);
    }
    return identity;
  };
  const parents = new Map<OccurrenceContext, Map<OccurrenceContext, number>>();
  const occurrenceNodes = new Map<OccurrenceIdentity, Set<OccurrenceContext>>();
  const rootIndexes = new Map<OccurrenceContext, number[]>();
  components.forEach((component, index) => {
    if (!component || typeof component !== 'object') {
      return;
    }
    const context = contextFor(component, undefined);
    let indexes = rootIndexes.get(context);
    if (!indexes) {
      indexes = [];
      rootIndexes.set(context, indexes);
    }
    indexes.push(index);
  });
  const visited = new Set<OccurrenceContext>();
  const stack: { node: GradingResult; inheritedContext?: InheritedAssertionContext }[] =
    components.map((node) => ({ node, inheritedContext: undefined }));
  while (stack.length > 0) {
    const { node, inheritedContext } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const context = contextFor(node, inheritedContext);
    if (visited.has(context)) {
      continue;
    }
    if (excludedEntries.has(context.resolved)) {
      // A nested copy summaries skip holds no supporting occurrence
      // for a root copy. The entry is not marked visited: the same
      // entry reached outside the skipped subtree still counts.
      continue;
    }
    visited.add(context);
    const identity = identityFor(canonicalOf(node), occurrenceAssertionKey(node, inheritedContext));
    let occurrences = occurrenceNodes.get(identity);
    if (!occurrences) {
      occurrences = new Set();
      occurrenceNodes.set(identity, occurrences);
    }
    occurrences.add(context);
    if (Array.isArray(node.componentResults)) {
      const childInherited = childAssertionContext(node, inheritedContext);
      for (const child of node.componentResults) {
        if (!child || typeof child !== 'object') {
          continue;
        }
        const childContext = contextFor(child, childInherited);
        if (!excludedEntries.has(childContext.resolved)) {
          let childParents = parents.get(childContext);
          if (!childParents) {
            childParents = new Map();
            parents.set(childContext, childParents);
          }
          // Slot multiplicity: one parent occurrence holding the
          // child in two slots supports two emitted copies, and
          // support counting below reads it from here.
          childParents.set(context, (childParents.get(context) ?? 0) + 1);
        }
        stack.push({ node: child, inheritedContext: childInherited });
      }
    }
  }
  // Entry indexes whose subtree holds an occurrence of the given
  // evaluation, nested occurrences counting under any entry and a
  // root entry counting only when it is not itself a flattened copy.
  // A genuine root settles the copy as redundant whatever the other
  // copies decide, so the search stops as soon as one is found: the
  // candidate roots gathered by then are incomplete, and the caller
  // reads them only when no genuine root exists. Distinct leaves
  // referenced both directly and beneath one shared deep branch
  // otherwise each retraverse that branch's whole ancestor chain,
  // which is quadratic in the leaf count. Nodes on a path that
  // reached a genuine root are remembered, so a later search that
  // meets one stops there instead of walking the chain again.
  const genuineReachable = new Set<OccurrenceContext>();
  // A repeated alias of an emitted copy is not its original: an
  // orphaned copy wrapped beside itself at the root must not
  // support skipping the root occurrence when no original
  // survives. An occurrence of a candidate entry itself therefore
  // never settles a copy through a genuine root; it only records
  // the candidate roots it sits under, so a repeat beneath
  // another copy still depends on that copy's decision.
  const candidateEntries = new Set(
    candidateIndexes.map((index) => resolveIdentity(components[index])),
  );
  function occurrenceRoots(identity: OccurrenceIdentity): {
    candidateRoots: Set<number>;
    hasGenuineRoot: boolean;
  } {
    const candidateRoots = new Set<number>();
    const seen = new Set<OccurrenceContext>();
    const seenAlias = new Set<OccurrenceContext>();
    const predecessor = new Map<OccurrenceContext, OccurrenceContext>();
    const queue: { node: OccurrenceContext; alias: boolean }[] = [];
    const markGenuinePath = (node: OccurrenceContext): void => {
      let current: OccurrenceContext | undefined = node;
      while (current !== undefined && !genuineReachable.has(current)) {
        genuineReachable.add(current);
        current = predecessor.get(current);
      }
    };
    for (const occurrence of occurrenceNodes.get(identity) ?? []) {
      const alias = candidateEntries.has(occurrence.resolved);
      if (!alias && genuineReachable.has(occurrence)) {
        return { candidateRoots: new Set<number>(), hasGenuineRoot: true };
      }
      if (!alias) {
        for (const index of rootIndexes.get(occurrence) ?? []) {
          if (!candidateSet.has(index) && !repeatIndexes.has(index)) {
            genuineReachable.add(occurrence);
            return { candidateRoots: new Set<number>(), hasGenuineRoot: true };
          }
        }
      }
      const seenSet = alias ? seenAlias : seen;
      if (!seenSet.has(occurrence)) {
        seenSet.add(occurrence);
        queue.push({ node: occurrence, alias });
      }
    }
    while (queue.length > 0) {
      const { node, alias } = queue.pop()!;
      for (const parent of parents.get(node)?.keys() ?? []) {
        if (!alias && genuineReachable.has(parent)) {
          markGenuinePath(node);
          return { candidateRoots: new Set<number>(), hasGenuineRoot: true };
        }
        for (const index of rootIndexes.get(parent) ?? []) {
          if (repeatIndexes.has(index)) {
            continue;
          }
          if (!candidateSet.has(index)) {
            if (!alias) {
              genuineReachable.add(parent);
              markGenuinePath(node);
              return { candidateRoots: new Set<number>(), hasGenuineRoot: true };
            }
            continue;
          }
          candidateRoots.add(index);
        }
        const seenSet = alias ? seenAlias : seen;
        if (!seenSet.has(parent)) {
          seenSet.add(parent);
          if (!alias) {
            predecessor.set(parent, node);
          }
          queue.push({ node: parent, alias });
        }
      }
    }
    return { candidateRoots, hasGenuineRoot: false };
  }
  // Occurrence roots are computed once per occurrence identity: a
  // grader that reuses one child object throughout its component
  // list emits a copy per alias, every copy resolves to that same
  // canonical child, and rescanning all of its occurrences per copy
  // is quadratic in the alias count. The cached candidate roots are
  // copied per candidate, since each candidate's undecided set is
  // mutated as decisions land; a genuine root is never the candidate
  // itself, so it needs no per-candidate adjustment.
  const occurrenceRootsCache = new Map<
    OccurrenceIdentity,
    { candidateRoots: Set<number>; hasGenuineRoot: boolean }
  >();
  function cachedOccurrenceRoots(identity: OccurrenceIdentity): {
    candidateRoots: Set<number>;
    hasGenuineRoot: boolean;
  } {
    let cached = occurrenceRootsCache.get(identity);
    if (!cached) {
      cached = occurrenceRoots(identity);
      occurrenceRootsCache.set(identity, cached);
    }
    return cached;
  }
  // Genuine ancestors of an identity occurrences, computed once
  // per identity when several candidates share the identity but
  // originate from different groups. One surviving alias must
  // not suppress every emitted copy of a shared child: support
  // settles only the copy whose originating group still holds
  // the occurrence under a genuine root.
  // An occurrence inside a recorded aggregate list whose copy
  // entries do not name it holds a genuine role there, even when
  // the same object is also a root candidate in this list: a
  // surviving orphan copy recopied by a later aggregation is
  // settled by that genuine occurrence, while the root repeat
  // beside it remains a genuine addition.
  // Recorded copy indexes and child positions per holding list,
  // keyed once per owner: scanning the recorded array and the
  // child list for every occurrence is quadratic when a wide
  // recorded list holds many occurrences of one identity.
  const recordedOwnerIndexes = new Map<
    GradingResult,
    { recorded: Set<number>; positions: Map<GradingResult, number> } | undefined
  >();
  const recordedGenuineOccurrence = (occurrence: OccurrenceContext): boolean => {
    for (const parent of parents.get(occurrence)?.keys() ?? []) {
      let owner = recordedOwnerIndexes.get(parent.node);
      if (owner === undefined && !recordedOwnerIndexes.has(parent.node)) {
        const entries = parent.node.metadata?.componentResultsCopyEntries;
        owner =
          Array.isArray(entries) && Array.isArray(parent.node.componentResults)
            ? {
                recorded: new Set(entries),
                positions: (() => {
                  const positions = new Map<GradingResult, number>();
                  parent.node.componentResults.forEach((child, index) => {
                    if (!positions.has(child)) {
                      positions.set(child, index);
                    }
                  });
                  return positions;
                })(),
              }
            : undefined;
        recordedOwnerIndexes.set(parent.node, owner);
      }
      if (!owner) {
        // A holding list with no recorded copy entries
        // records no copies, so an occurrence standing in
        // it holds a genuine role there. The genuine leaf
        // inside a cloned group beside a serialized
        // aggregate is such an occurrence: its wrapper
        // carries no copy record, yet the retained copy
        // beside the aggregate resolves to that leaf, and
        // reading it as a candidate repeat withdrew the
        // support that settles the copy.
        if (Array.isArray(parent.node.componentResults)) {
          return true;
        }
        continue;
      }
      const index = owner.positions.get(occurrence.node);
      if (index !== undefined && !owner.recorded.has(index)) {
        return true;
      }
    }
    return false;
  };
  const genuineAncestorsCache = new Map<
    OccurrenceIdentity,
    {
      ancestors: Set<GradingResult>;
      candidateRoots: Set<number>;
      genuineContexts: Set<OccurrenceContext>;
    }
  >();
  function genuineAncestorsFor(identity: OccurrenceIdentity): {
    ancestors: Set<GradingResult>;
    candidateRoots: Set<number>;
    genuineContexts: Set<OccurrenceContext>;
  } {
    let cached = genuineAncestorsCache.get(identity);
    if (cached) {
      return cached;
    }
    const children = new Map<OccurrenceContext, OccurrenceContext[]>();
    const visited = new Set<OccurrenceContext>();
    const stack: OccurrenceContext[] = [];
    for (const occurrence of occurrenceNodes.get(identity) ?? []) {
      if (
        (!candidateEntries.has(occurrence.resolved) || recordedGenuineOccurrence(occurrence)) &&
        !visited.has(occurrence)
      ) {
        visited.add(occurrence);
        stack.push(occurrence);
      }
    }
    const candidateRoots = new Set<number>();
    const genuine = new Set<OccurrenceContext>();
    const queue: OccurrenceContext[] = [];
    const seed = (node: OccurrenceContext): void => {
      if (!genuine.has(node)) {
        genuine.add(node);
        queue.push(node);
      }
    };
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (genuineReachable.has(node)) {
        seed(node);
      }
      for (const index of rootIndexes.get(node) ?? []) {
        if (repeatIndexes.has(index)) {
          continue;
        }
        if (candidateSet.has(index)) {
          candidateRoots.add(index);
        } else {
          seed(node);
        }
      }
      for (const parent of parents.get(node)?.keys() ?? []) {
        let list = children.get(parent);
        if (!list) {
          list = [];
          children.set(parent, list);
        }
        list.push(node);
        if (!visited.has(parent)) {
          visited.add(parent);
          stack.push(parent);
        }
      }
    }
    while (queue.length > 0) {
      const node = queue.pop()!;
      for (const child of children.get(node) ?? []) {
        seed(child);
      }
    }
    cached = {
      // Stable group identities of the genuine contexts, so
      // an occurrence beneath a copy of the originating group
      // names that group as its ancestor whether the group
      // itself is alive or collected.
      ancestors: new Set(
        [...genuine].flatMap((node) => groupIdentitiesOf(node.node, node.resolved)),
      ),
      candidateRoots,
      genuineContexts: genuine,
    };
    genuineAncestorsCache.set(identity, cached);
    return cached;
  }
  // Origin a retained copy was emitted from, following a
  // recorded skipped slot in its direct origin parent to the
  // group that emitted that slot: a leaf copy emitted beside
  // an inner aggregate stands for the leaf occurrence under
  // one group inside that aggregate, and reading the inner
  // aggregate as its origin tied its support to whichever
  // group copy survived beside it. Following runs only when
  // the direct origin parent recorded copy slots, so a wide
  // list of copies emitted beside plain groups pays no
  // recorded-slot walk per candidate.
  const retainedOriginCaches: OriginSlotCaches = {
    matchingSlots: new Map(),
    recordedCopySlots: new Map(),
  };
  const originNeedsFollow = (direct: FlattenedCopyOrigin | undefined, deep = false): boolean => {
    if (direct === undefined) {
      return false;
    }
    if (hasInheritedMultiplicity(direct) && (direct.slotRecorded || deep)) {
      return true;
    }
    // Reading recorded slots needs the live parent; a
    // collected parent with no inherited multiplicity has
    // no slot left to follow.
    const directParent = direct.parent.deref();
    if (directParent === undefined) {
      return false;
    }
    if (directParent.metadata?.componentResultsCopyEntries !== undefined) {
      return true;
    }
    if (!deep) {
      return false;
    }
    const slotEntry =
      direct.slotIndex === undefined
        ? undefined
        : directParent.componentResults?.[direct.slotIndex];
    return (
      slotEntry !== undefined &&
      typeof slotEntry === 'object' &&
      flattenedCopyOriginParents.has(slotEntry)
    );
  };
  // Originating groups named by recorded sibling copies in
  // the lists a followed origin chain passed through: the
  // outer aggregation emitted only the surviving leaf copy,
  // so its emitted set names no foreign group, while the
  // inner list's recorded leaf copies name both groups.
  const discoveredOriginParents = new Map<OccurrenceIdentity, Set<GradingResult>>();
  // Sibling-origin buckets already absorbed into each
  // identity's discovered set, for this pass only: every
  // root copy of one leaf identity discovers against the
  // same origin sets, and re-absorbing a bucket per copy
  // is quadratic in the group count even though every
  // insert is a duplicate. Keying on the bucket object is
  // sound only while a published bucket is never mutated:
  // siblingOriginIndex buckets finish building before
  // siblingOriginsIn returns them, and the sets
  // collectSiblingOriginParents and unionOriginParentSets
  // hand out are likewise never written after publication.
  // Distinct buckets with equal contents still absorb
  // once each. A cross-pass record would skip absorbing
  // into a fresh discovered set, so this map dies with
  // the pass, exactly as discoveredOriginParents does.
  const absorbedSiblingBuckets = new Map<OccurrenceIdentity, Set<Set<GradingResult>>>();
  // Recorded sibling origins per chain parent, indexed once
  // for this pass by canonical identity and assertion:
  // rescanning every recorded slot for every distinct copy
  // identity is quadratic when two groups share many
  // distinct children and the inner aggregate is aggregated
  // again. Nothing in this pass mutates a chain parent's
  // recorded entries or the origin records they resolve
  // through (origin records are written at emission and at
  // recorded-lineage stamping, both outside this pass), and
  // the recorded-slot cache only memoizes a parent's own
  // recorded indexes, so an index built at the first query
  // for a parent reads the same state a later rescan would.
  // Buckets are shared and never mutated once built;
  // consumers only iterate them.
  const siblingOriginIndex = new Map<
    GradingResult,
    Map<GradingResult, Map<string, Set<GradingResult>>>
  >();
  const followedOriginCache = new Map<
    string,
    {
      originParent?: GradingResult;
      originRank: number;
      originChildIndex: number;
      followedThrough: boolean;
      originRecord?: FlattenedCopyOrigin;
    }
  >();
  const siblingOriginsIn = (
    chainParent: GradingResult,
    identity: OccurrenceIdentity,
  ): Set<GradingResult> => {
    let byCanonical = siblingOriginIndex.get(chainParent);
    if (!byCanonical) {
      byCanonical = new Map();
      siblingOriginIndex.set(chainParent, byCanonical);
      const recorded = recordedCopySlotsFor(chainParent, retainedOriginCaches);
      if (recorded && Array.isArray(chainParent.componentResults)) {
        for (const slot of recorded) {
          const entry = chainParent.componentResults[slot];
          if (!entry || typeof entry !== 'object') {
            continue;
          }
          const siblingRecord =
            flattenedCopyOriginParents.get(entry) ??
            flattenedCopyOriginParents.get(resolveIdentity(entry));
          if (siblingRecord === undefined) {
            continue;
          }
          const canonical = canonicalOf(entry);
          let byAssertion = byCanonical.get(canonical);
          if (!byAssertion) {
            byAssertion = new Map();
            byCanonical.set(canonical, byAssertion);
          }
          const assertionKey = occurrenceAssertionKey(entry, undefined);
          let siblings = byAssertion.get(assertionKey);
          if (!siblings) {
            siblings = new Set();
            byAssertion.set(assertionKey, siblings);
          }
          siblings.add(siblingRecord.canonical);
        }
      }
    }
    return byCanonical.get(identity.canonical)?.get(identity.assertionKey) ?? new Set();
  };
  const discoverSiblingOrigins = (
    index: number,
    originChain: GradingResult[] | undefined,
    siblingOriginParents?: Set<GradingResult>,
  ): void => {
    if ((!originChain || originChain.length <= 1) && (siblingOriginParents?.size ?? 0) <= 1) {
      return;
    }
    const identity = identityFor(
      canonicalOf(components[index]),
      occurrenceAssertionKey(components[index], undefined),
    );
    let discovered = discoveredOriginParents.get(identity);
    if (!discovered) {
      discovered = new Set();
      discoveredOriginParents.set(identity, discovered);
    }
    let absorbed = absorbedSiblingBuckets.get(identity);
    if (!absorbed) {
      absorbed = new Set();
      absorbedSiblingBuckets.set(identity, absorbed);
    }
    const absorb = (bucket: Set<GradingResult> | undefined): void => {
      // An empty bucket contributes nothing and the miss
      // path in siblingOriginsIn mints a fresh one per
      // call, so tracking empties would only grow the
      // absorbed set.
      if (!bucket || bucket.size === 0 || absorbed.has(bucket)) {
        return;
      }
      absorbed.add(bucket);
      for (const sibling of bucket) {
        discovered.add(sibling);
      }
    };
    absorb(siblingOriginParents);
    for (const chainParent of originChain ?? []) {
      absorb(siblingOriginsIn(chainParent, identity));
    }
  };
  const followedOriginFor = (
    index: number,
    deep = false,
  ): {
    originParent?: GradingResult;
    originRank: number;
    originChildIndex: number;
    followedThrough: boolean;
    originRecord?: FlattenedCopyOrigin;
  } => {
    const cacheKey = deep ? `${index}:deep` : `${index}`;
    let followed = followedOriginCache.get(cacheKey);
    if (followed) {
      return followed;
    }
    const direct = flattenedCopyOriginParents.get(resolveIdentity(components[index]));
    const directParent = direct?.canonical;
    if (originNeedsFollow(direct, deep)) {
      const info = originSlotInfoFor(
        components[index],
        resolveIdentity,
        savedCopyOriginals,
        emittedCopyOrigins,
        retainedOriginCaches,
        true,
        deep,
      );
      discoverSiblingOrigins(index, info.originChain, info.siblingOriginParents);
      followed = {
        originParent: info.originParent ?? directParent,
        originRank: info.copyOrigin?.parentRank ?? direct?.parentRank ?? 0,
        originChildIndex: info.copyOrigin?.childIndex ?? direct?.childIndex ?? 0,
        followedThrough: info.originParent !== undefined && info.originParent !== directParent,
        originRecord: info.copyOrigin ?? direct,
      };
    } else {
      followed = {
        originParent: directParent,
        originRank: direct?.parentRank ?? 0,
        originChildIndex: direct?.childIndex ?? 0,
        followedThrough: false,
        originRecord: direct,
      };
    }
    followedOriginCache.set(cacheKey, followed);
    return followed;
  };
  // Originating groups emitted for one identity, followed
  // through recorded slots, built once for this list when a
  // dependency root first needs origin filtering: recounting
  // the emitted set per candidate is quadratic when many
  // copies share one identity.
  let followedOriginParentsByIdentity: Map<OccurrenceIdentity, Set<GradingResult>> | undefined;
  // Merged foreign groups per identity, rebuilt when sibling
  // discovery grows: discovery runs inside the settle loop,
  // after earlier candidates may already have read the set, so
  // a merged set handed out earlier must not be the object
  // later discovery writes into.
  const mergedOriginParents = new Map<
    OccurrenceIdentity,
    { discoveredSize: number; groups: Set<GradingResult> }
  >();
  const originParentsFor = (identity: OccurrenceIdentity): Set<GradingResult> | undefined => {
    if (!emittedCopyOrigins) {
      return undefined;
    }
    if (!followedOriginParentsByIdentity) {
      followedOriginParentsByIdentity = new Map();
      for (const copy of emittedCopyOrigins.keys()) {
        const direct = flattenedCopyOriginParents.get(copy);
        const directParent = direct?.canonical;
        if (directParent === undefined) {
          continue;
        }
        // Deep follow, matching the candidate filter origin:
        // a shallow follow can name the inner aggregate as a
        // foreign group where the candidate settled on the
        // group beyond it.
        const originParent = originNeedsFollow(direct, true)
          ? (originSlotInfoFor(
              copy,
              resolveIdentity,
              savedCopyOriginals,
              emittedCopyOrigins,
              retainedOriginCaches,
              true,
              true,
            ).originParent ?? directParent)
          : directParent;
        const copyIdentity = identityFor(
          canonicalOf(copy),
          occurrenceAssertionKey(copy, undefined),
        );
        let groups = followedOriginParentsByIdentity.get(copyIdentity);
        if (!groups) {
          groups = new Set();
          followedOriginParentsByIdentity.set(copyIdentity, groups);
        }
        groups.add(originParent);
      }
    }
    const groups = followedOriginParentsByIdentity.get(identity);
    const discovered = discoveredOriginParents.get(identity);
    if (!discovered || discovered.size === 0) {
      return groups;
    }
    const merged = mergedOriginParents.get(identity);
    if (merged && merged.discoveredSize === discovered.size) {
      return merged.groups;
    }
    const combined = new Set(groups);
    for (const group of discovered) {
      combined.add(group);
    }
    mergedOriginParents.set(identity, { discoveredSize: discovered.size, groups: combined });
    return combined;
  };
  // Whether a dependency root holds an occurrence of the
  // identity from the candidate copy's own originating
  // occurrence: under its originating group, or under no
  // originating group at all, as a detached original standing
  // at the root or inside a retained recorded aggregate does.
  // An original moved under a fresh raw wrapper is that
  // wrapper's occurrence, scoped to it, and does not support
  // a copy moved under a separate wrapper. An occurrence under a
  // different originating group belongs to that group's
  // observation, and linking the copy to that root skipped
  // the surviving leaf of the dropped group when the other
  // group copy settled genuine.
  const rootSupportCache = new Map<
    OccurrenceIdentity,
    Map<GradingResult, Map<number, { supports: boolean; discoveredSize: number }>>
  >();
  const rootSupportsOrigin = (
    identity: OccurrenceIdentity,
    originParent: GradingResult,
    rootIndex: number,
  ): boolean => {
    let byOrigin = rootSupportCache.get(identity);
    if (!byOrigin) {
      byOrigin = new Map();
      rootSupportCache.set(identity, byOrigin);
    }
    let byRoot = byOrigin.get(originParent);
    if (!byRoot) {
      byRoot = new Map();
      byOrigin.set(originParent, byRoot);
    }
    // Sibling discovery can mark more groups foreign after an
    // earlier candidate cached support for this root; a cached
    // answer read against a smaller discovered set would make
    // the verdict depend on candidate order, so it is only
    // reused while discovery has not grown.
    const discoveredSize = discoveredOriginParents.get(identity)?.size ?? 0;
    const cached = byRoot.get(rootIndex);
    if (cached !== undefined && cached.discoveredSize === discoveredSize) {
      return cached.supports;
    }
    const foreignGroups = originParentsFor(identity);
    const root = components[rootIndex];
    const visitedStates = new Map<GradingResult, Set<string>>();
    const stack: {
      node: GradingResult;
      inheritedContext?: InheritedAssertionContext;
      underOrigin: boolean;
      foreign: boolean;
      rawWrapper: boolean;
    }[] = [
      {
        node: root,
        inheritedContext: undefined,
        underOrigin: false,
        foreign: false,
        rawWrapper: false,
      },
    ];
    let supports = false;
    while (stack.length > 0 && !supports) {
      const frame = stack.pop()!;
      const { node } = frame;
      if (!node || typeof node !== 'object') {
        continue;
      }
      const resolved = resolveIdentity(node);
      if (node !== root && excludedEntries.has(resolved)) {
        continue;
      }
      const canonical = canonicalOf(node);
      // Group identities are stable surrogates; a live node
      // names its group through the identity recorded for
      // it, so support under a group copy reads the same
      // before and after the group itself is collected.
      const canonicalGroup = existingEntryIdentity(canonical) ?? canonical;
      const resolvedGroup = existingEntryIdentity(resolved) ?? resolved;
      const underOrigin =
        frame.underOrigin || canonicalGroup === originParent || resolvedGroup === originParent;
      const foreign =
        frame.foreign ||
        (canonicalGroup !== originParent &&
          ((foreignGroups?.has(canonicalGroup) ?? false) ||
            (foreignGroups?.has(resolvedGroup) ?? false)));
      const rawWrapper =
        frame.rawWrapper ||
        (Array.isArray(node.componentResults) &&
          !node.assertion &&
          node.metadata?.componentResultsCopyEntries === undefined &&
          canonicalGroup !== originParent &&
          resolvedGroup !== originParent &&
          !(foreignGroups?.has(canonicalGroup) ?? false) &&
          !(foreignGroups?.has(resolvedGroup) ?? false) &&
          canonical !== identity.canonical);
      const nodeAssertionKey = occurrenceAssertionKey(node, frame.inheritedContext);
      const stateKey = `${occurrenceStateKey(node, frame.inheritedContext)}|${underOrigin ? 1 : 0}|${foreign ? 1 : 0}|${rawWrapper ? 1 : 0}`;
      let states = visitedStates.get(resolved);
      if (!states) {
        states = new Set();
        visitedStates.set(resolved, states);
      }
      if (states.has(stateKey)) {
        continue;
      }
      states.add(stateKey);
      if (
        canonical === identity.canonical &&
        nodeAssertionKey === identity.assertionKey &&
        !isCopyEntry(resolved) &&
        !candidateEntries.has(resolved) &&
        (underOrigin || (!foreign && !rawWrapper))
      ) {
        supports = true;
        break;
      }
      if (Array.isArray(node.componentResults)) {
        const childContext = childAssertionContext(node, frame.inheritedContext);
        for (const child of node.componentResults) {
          if (child && typeof child === 'object') {
            stack.push({
              node: child,
              inheritedContext: childContext,
              underOrigin,
              foreign,
              rawWrapper,
            });
          }
        }
      }
    }
    byRoot.set(rootIndex, { supports, discoveredSize });
    return supports;
  };
  // Originating parent occurrences per identity: the same group
  // object standing at two slots emits copies from two parent
  // occurrences, distinguished by parent rank, and one surviving
  // genuine parent occurrence supports only one of those copies.
  // Keying origins by parent identity alone read the surviving
  // occurrence as support for both copies, so dropping the first
  // group while retaining both copies lost an observation.
  interface CandidateOrigin {
    index: number;
    identity: OccurrenceIdentity;
    originParent?: GradingResult;
    originRank: number;
    originChildIndex: number;
  }
  const candidatesByIdentity = new Map<OccurrenceIdentity, CandidateOrigin[]>();
  for (const index of candidateIndexes) {
    const identity = identityFor(
      canonicalOf(components[index]),
      occurrenceAssertionKey(components[index], undefined),
    );
    if (isLegacyCanonical(components[index], resolveIdentity, savedCopyOriginals)) {
      continue;
    }
    let group = candidatesByIdentity.get(identity);
    if (!group) {
      group = [];
      candidatesByIdentity.set(identity, group);
    }
    const followed = followedOriginFor(index);
    group.push({
      index,
      identity,
      originParent: followed.originParent,
      originRank: followed.originRank,
      originChildIndex: followed.originChildIndex,
    });
  }
  // Refund the externally consumed count of each settled
  // slot a root candidate absorbs, so embedding an aggregate
  // does not count every emitted leaf copy beside it again.
  {
    const absorbSameRecord = sameRecordAbsorption(
      [...candidatesByIdentity.values()].flatMap((group) =>
        group.map((candidate) => {
          const followed = followedOriginFor(candidate.index, true);
          return {
            originRecord: followed.originRecord,
            canonical: candidate.identity.canonical,
            originParent: followed.originParent,
            assertionKey: candidate.identity.assertionKey,
          };
        }),
      ),
    );
    for (const slot of externalOriginSlots) {
      const consumed = externalConsumedByIdentity.get(slot.canonical)?.get(slot.assertionKey);
      const byOrigin = consumed?.byOrigin.get(slot.originParent) ?? 0;
      // The total and the per-origin count refund together,
      // never one without the other: decrementing the total
      // for a slot whose per-origin count is already zero
      // leaves the two counts disagreeing about how many
      // settled copies compete. Such a slot has no competing
      // count to refund, so it must not spend the absorption
      // allowance a later slot could still use either.
      if (!consumed || consumed.total === 0 || byOrigin === 0 || !absorbSameRecord(slot)) {
        continue;
      }
      consumed.total--;
      consumed.byOrigin.set(slot.originParent, byOrigin - 1);
    }
  }
  // Genuine support slots for one identity with several retained
  // copies: genuine occurrences of the identity in total, and
  // genuine occurrences beneath each originating parent. Counts
  // saturate at the candidate count and follow only genuine
  // contexts, so an occurrence inside a skipped copy supports
  // nothing. A cycle back to an ancestor contributes nothing
  // beyond the acyclic paths, matching the ancestor guard
  // summaries apply.
  const genuineSupportSlots = (
    identity: OccurrenceIdentity,
    cap: number,
  ): { total: number; byOrigin: Map<GradingResult, number>; standalone: number } => {
    const { genuineContexts } = genuineAncestorsFor(identity);
    const rootSlotsMemo = new Map<OccurrenceContext, number>();
    const rootSlots = (context: OccurrenceContext): number => {
      const memoized = rootSlotsMemo.get(context);
      if (memoized !== undefined) {
        return memoized;
      }
      const slots = (rootIndexes.get(context) ?? []).filter(
        (index) => !candidateSet.has(index) && !repeatIndexes.has(index),
      ).length;
      rootSlotsMemo.set(context, slots);
      return slots;
    };
    // Descent edges restricted to this identity's genuine
    // contexts, built from genuine parent edges only: scanning
    // a wide wrapper's full child list for every child identity
    // is quadratic when retained groups share many children.
    const genuineChildren = new Map<OccurrenceContext, [OccurrenceContext, number][]>();
    for (const child of genuineContexts) {
      for (const [parent, multiplicity] of parents.get(child) ?? []) {
        if (!genuineContexts.has(parent)) {
          continue;
        }
        let list = genuineChildren.get(parent);
        if (!list) {
          list = [];
          genuineChildren.set(parent, list);
        }
        list.push([child, multiplicity]);
      }
    }
    // Occurrences of a context reachable from genuine roots
    // through genuine contexts, capped.
    const upMemo = new Map<OccurrenceContext, number>();
    const countUp = (start: OccurrenceContext): number => {
      const memoized = upMemo.get(start);
      if (memoized !== undefined) {
        return memoized;
      }
      const visiting = new Set<OccurrenceContext>();
      const stack: { context: OccurrenceContext; expanded: boolean }[] = [
        { context: start, expanded: false },
      ];
      while (stack.length > 0) {
        const { context, expanded } = stack.pop()!;
        if (upMemo.has(context)) {
          continue;
        }
        if (!expanded) {
          if (visiting.has(context)) {
            continue;
          }
          visiting.add(context);
          stack.push({ context, expanded: true });
          for (const parent of parents.get(context)?.keys() ?? []) {
            if (genuineContexts.has(parent) && !upMemo.has(parent)) {
              stack.push({ context: parent, expanded: false });
            }
          }
          continue;
        }
        visiting.delete(context);
        let count = rootSlots(context);
        for (const [parent, multiplicity] of parents.get(context) ?? []) {
          if (!genuineContexts.has(parent) || visiting.has(parent)) {
            continue;
          }
          count += (upMemo.get(parent) ?? 0) * multiplicity;
          if (count >= cap) {
            count = cap;
            break;
          }
        }
        upMemo.set(context, Math.min(count, cap));
      }
      return upMemo.get(start) ?? 0;
    };
    const identityOccurrences = occurrenceNodes.get(identity) ?? new Set<OccurrenceContext>();
    const isGenuineIdentityOccurrence = (context: OccurrenceContext): boolean =>
      identityOccurrences.has(context) &&
      (!candidateEntries.has(context.resolved) || recordedGenuineOccurrence(context));
    // Identity occurrences beneath one occurrence of a context,
    // through genuine contexts, capped.
    const downMemo = new Map<OccurrenceContext, number>();
    const countDown = (start: OccurrenceContext): number => {
      const memoized = downMemo.get(start);
      if (memoized !== undefined) {
        return memoized;
      }
      const visiting = new Set<OccurrenceContext>();
      const stack: { context: OccurrenceContext; expanded: boolean }[] = [
        { context: start, expanded: false },
      ];
      while (stack.length > 0) {
        const { context, expanded } = stack.pop()!;
        if (downMemo.has(context)) {
          continue;
        }
        if (!expanded) {
          if (visiting.has(context)) {
            continue;
          }
          visiting.add(context);
          stack.push({ context, expanded: true });
          for (const [child] of genuineChildren.get(context) ?? []) {
            if (genuineContexts.has(child) && !downMemo.has(child)) {
              stack.push({ context: child, expanded: false });
            }
          }
          continue;
        }
        visiting.delete(context);
        let count = isGenuineIdentityOccurrence(context) ? 1 : 0;
        for (const [child, multiplicity] of genuineChildren.get(context) ?? []) {
          if (!genuineContexts.has(child) || visiting.has(child)) {
            continue;
          }
          count += (downMemo.get(child) ?? 0) * multiplicity;
          if (count >= cap) {
            count = cap;
            break;
          }
        }
        downMemo.set(context, Math.min(count, cap));
      }
      return downMemo.get(start) ?? 0;
    };
    let total = 0;
    for (const occurrence of identityOccurrences) {
      if (genuineContexts.has(occurrence) && isGenuineIdentityOccurrence(occurrence)) {
        total += countUp(occurrence);
        if (total >= cap) {
          total = cap;
          break;
        }
      }
    }
    // Standalone support: genuine original entries standing
    // in this list itself, as a detached original does when a
    // scorer drops every originating group and keeps the
    // original beside a flattened copy, and genuine original
    // entries standing in a retained recorded aggregate list
    // in this list, as that detached original does when the
    // aggregate is re-aggregated and copies of both the
    // original and its skipped copy are emitted beside it.
    // An occurrence nested beneath a fresh wrapper is that
    // wrapper's occurrence, not standalone support, and
    // another copy is its own originating occurrence, so
    // neither counts here: rootSlots is zero for both,
    // because neither stands as a root entry of this list
    // or of a retained recorded aggregate in it. The two
    // terms cannot overlap: rootSlots(occurrence) counts
    // root entries that are the occurrence itself, while
    // the parent term counts root entries that are the
    // aggregate holding it, and an original appearing in
    // both places is two surviving observations.
    let standalone = 0;
    for (const occurrence of identityOccurrences) {
      if (
        genuineContexts.has(occurrence) &&
        isGenuineIdentityOccurrence(occurrence) &&
        !isCopyEntry(occurrence.resolved)
      ) {
        standalone += rootSlots(occurrence);
        // Populate the recorded-owner index for this
        // occurrence's parents before reading it below.
        recordedGenuineOccurrence(occurrence);
        for (const [parent, multiplicity] of parents.get(occurrence) ?? []) {
          if (!genuineContexts.has(parent) || rootSlots(parent) === 0) {
            continue;
          }
          const owner = recordedOwnerIndexes.get(parent.node);
          if (!owner) {
            continue;
          }
          const index = owner.positions.get(occurrence.node);
          if (index !== undefined && !owner.recorded.has(index)) {
            standalone += rootSlots(parent) * multiplicity;
          }
        }
        if (standalone >= cap) {
          standalone = cap;
          break;
        }
      }
    }
    const byOrigin = new Map<GradingResult, number>();
    for (const context of genuineContexts) {
      const slots = countUp(context) * countDown(context);
      if (slots > 0) {
        // Key by the stable group identities of the context:
        // support beneath a copy of the originating group is
        // support from that group, and neither the copy
        // object nor the live group equals the stable
        // identity a retained copy names for its origin,
        // alive or collected.
        for (const origin of groupIdentitiesOf(context.node, context.resolved)) {
          byOrigin.set(origin, Math.min(cap, (byOrigin.get(origin) ?? 0) + slots));
        }
      }
    }
    return { total, byOrigin, standalone };
  };
  // Support beneath one originating parent, across canonical
  // identities split by serialization: the genuine leaf
  // inside a serialized aggregate can keep its own canonical
  // identity while the retained copy beside it names the
  // pre-serialization leaf, yet both carry the same
  // assertion and the occurrence sits beneath the exact
  // originating parent the copy names. Standalone and total
  // support stay identity-scoped above. The cross-identity
  // reading is not exact on assertion alone: a group holding
  // two distinct leaves under the same assertion, cloned
  // with the copy's leaf removed, leaves the sibling leaf
  // beneath the originating parent, and borrowing its support
  // skips the copy that is now the sole surviving occurrence
  // of its leaf. When both canonicals are distinct
  // evaluations this aggregation emitted copies of, they are
  // known to be different deep originals, so that support is
  // the sibling's occurrence and never counts here; the
  // split-identity case has at most one side among the
  // emitted originals, because the serialized leaf keeps a
  // clone canonical no copy was emitted of. A sibling no
  // copy was emitted of either, nested below the flattened
  // level or added by the scorer inside the cloned group,
  // is separated the same way by content: the split leaf
  // is the copy's own leaf serialized, so its reason,
  // verdict, score, assertion, classification, and shape
  // match the copy's canonical, while a distinct sibling
  // leaf differs in at least one of them and never lends
  // its support. A distinct sibling identical in all of
  // them is indistinguishable from the split leaf here.
  const identitiesByAssertion = new Map<string, OccurrenceIdentity[]>();
  for (const byAssertion of identities.values()) {
    for (const other of byAssertion.values()) {
      let list = identitiesByAssertion.get(other.assertionKey);
      if (!list) {
        list = [];
        identitiesByAssertion.set(other.assertionKey, list);
      }
      list.push(other);
    }
  }
  const emittedOriginals = emittedCopyOrigins
    ? emittedOriginalEntries(emittedCopyOrigins)
    : undefined;
  // Called at most once per identity and originating
  // parent in this pass: the multi-candidate allocation
  // asks once per origin, and the single-candidate path
  // below is exclusive to identities the allocation did
  // not settle, so no stored-answer cache is kept here.
  const originSupportSlots = (
    identity: OccurrenceIdentity,
    originParent: GradingResult,
    cap: number,
    knownSlots: number,
  ): number => {
    if (knownSlots > 0) {
      return knownSlots;
    }
    const descendantIdentityCache: DescendantIdentityCache = new Map();
    let slots = 0;
    for (const other of identitiesByAssertion.get(identity.assertionKey) ?? []) {
      if (other.canonical !== identity.canonical) {
        if (emittedOriginals?.has(other.canonical) && emittedOriginals.has(identity.canonical)) {
          continue;
        }
        if (
          other.canonical.reason !== identity.canonical.reason ||
          other.canonical.pass !== identity.canonical.pass ||
          other.canonical.score !== identity.canonical.score ||
          !sameDescendantIdentity(other.canonical, identity.canonical, descendantIdentityCache)
        ) {
          continue;
        }
      }
      slots = Math.max(slots, genuineSupportSlots(other, cap).byOrigin.get(originParent) ?? 0);
      if (slots >= cap) {
        break;
      }
    }
    return slots;
  };
  // Copies settled redundant by genuine support when several
  // retained copies share one identity: each originating parent
  // occurrence supports one copy, allocated to the highest
  // originating rank first, so a scorer dropping the first of
  // two group occurrences and retaining both copies leaves the
  // first copy as the surviving occurrence of the dropped
  // group. Copies with no recorded origin take whatever genuine
  // support the originating copies did not claim.
  const allocatedSkipped = new Set<number>();
  for (const [identity, group] of candidatesByIdentity) {
    if (group.length < 2) {
      continue;
    }
    const externalConsumed = externalConsumedFor(identity);
    const slots = genuineSupportSlots(identity, group.length + externalConsumed);
    const { ancestors } = genuineAncestorsFor(identity);
    const byOrigin = new Map<GradingResult, CandidateOrigin[]>();
    const unknownOrigin: CandidateOrigin[] = [];
    for (const candidate of group) {
      if (candidate.originParent === undefined) {
        unknownOrigin.push(candidate);
        continue;
      }
      let list = byOrigin.get(candidate.originParent);
      if (!list) {
        list = [];
        byOrigin.set(candidate.originParent, list);
      }
      list.push(candidate);
    }
    let allocated = 0;
    let externalAbsorbedByOrigin = 0;
    for (const [originParent, candidates] of byOrigin) {
      const grossOriginSlots = Math.max(
        originSupportSlots(
          identity,
          originParent,
          group.length + externalConsumed,
          slots.byOrigin.get(originParent) ?? 0,
        ),
        ancestors.has(originParent) ? 1 : 0,
      );
      externalAbsorbedByOrigin += Math.min(
        externalConsumedFor(identity, originParent),
        grossOriginSlots,
      );
      const originSlots = Math.min(
        candidates.length,
        Math.max(0, grossOriginSlots - externalConsumedFor(identity, originParent)),
      );
      candidates.sort(
        (a, b) =>
          b.originRank - a.originRank ||
          b.originChildIndex - a.originChildIndex ||
          b.index - a.index,
      );
      for (let rank = 0; rank < originSlots; rank++) {
        allocatedSkipped.add(candidates[rank].index);
        allocated++;
      }
    }
    // Standalone genuine support, such as a detached original
    // the scorer kept after dropping every originating group,
    // settles retained copies the origin-specific support did
    // not: the detached original is one surviving observation,
    // so one of the copies beside it is redundant. External
    // settled copies that no origin-specific slot absorbed
    // spend standalone support first.
    const standaloneSlots = Math.max(
      0,
      slots.standalone - Math.max(0, externalConsumed - externalAbsorbedByOrigin),
    );
    if (standaloneSlots > 0) {
      const remaining = [...byOrigin.values()]
        .flat()
        .filter((candidate) => !allocatedSkipped.has(candidate.index))
        .sort(
          (a, b) =>
            b.originRank - a.originRank ||
            b.originChildIndex - a.originChildIndex ||
            b.index - a.index,
        );
      for (let rank = 0; rank < Math.min(standaloneSlots, remaining.length); rank++) {
        allocatedSkipped.add(remaining[rank].index);
        allocated++;
      }
    }
    const unknownSlots = Math.min(
      unknownOrigin.length,
      Math.max(
        slots.total - allocated - externalConsumed,
        allocated === 0 && externalConsumed === 0 && cachedOccurrenceRoots(identity).hasGenuineRoot
          ? 1
          : 0,
      ),
    );
    unknownOrigin.sort((a, b) => a.index - b.index);
    for (let rank = 0; rank < unknownSlots; rank++) {
      allocatedSkipped.add(unknownOrigin[rank].index);
    }
  }
  // Distinct originating occurrences emitted for this identity in
  // this aggregation: a filtered copy still names an originating
  // occurrence, so one surviving candidate can carry
  // origin-specific support.
  const emittedOriginCount = (identity: OccurrenceIdentity): number =>
    emittedCopyOrigins
      ? (emittedOriginCounts(emittedCopyOrigins)
          .get(identity.canonical)
          ?.get(identity.assertionKey) ?? 0)
      : 0;
  const undecidedRoots = new Map<number, Set<number>>();
  const dependents = new Map<number, number[]>();
  const decisionQueue: { index: number; skipped: boolean }[] = [];
  const settledSkipped = new Set<number>();
  // Sibling discovery for every candidate runs before any
  // candidate roots are filtered below: discovery inside the
  // settle loop would let an earlier candidate keep a root a
  // later candidate's discovery rules out, so the verdict
  // would depend on candidate order. The deep follow is
  // cached per index, so the loop reuses it, and a candidate
  // whose origin needs no follow costs one recorded-origin
  // lookup.
  for (const index of candidateIndexes) {
    if (!isLegacyCanonical(components[index], resolveIdentity, savedCopyOriginals)) {
      followedOriginFor(index, true);
    }
  }
  for (const index of candidateIndexes) {
    if (isLegacyCanonical(components[index], resolveIdentity, savedCopyOriginals)) {
      // A legacy copy carries no recorded original, so no surviving
      // occurrence can settle it either way. Its recorded role
      // stands: it stays skipped when its list is re-recorded, even
      // if a scorer removed the original, the bounded undercount
      // documented on the provenance field. Content matching an
      // original for it is exactly the inference that double
      // counted deeper reload shapes.
      settledSkipped.add(index);
      decisionQueue.push({ index, skipped: true });
      continue;
    }
    const identity = identityFor(
      canonicalOf(components[index]),
      occurrenceAssertionKey(components[index], undefined),
    );
    const followedOrigin = followedOriginFor(index);
    const deepFollowedOrigin = followedOriginFor(index, true);
    const originParent = deepFollowedOrigin.followedThrough
      ? deepFollowedOrigin.originParent
      : followedOrigin.originParent;
    // A copy whose identity was emitted from several originating
    // occurrences is settled by support from its own originating
    // parent alone, however many emitted copies survived
    // filtering: two groups reusing one child emit two copies,
    // and a scorer dropping the first group and the second copy
    // leaves the first copy as that group's surviving
    // occurrence, which the second group must not suppress
    // through identity-wide support. Emitted multiplicity is
    // counted once per identity below and never read in the
    // multi-candidate branch, where allocated support already
    // settles each copy: reading the identity's whole origin
    // map per candidate was quadratic when many distinct groups
    // reused one child and every copy shared one identity.
    const cached =
      (candidatesByIdentity.get(identity)?.length ?? 0) > 1
        ? {
            candidateRoots: genuineAncestorsFor(identity).candidateRoots,
            hasGenuineRoot: allocatedSkipped.has(index),
          }
        : originParent !== undefined &&
            (emittedOriginCount(identity) > 1 || deepFollowedOrigin.followedThrough)
          ? (() => {
              const support = genuineAncestorsFor(identity);
              const externalConsumed = externalConsumedFor(identity, originParent);
              const slots = genuineSupportSlots(
                identity,
                externalConsumedFor(identity) + externalConsumed + 1,
              );
              // Support beneath the originating parent, plus
              // standalone support such as a detached original
              // kept after both originating groups were dropped.
              // Support beneath a foreign originating group is
              // that group's observation and counts for neither.
              // Standalone support net of external settled
              // copies no origin-specific slot absorbed, the
              // same netting the multi-candidate allocation
              // applies: a foreign origin's settled copy can
              // spend the detached original, and it must not
              // settle this copy a second time.
              let externalAbsorbedByOrigin = 0;
              for (const [origin, originSlots] of slots.byOrigin) {
                externalAbsorbedByOrigin += Math.min(
                  externalConsumedFor(identity, origin),
                  originSlots,
                );
              }
              const standaloneNet = Math.max(
                0,
                slots.standalone -
                  Math.max(0, externalConsumedFor(identity) - externalAbsorbedByOrigin),
              );
              const originSlots = Math.max(
                originSupportSlots(
                  identity,
                  originParent,
                  externalConsumedFor(identity) + externalConsumed + 1,
                  slots.byOrigin.get(originParent) ?? 0,
                ),
                support.ancestors.has(originParent) ? 1 : 0,
              );
              const genuineSlots = originSlots + standaloneNet;
              return {
                candidateRoots: support.candidateRoots,
                // standaloneNet already charges external
                // consumption no origin slot absorbed, so
                // only the part this origin's slots absorbed
                // is charged again here.
                hasGenuineRoot: genuineSlots > Math.min(externalConsumed, originSlots),
              };
            })()
          : (() => {
              const roots = cachedOccurrenceRoots(identity);
              const externalConsumed = externalConsumedFor(identity);
              if (!roots.hasGenuineRoot || externalConsumed === 0) {
                return roots;
              }
              return {
                candidateRoots: roots.candidateRoots,
                hasGenuineRoot:
                  genuineSupportSlots(identity, externalConsumed + 1).total > externalConsumed,
              };
            })();
    if (cached.hasGenuineRoot) {
      // An occurrence under a genuine entry settles this copy as
      // redundant whatever the other copies decide. Settle it before
      // copying its candidate roots: when many groups share one
      // child, that root set holds every group copy, and copying it
      // for each already settled leaf copy is quadratic.
      settledSkipped.add(index);
      decisionQueue.push({ index, skipped: true });
      continue;
    }
    const candidateRoots = new Set(cached.candidateRoots);
    candidateRoots.delete(index);
    const deepOrigin = candidateRoots.size > 0 ? followedOriginFor(index, true) : followedOrigin;
    const filterOrigin = deepOrigin.followedThrough ? deepOrigin.originParent : originParent;
    if (
      filterOrigin !== undefined &&
      candidateRoots.size > 0 &&
      (emittedOriginCount(identity) > 1 || deepOrigin.followedThrough)
    ) {
      // Dependency roots settle this copy only through an
      // occurrence from its own originating occurrence: a
      // root holding the shared entry under a different
      // originating group is that group's observation, not
      // support for this copy.
      for (const root of candidateRoots) {
        if (!rootSupportsOrigin(identity, filterOrigin, root)) {
          candidateRoots.delete(root);
        }
      }
    }
    undecidedRoots.set(index, candidateRoots);
    for (const root of candidateRoots) {
      let list = dependents.get(root);
      if (!list) {
        list = [];
        dependents.set(root, list);
      }
      list.push(index);
    }
    if (candidateRoots.size === 0) {
      decisionQueue.push({ index, skipped: false });
    }
  }
  return resolveCopyDecisions(
    candidateIndexes,
    undecidedRoots,
    dependents,
    settledSkipped,
    decisionQueue,
  );
}

// Copy roles for the flattened lists inside retained entries, keyed
// by the entry's index path from the root list (for example "0" for
// the first root entry and "0.2" for its third component). Recording
// only the root roles leaves each nested list to copy quotas inferred
// from its retained groups, or to a raw reading when the list sits
// under a group summaries treat as never flattened: a scorer that
// adds a classifier beneath a group inside an assert-set, edits an
// original or a copy in place, or returns a fresh wrapper holding
// the flattened list it received breaks the content match those
// quotas rely on, or hides the copies from them entirely, and an
// independent identical sibling is discarded or a copy is scored
// again. Roles are recorded for any list this module emitted copies
// into, which the copy registry recognizes wherever the scorer
// relocated that list, and for an assert-set list when a component
// list in its subtree changed while the scorer ran. A set list with
// neither keeps the quota reading, which covers a set result
// assembled outside this module, whose copies the registry cannot
// recognize. The walk follows the entries summaries visit: retained
// copies are not descended into, and a shared entry is recorded at
// every retained path that reaches it, because persistence expands
// each occurrence into its own object with its own index path. A
// cycle back to an ancestor is not descended into again, and a
// subtree holding no recordable list is pruned by identity, so a
// shared raw subtree is not rewalked at every occurrence.
// Every entry whose subtree holds a changed component list, found by
// propagating the changed owners up the reachable parent edges.
function changedSubtreeOwners(
  scoringComponents: GradingResult[],
  changedListOwners: Set<GradingResult>,
  resolveIdentity: ResolveIdentity,
): Set<GradingResult> {
  const parents = new Map<GradingResult, Set<GradingResult>>();
  const reachable = new Set<GradingResult>();
  const graphStack = [...scoringComponents];
  while (graphStack.length > 0) {
    const node = graphStack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const resolvedNode = resolveIdentity(node);
    if (reachable.has(resolvedNode)) {
      continue;
    }
    reachable.add(resolvedNode);
    if (Array.isArray(node.componentResults)) {
      for (const child of node.componentResults) {
        if (!child || typeof child !== 'object') {
          continue;
        }
        const resolvedChild = resolveIdentity(child);
        let childParents = parents.get(resolvedChild);
        if (!childParents) {
          childParents = new Set();
          parents.set(resolvedChild, childParents);
        }
        childParents.add(resolvedNode);
        graphStack.push(child);
      }
    }
  }
  const subtreeChanged = new Set<GradingResult>();
  const changedStack = [...changedListOwners].filter((node) => reachable.has(node));
  while (changedStack.length > 0) {
    const node = changedStack.pop()!;
    if (subtreeChanged.has(node)) {
      continue;
    }
    subtreeChanged.add(node);
    const nodeParents = parents.get(node);
    if (nodeParents) {
      for (const parent of nodeParents) {
        changedStack.push(parent);
      }
    }
  }

  return subtreeChanged;
}

// Nested copies the list-local lookup left canonical, resolved
// against surviving aliases outside their own list: a scorer can
// remove a group from an assert-set while retaining the root list,
// leaving the root group copy canonical, and the classifier copy
// remaining inside the set is still a copy of the classifier that
// group holds. A flattened copy entry itself is not an occurrence of
// the evaluation it stands for, and occurrences under a recorded
// root copy do not count, since summaries skip that entry. A shared
// subtree is expanded once per candidate ancestor set that no
// earlier expansion dominates: an occurrence under fewer candidate
// ancestors supports a copy at least as strongly, so a dominated
// expansion records nothing new, while a genuine path reached after
// paths beneath skipped candidates still records its support.
interface NestedCopyCandidate {
  canonical: GradingResult;
  // Effective assertion the candidate copy is scored under: an
  // occurrence supports it only under the same assertion, so a
  // child shared by groups carrying different expected classes
  // does not support skipping the other class's copy.
  assertionKey: string;
  entryPath: string;
  setPath: string;
  index: number;
  resolved: boolean;
  // The group this copy was emitted beside, when the aggregation
  // emitted copies of this identity from more than one
  // originating occurrence: support then settles this candidate
  // only from an occurrence under that originating group, as at
  // the root. A scorer wrapping the first group's copy beside
  // the second group leaves the wrapped copy as the first
  // group's surviving occurrence, which the second group's
  // child must not suppress through identity-wide support.
  originParent?: GradingResult;
  // The emitted source slot inside that group: one group
  // holding the same child at two child indexes, or standing
  // at two slots itself, emits copies from distinct slots,
  // and support from one slot's surviving occurrence must not
  // settle another slot's copy through the shared group.
  originChildIndex?: number;
  originParentRank?: number;
  // Every group this identity was emitted beside in this
  // aggregation, shared by the identity's candidates: an
  // occurrence under one of them settles only that group's
  // candidates, while an occurrence under none of them is the
  // standalone genuine entry and settles every candidate.
  originParents?: Set<GradingResult>;
  // The followed origin record this candidate stands for: a
  // settled copy naming the same record is the same copy role
  // re-emitted, not a competing distinct copy.
  originRecord?: FlattenedCopyOrigin;
}

// An origin slot a copy outside the nested candidates already
// settled as skipped, at the root or inside a list whose roles
// the list-local lookup recorded. That copy consumed one genuine
// occurrence of its originating group, so the nested allocation
// below must not spend the same occurrence again on a candidate
// in the same child column: retaining one group occurrence, the
// first copy at the root, and the second copy in a wrapper would
// otherwise suppress both copies and lose the dropped group
// occurrence, where keeping both copies at the root or in
// wrappers counts it.
interface ExternalOriginSlot {
  canonical: GradingResult;
  assertionKey: string;
  originParent: GradingResult;
  originChildIndex: number;
  // The followed origin record of the settled copy, so a
  // candidate standing for that same record does not pay for
  // it again: the candidate is that copy role re-emitted by a
  // later aggregation, and the genuine occurrence that settled
  // the recorded copy settles the candidate too. Distinct
  // copies emitted from distinct originating occurrences carry
  // distinct records and still compete for one occurrence.
  originRecord?: FlattenedCopyOrigin;
}

// Supporting occurrences of each candidate: for every occurrence of
// the candidate's evaluation outside the candidate's own subtree,
// the candidates whose subtrees hold that occurrence. An occurrence
// counts only where calibration will actually traverse: an entry
// recorded as a copy in its parent list, at the root or nested under
// a wrapper a scorer returned, is skipped with its whole subtree, so
// a classifier surviving only inside such a skipped group copy does
// not make the copy outside it redundant. A candidate resolved as a
// copy is likewise skipped, which can withdraw the only occurrence
// supporting another candidate, so the ancestor candidates are
// recorded with each occurrence and settled by dependency
// resolution below rather than by rescanning the tree.
function recordCandidateOccurrence(
  group: number[],
  candidates: NestedCopyCandidate[],
  occurrences: number[][][],
  seenOccurrences: (Set<string> | undefined)[],
  path: string,
  ancestors: number[],
): void {
  for (const candidateIndex of group) {
    const candidate = candidates[candidateIndex];
    if (path === candidate.entryPath || path.startsWith(`${candidate.entryPath}.`)) {
      continue;
    }
    const key = ancestors.join(',');
    // Allocated on first recorded support: a wide cyclic
    // component records none, and a set per candidate there
    // is garbage-collection work with no verdict in it.
    const seen = (seenOccurrences[candidateIndex] ??= new Set());
    if (!seen.has(key)) {
      seen.add(key);
      occurrences[candidateIndex].push(ancestors);
    }
  }
}

function candidateOccurrenceAncestors(
  scoringComponents: GradingResult[],
  rootCopies: Set<number> | undefined,
  nestedCopies: Map<string, Set<number>>,
  candidates: NestedCopyCandidate[],
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
  // Stamped lineage without the received occurrence allowance:
  // a serialized repeat of an originating group past its
  // allowance is a genuine repeat occurrence, but it still
  // stands for that group, so the child inside it settles
  // only that group's candidates instead of reading as the
  // standalone genuine entry. Identity when no scorer ran.
  resolveLineage: ResolveIdentity = identityResolve,
  externalOriginSlots: ExternalOriginSlot[] = [],
  receivedOwners: Set<GradingResult> = new Set(),
): number[][][] {
  // One originating slot, or a whole originating group when
  // the slot is not yet known. Tokens are interned per group
  // so chain origin sets compare by identity.
  interface OriginToken {
    parent: GradingResult;
    parentRank?: number;
    childIndex?: number;
    // The child identity the slot holds. The emitted child
    // index is a rank among matching child objects, so two
    // distinct children of one group both record index 0;
    // a slot key without the child identity cannot tell
    // their copies apart, and support descending into the
    // group at an absolute index never names the second
    // child's slot. Recording and descent therefore key
    // every slot by parent, rank, child identity, and the
    // matching rank together.
    child?: GradingResult;
  }
  const originTokensByParent = new Map<GradingResult, Map<string, OriginToken>>();
  const originChildIds = new Map<GradingResult, number>();
  const originChildId = (child: GradingResult): number => {
    let id = originChildIds.get(child);
    if (id === undefined) {
      id = originChildIds.size;
      originChildIds.set(child, id);
    }
    return id;
  };
  const originToken = (
    parent: GradingResult,
    parentRank?: number,
    childIndex?: number,
    child?: GradingResult,
  ): OriginToken => {
    let bySlot = originTokensByParent.get(parent);
    if (!bySlot) {
      bySlot = new Map();
      originTokensByParent.set(parent, bySlot);
    }
    const key =
      parentRank === undefined
        ? ''
        : `${parentRank}:${child === undefined ? -1 : originChildId(child)}:${childIndex}`;
    let token = bySlot.get(key);
    if (!token) {
      token = { parent, parentRank, childIndex, child };
      bySlot.set(key, token);
    }
    return token;
  };
  // Candidate slots per originating group. A support tie
  // names its exact slot only when a candidate was emitted
  // from that slot; every other slot of the group shares one
  // other-slot tie, so a shared branch standing in many
  // non-candidate slots still expands once instead of once
  // per slot or per rank.
  const candidateSlotsByParent = new Map<GradingResult, Set<string>>();
  // Candidate parent ranks by originating group and child
  // index, for allocating a genuine group occurrence to a
  // candidate in its child column below. The highest rank
  // is tracked as candidates record, never spread into a
  // call: one group object standing at 150,000 slots puts
  // that many ranks in one column, and spreading them
  // exceeds the engine argument limit.
  interface CandidateColumn {
    ranks: Set<number>;
    highestRank: number;
    // Ranks a genuine occurrence already allocated to, and
    // the highest rank not yet allocated, walked down as
    // allocations consume it so each allocation is constant
    // time however wide the column is.
    usedRanks: Set<number>;
    highestUnusedRank: number;
    // Genuine occurrences in this column already consumed by
    // copies settled skipped outside the nested candidates,
    // by the assertion those copies were scored under. Each
    // genuine occurrence the walk enters first under that
    // assertion pays one of those copies before it may
    // allocate to a candidate; an occurrence under another
    // assertion, or beneath a candidate ancestor whose own
    // role is undecided, pays none.
    externalConsumed: Map<string, number>;
  }
  const candidateColumnsByParentChild = new Map<
    GradingResult,
    Map<GradingResult, Map<number, CandidateColumn>>
  >();
  // Candidate ranks not yet allocated, per originating
  // group across its child columns. Forced re-expansion of
  // a shared branch holding such a group stops once this
  // reaches zero: only the first expansions can allocate a
  // candidate, and expanding every later occurrence of a
  // large shared subtree would be quadratic work the
  // domination check exists to prune.
  const remainingAllocationsByParent = new Map<GradingResult, number>();
  const recordCandidateSlot = (
    parent: GradingResult,
    parentRank: number,
    childIndex: number,
    child: GradingResult,
  ): void => {
    let candidateSlots = candidateSlotsByParent.get(parent);
    if (!candidateSlots) {
      candidateSlots = new Set();
      candidateSlotsByParent.set(parent, candidateSlots);
    }
    candidateSlots.add(`${parentRank}:${originChildId(child)}:${childIndex}`);
    let columnsByChild = candidateColumnsByParentChild.get(parent);
    if (!columnsByChild) {
      columnsByChild = new Map();
      candidateColumnsByParentChild.set(parent, columnsByChild);
    }
    let columnsByIndex = columnsByChild.get(child);
    if (!columnsByIndex) {
      columnsByIndex = new Map();
      columnsByChild.set(child, columnsByIndex);
    }
    let column = columnsByIndex.get(childIndex);
    if (!column) {
      column = {
        ranks: new Set(),
        highestRank: parentRank,
        usedRanks: new Set(),
        highestUnusedRank: parentRank,
        externalConsumed: new Map(),
      };
      columnsByIndex.set(childIndex, column);
    }
    if (!column.ranks.has(parentRank)) {
      remainingAllocationsByParent.set(parent, (remainingAllocationsByParent.get(parent) ?? 0) + 1);
    }
    column.ranks.add(parentRank);
    if (parentRank > column.highestRank) {
      column.highestRank = parentRank;
      column.highestUnusedRank = parentRank;
    }
  };
  const originSlotToken = (
    parent: GradingResult,
    parentRank: number,
    childIndex: number,
    child: GradingResult,
  ): OriginToken =>
    candidateSlotsByParent.get(parent)?.has(`${parentRank}:${originChildId(child)}:${childIndex}`)
      ? originToken(parent, parentRank, childIndex, child)
      : originToken(parent, -1, -1);
  // The slot tie for a child entered inside a genuine
  // occurrence of an originating group. The walk rank of
  // that occurrence need not be the rank its copies were
  // emitted at: a scorer dropping the first occurrence of
  // one group object and retaining the second beside a
  // wrapper holding the second copy leaves a genuine
  // occurrence that settles that copy, although the walk
  // reaches it first. Genuine occurrences therefore allocate
  // to candidate ranks in the same child column, the exact
  // rank when a candidate sits there unused and otherwise
  // the highest unused candidate rank, tracking ranks
  // already allocated so two genuine occurrences never land
  // on the same candidate: one genuine occurrence settles
  // one candidate in the column and no more, as root
  // allocation settles copies by genuine support slots. With
  // every candidate rank allocated, the descent keeps the
  // other-slot tie and settles no further candidate. An
  // orphaned copy tie stays exact above: distinct
  // originating occurrences both surviving settle neither.
  // A copy already settled skipped outside the candidates, at
  // the root or in a list-local recording, consumed one of
  // these genuine occurrences first: the descent pays that
  // copy and keeps the other-slot tie, so the same retained
  // group occurrence never settles both that copy and a
  // nested candidate in the column.
  const originDescentToken = (
    parent: GradingResult,
    walkRank: number,
    childIndex: number,
    child: GradingResult,
    assertionKey: string,
    conditional: boolean,
  ): OriginToken => {
    const column = candidateColumnsByParentChild.get(parent)?.get(child)?.get(childIndex);
    if (!column || column.ranks.size === 0) {
      return originToken(parent, -1, -1);
    }
    const externalPending = column.externalConsumed.get(assertionKey) ?? 0;
    if (externalPending > 0) {
      if (!conditional) {
        column.externalConsumed.set(assertionKey, externalPending - 1);
      }
      return originToken(parent, -1, -1);
    }
    // An occurrence scored under an assertion no candidate in
    // this column carries settles none of them, so it must not
    // allocate a candidate rank a later occurrence under the
    // candidate assertion needs.
    const columnAssertions = candidateAssertionsByColumn.get(parent)?.get(child)?.get(childIndex);
    if (columnAssertions && !columnAssertions.has(assertionKey)) {
      return originToken(parent, -1, -1);
    }
    let chosenRank: number;
    if (column.ranks.has(walkRank) && !column.usedRanks.has(walkRank)) {
      chosenRank = walkRank;
    } else {
      while (
        column.highestUnusedRank >= 0 &&
        (!column.ranks.has(column.highestUnusedRank) ||
          column.usedRanks.has(column.highestUnusedRank))
      ) {
        column.highestUnusedRank--;
      }
      if (column.highestUnusedRank < 0) {
        return originToken(parent, -1, -1);
      }
      chosenRank = column.highestUnusedRank;
    }
    column.usedRanks.add(chosenRank);
    remainingAllocationsByParent.set(parent, (remainingAllocationsByParent.get(parent) ?? 1) - 1);
    return originToken(parent, chosenRank, childIndex, child);
  };
  interface CandidateGroup {
    // Candidates settled by any supporting occurrence of the
    // identity, and candidates settled only by an occurrence
    // under their originating group, keyed by that group so an
    // occurrence records support for its own origin's candidates
    // without rescanning every candidate sharing the identity.
    plain: number[];
    // Origin indexes are allocated only for a group holding
    // an origin-matched candidate: a wide list of distinct
    // plain candidates otherwise builds five empty maps and
    // sets per candidate.
    byOrigin?: Map<OriginToken, number[]>;
    // Candidates by originating group alone, for an occurrence
    // tied to the group before any slot narrows it.
    byOriginParent?: Map<GradingResult, number[]>;
    // Every originating group for the identity, resolved, and
    // the candidate targets already computed for an occurrence
    // under a given set of those groups, so repeated alias
    // occurrences coalesce instead of rebuilding the target
    // list for the whole group each time.
    originParents?: Set<GradingResult>;
    originParentSets?: Set<Set<GradingResult>>;
    targetsByOrigins?: Map<string, number[]>;
  }
  const byCanonical = new Map<GradingResult, Map<string, CandidateGroup>>();
  const candidateIndexByPath = new Map<string, number>();
  // Assertion keys of the candidates in each origin column, so
  // an external slot only consumes a genuine occurrence from a
  // column holding a candidate scored under the same assertion:
  // a copy settled under another expected class never spends
  // the occurrence that settles this class's candidate.
  const candidateAssertionsByColumn = new Map<
    GradingResult,
    Map<GradingResult, Map<number, Set<string>>>
  >();
  const originParents = new Set<GradingResult>();
  const originIds = new Map<OriginToken, number>();
  const originId = (origin: OriginToken): number => {
    let id = originIds.get(origin);
    if (id === undefined) {
      id = originIds.size;
      originIds.set(origin, id);
    }
    return id;
  };
  const recordCandidateAssertion = (candidate: NestedCopyCandidate): void => {
    let assertionsByChild = candidateAssertionsByColumn.get(candidate.originParent!);
    if (!assertionsByChild) {
      assertionsByChild = new Map();
      candidateAssertionsByColumn.set(candidate.originParent!, assertionsByChild);
    }
    let assertionsByIndex = assertionsByChild.get(candidate.canonical);
    if (!assertionsByIndex) {
      assertionsByIndex = new Map();
      assertionsByChild.set(candidate.canonical, assertionsByIndex);
    }
    let assertions = assertionsByIndex.get(candidate.originChildIndex!);
    if (!assertions) {
      assertions = new Set();
      assertionsByIndex.set(candidate.originChildIndex!, assertions);
    }
    assertions.add(candidate.assertionKey);
  };
  candidates.forEach((candidate, index) => {
    let byAssertion = byCanonical.get(candidate.canonical);
    if (!byAssertion) {
      byAssertion = new Map();
      byCanonical.set(candidate.canonical, byAssertion);
    }
    let group = byAssertion.get(candidate.assertionKey);
    if (!group) {
      group = { plain: [] };
      byAssertion.set(candidate.assertionKey, group);
    }
    if (
      candidate.originParents &&
      !(group.originParentSets ??= new Set()).has(candidate.originParents)
    ) {
      group.originParentSets.add(candidate.originParents);
      for (const parent of candidate.originParents) {
        // Stable group identities, the same objects the
        // walk below derives for a live group, its copy, or
        // its slot after collection.
        originParents.add(parent);
        (group.originParents ??= new Set()).add(parent);
      }
    }
    if (candidate.originParent) {
      originParents.add(candidate.originParent);
      // A candidate whose emitted slot is unknown files
      // under the whole group alone, never an invented slot
      // 0:0 and never as a plain candidate a standalone
      // occurrence could settle: only support tied to the
      // whole group settles it, and slot support leaves it
      // standing, a bounded undercount.
      const slotKnown =
        candidate.originParentRank !== undefined && candidate.originChildIndex !== undefined;
      const token = slotKnown
        ? originToken(
            candidate.originParent,
            candidate.originParentRank,
            candidate.originChildIndex,
            candidate.canonical,
          )
        : originToken(candidate.originParent);
      const byOriginMap = (group.byOrigin ??= new Map());
      let byOrigin = byOriginMap.get(token);
      if (!byOrigin) {
        byOrigin = [];
        byOriginMap.set(token, byOrigin);
      }
      byOrigin.push(index);
      const byOriginParentMap = (group.byOriginParent ??= new Map());
      let byOriginParent = byOriginParentMap.get(candidate.originParent);
      if (!byOriginParent) {
        byOriginParent = [];
        byOriginParentMap.set(candidate.originParent, byOriginParent);
      }
      byOriginParent.push(index);
      if (slotKnown) {
        recordCandidateSlot(
          candidate.originParent,
          candidate.originParentRank!,
          candidate.originChildIndex!,
          candidate.canonical,
        );
        recordCandidateAssertion(candidate);
      }
    } else {
      group.plain.push(index);
    }
    candidateIndexByPath.set(candidate.entryPath, index);
  });
  // A settled slot a nested candidate absorbs does not count
  // as externally consumed in its column, so retaining an
  // aggregate beside wrappers around its emitted leaf copies
  // does not count every leaf again. Only a slot that would
  // otherwise compete in a candidate column spends the
  // absorption allowance: a slot in another column, or under
  // an assertion no candidate in its column carries, consumes
  // nothing here, and letting it absorb first would waste the
  // allowance on the order slots happen to be visited.
  const absorbSameRecord = sameRecordAbsorption(candidates);
  for (const slot of externalOriginSlots) {
    const assertions = candidateAssertionsByColumn
      .get(slot.originParent)
      ?.get(slot.canonical)
      ?.get(slot.originChildIndex);
    if (!assertions?.has(slot.assertionKey)) {
      continue;
    }
    const column = candidateColumnsByParentChild
      .get(slot.originParent)
      ?.get(slot.canonical)
      ?.get(slot.originChildIndex);
    if (!column || absorbSameRecord(slot)) {
      continue;
    }
    column.externalConsumed.set(
      slot.assertionKey,
      (column.externalConsumed.get(slot.assertionKey) ?? 0) + 1,
    );
  }
  // Ancestor chain of a walk frame, linked so extending it is
  // constant time: an occurrence supports an origin-matched
  // candidate only when its chain holds the candidate's
  // originating group, and a shared subtree first expanded
  // outside that group must expand again inside it.
  interface ChainFrame {
    node: GradingResult;
    parent?: ChainFrame;
    // Originating slots and groups on this chain, shared with
    // the parent frame when this node adds none, so reading
    // them never rescans the chain: the walk asks at every
    // occurrence and again for every earlier expansion it
    // compares against.
    origins: Set<OriginToken>;
  }
  // An earlier expansion dominates a later one only when
  // support recorded there settles at least everything the
  // later walk could, wherever inside the shared subtree the
  // occurrence sits. A walk under no originating group is the
  // standalone genuine entry and settles every candidate at
  // the subtree root, but an originating group inside the
  // subtree narrows both walks, and the grouped walk then
  // also settles its own group's candidates, so neither a
  // standalone walk nor a grouped walk dominates the other.
  // Between grouped walks, the earlier must hold every
  // originating group the later chain holds, since support
  // recorded outside a candidate's originating group does
  // not settle that candidate and the subtree must expand
  // again inside the group. With no origin-matched
  // candidates the origin sets are empty and this is the
  // plain domination check.
  const originsDominate = (
    priorOrigins: Set<OriginToken> | undefined,
    currentOrigins: Set<OriginToken> | undefined,
  ): boolean => {
    if (!currentOrigins || currentOrigins.size === 0) {
      return !priorOrigins || priorOrigins.size === 0;
    }
    if (!priorOrigins || priorOrigins.size < currentOrigins.size) {
      return false;
    }
    for (const origin of currentOrigins) {
      if (!priorOrigins.has(origin)) {
        return false;
      }
    }
    return true;
  };
  const occurrences: number[][][] = candidates.map(() => []);
  const seenOccurrences: (Set<string> | undefined)[] = candidates.map(() => undefined);
  // Support already recorded for each occurrence identity, by the
  // candidate ancestors of the occurrence that recorded it. Every
  // candidate sharing that identity receives the same support from
  // an occurrence, except a candidate whose own subtree holds the
  // occurrence, and those candidates are exactly the candidate
  // ancestors of the occurrence path. A second occurrence under the
  // same candidate ancestors therefore records nothing new for any
  // candidate in the group, so it is coalesced here instead of
  // rescanning the whole group: a grader reusing one child
  // throughout its list, with each emitted copy moved into its own
  // wrapper, otherwise rescans ten thousand candidates for each of
  // the ten thousand alias occurrences.
  const recordedSupport = new Map<GradingResult, Map<string, Set<string>>>();
  // Recorded copy indexes keyed once per recorded array:
  // checking every sibling against the recorded array by
  // scanning it is quadratic in the width of a wide recorded
  // list, and the same array is reached at every occurrence of
  // a shared owner and wherever a scorer shared one recorded
  // list across owners.
  const recordedIndexesByArray = new Map<number[], Set<number>>();
  // A shared subtree is expanded once per effective assertion it is
  // scored under: the same unannotated child beneath groups
  // carrying different assertions is a different occurrence under
  // each, so identity alone cannot memoize the expansion.
  // Expansions are indexed by the originating groups on their
  // chain: an earlier expansion can dominate a later one only
  // when its origins hold every origin the later chain holds
  // (or both chains hold none), so a later occurrence under a
  // fresh originating group, as when many distinct groups reuse
  // one child, looks in that group's bucket alone instead of
  // rescanning every retained expansion. An expansion is filed
  // under each of its origins and, for chains of at most eight
  // origins, under each pair of its origins: a chain holding
  // two origins reads the smallest pair bucket, so a grid of
  // origin pairs sharing one origin each does not rescan the
  // whole single-origin bucket per occurrence. Missing a
  // dominating expansion in the index only expands again,
  // which is always safe, so the pair cap cannot change
  // results, only repeat a walk. A chain holding more than
  // eight origins reads the smallest single-origin bucket
  // instead, since its expansions are filed there, so deep
  // chains keep their memoization.
  interface Expansion {
    origins: Set<OriginToken>;
    // Candidate ancestors, carried only while the expansion is
    // pending its first repeat (see ExpansionIndex.pending).
    ancestors?: number[];
  }
  // Expansions under one origin bucket, filed in a trie over
  // their sorted candidate ancestors: a dominating expansion's
  // ancestors are a subset of the later chain's, so the lookup
  // walks only trie paths that stay inside the later ancestors
  // instead of scanning expansions filed under unrelated
  // candidate ancestors, however deep the ancestors nest.
  interface ExpansionBucket {
    children: Map<number, ExpansionBucket>;
    expansions: Expansion[];
    // Expansions filed under this bucket, counted at its root
    // so the lookup can read the smallest bucket first.
    size: number;
  }
  const newExpansionBucket = (): ExpansionBucket => ({
    children: new Map(),
    expansions: [],
    size: 0,
  });
  interface ExpansionIndex {
    // Buckets are built only when an expansion is actually
    // filed, on the first repeat: allocating three maps and
    // a bucket for every entry a wide tree expands exactly
    // once was pure garbage-collection work.
    emptyOrigins?: ExpansionBucket;
    byOrigin?: Map<OriginToken, ExpansionBucket>;
    byOriginPair?: Map<OriginToken, Map<OriginToken, ExpansionBucket>>;
    // The first expansion of an entry under this assertion,
    // held unfiled until the entry repeats: filing it into
    // every origin and pair bucket is wasted work for the
    // many entries a wide tree expands exactly once, and a
    // repeat flushes it before its domination lookup, so the
    // filed index a repeat reads is unchanged.
    pending?: Expansion;
  }
  const expandedUnder = new Map<GradingResult, Map<string, ExpansionIndex>>();
  // Originating groups with candidate columns to allocate,
  // by each entry occurrence whose subtree holds one
  // genuinely. A dominated expansion normally records
  // nothing new, but each genuine occurrence of such a
  // group allocates one candidate in its child column, so
  // a later occurrence of a shared branch holding the group
  // must expand again while that group still has
  // unallocated candidates, or the allocation never happens
  // and a candidate the genuine occurrence settles
  // survives. Once every candidate is allocated, domination
  // prunes again, so forced expansions are bounded by the
  // candidate count. Whether the group sits genuinely or
  // at a recorded copy index depends on the occurrence
  // path, so reachability runs over entry states keyed by
  // the recorded-copy pattern below the occurrence: the
  // pattern is a trie of recorded nested copy paths,
  // interned by structure, so a shared branch repeated at
  // many paths with the same pattern below it is one state,
  // while the same branch holding the group genuinely at
  // one path and skipped at another is two. A branch whose
  // only group sits at a skipped index is never marked, so
  // repeating it cannot force re-expansion without bound.
  interface NestedCopyTrie {
    skipped: Set<number>;
    children: Map<number, NestedCopyTrie>;
    signature: number;
  }
  const nestedCopyTrieRoot: NestedCopyTrie = {
    skipped: new Set(),
    children: new Map(),
    signature: -1,
  };
  {
    const trieNodes: NestedCopyTrie[] = [nestedCopyTrieRoot];
    for (const [path, indexes] of nestedCopies) {
      let trie = nestedCopyTrieRoot;
      if (path !== '') {
        for (const segment of path.split('.')) {
          const index = Number(segment);
          let next = trie.children.get(index);
          if (!next) {
            next = { skipped: new Set(), children: new Map(), signature: -1 };
            trie.children.set(index, next);
            trieNodes.push(next);
          }
          trie = next;
        }
      }
      for (const index of indexes) {
        trie.skipped.add(index);
      }
    }
    const signatureIds = new Map<string, number>();
    for (let position = trieNodes.length - 1; position >= 0; position--) {
      const trie = trieNodes[position];
      const childSignatures = [...trie.children.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, child]) => `${index}:${child.signature}`)
        .join(',');
      const key = `${[...trie.skipped].sort((a, b) => a - b).join(',')}|${childSignatures}`;
      let signature = signatureIds.get(key);
      if (signature === undefined) {
        signature = signatureIds.size;
        signatureIds.set(key, signature);
      }
      trie.signature = signature;
    }
  }
  const allocatingOriginsByState = new Map<string, Set<GradingResult>>();
  const entryIds = new Map<GradingResult, number>();
  const entryId = (node: GradingResult): number => {
    let id = entryIds.get(node);
    if (id === undefined) {
      id = entryIds.size;
      entryIds.set(node, id);
    }
    return id;
  };
  const stateKey = (node: GradingResult, trie: NestedCopyTrie | undefined): string =>
    `${entryId(node)}|${trie?.signature ?? -1}`;
  if (candidateColumnsByParentChild.size > 0) {
    const parentsByState = new Map<string, string[]>();
    const visitedStates = new Set<string>();
    const scanStack: { node: GradingResult; trie: NestedCopyTrie | undefined }[] = [];
    for (let index = scoringComponents.length - 1; index >= 0; index--) {
      if (!rootCopies?.has(index)) {
        scanStack.push({
          node: scoringComponents[index],
          trie: nestedCopyTrieRoot.children.get(index),
        });
      }
    }
    while (scanStack.length > 0) {
      const { node, trie } = scanStack.pop()!;
      if (!node || typeof node !== 'object') {
        continue;
      }
      const key = stateKey(node, trie);
      if (visitedStates.has(key)) {
        continue;
      }
      visitedStates.add(key);
      const lineageIdentity = resolveLineage(node);
      const resolvedIdentity = resolveIdentity(node);
      for (const identity of resolvedIdentity === lineageIdentity
        ? [lineageIdentity]
        : [lineageIdentity, resolvedIdentity]) {
        // Candidate columns are keyed by stable group
        // identity, so a live group or its copy names its
        // column through the identity recorded for it.
        const group = existingEntryIdentity(identity) ?? identity;
        if (candidateColumnsByParentChild.has(group)) {
          let origins = allocatingOriginsByState.get(key);
          if (!origins) {
            origins = new Set();
            allocatingOriginsByState.set(key, origins);
          }
          origins.add(group);
        }
      }
      if (Array.isArray(node.componentResults)) {
        for (let index = node.componentResults.length - 1; index >= 0; index--) {
          if (trie?.skipped.has(index)) {
            continue;
          }
          const child = node.componentResults[index];
          if (!child || typeof child !== 'object') {
            continue;
          }
          const childTrie = trie?.children.get(index);
          const childKey = stateKey(child, childTrie);
          let parents = parentsByState.get(childKey);
          if (!parents) {
            parents = [];
            parentsByState.set(childKey, parents);
          }
          parents.push(key);
          scanStack.push({ node: child, trie: childTrie });
        }
      }
    }
    const reachStack = [...allocatingOriginsByState.keys()];
    while (reachStack.length > 0) {
      const state = reachStack.pop()!;
      const origins = allocatingOriginsByState.get(state)!;
      for (const parent of parentsByState.get(state) ?? []) {
        let parentOrigins = allocatingOriginsByState.get(parent);
        if (!parentOrigins) {
          parentOrigins = new Set();
          allocatingOriginsByState.set(parent, parentOrigins);
        }
        let grew = false;
        for (const origin of origins) {
          if (!parentOrigins.has(origin)) {
            parentOrigins.add(origin);
            grew = true;
          }
        }
        if (grew) {
          reachStack.push(parent);
        }
      }
    }
  }
  const allocatingOriginsOf = (
    node: GradingResult,
    trie: NestedCopyTrie | undefined,
  ): Set<GradingResult> | undefined =>
    entryIds.has(node) ? allocatingOriginsByState.get(stateKey(node, trie)) : undefined;
  const hasUnallocatedOrigin = (node: GradingResult, trie: NestedCopyTrie | undefined): boolean => {
    const origins = allocatingOriginsOf(node, trie);
    if (!origins) {
      return false;
    }
    for (const origin of origins) {
      if ((remainingAllocationsByParent.get(origin) ?? 0) > 0) {
        return true;
      }
    }
    return false;
  };
  const stack: {
    node: GradingResult;
    path: string;
    ancestors: number[];
    inheritedContext?: InheritedAssertionContext;
    // The entry holds a recorded genuine role in the list that
    // holds it: the recorded copy entries for that list do not
    // name it. A surviving orphan copy recorded genuine inside
    // an inner aggregate is a genuine occurrence there even
    // though this process emitted it, so it supports a nested
    // copy of the same evaluation in a later aggregation,
    // matching the reading after a JSON reload.
    recordedGenuine: boolean;
    chain?: ChainFrame;
    // The originating slot this entry sits in, when its
    // parent is an originating group: descending into that
    // group narrows the group tie to the child slot the walk
    // actually entered, rank included.
    originTie?: OriginToken;
    // Recorded-copy pattern below this occurrence, for the
    // allocating-origin state lookup above.
    nestedTrie?: NestedCopyTrie;
  }[] = [];
  // Occurrences of each originating group reached so far in
  // traversal order, so the slot tie for a child names the
  // parent occurrence rank the walk entered. One surviving
  // group occurrence settles at most one copy in a child
  // column, never every
  // rank the same group object emitted from.
  const originParentOccurrences = new Map<GradingResult, number>();
  const effectiveOriginsCache = new WeakMap<Set<OriginToken>, Set<OriginToken>>();
  for (let index = scoringComponents.length - 1; index >= 0; index--) {
    if (!rootCopies?.has(index)) {
      stack.push({
        node: scoringComponents[index],
        path: `${index}`,
        ancestors: [],
        inheritedContext: undefined,
        recordedGenuine: rootCopies !== undefined,
        nestedTrie: nestedCopyTrieRoot.children.get(index),
      });
    }
  }
  while (stack.length > 0) {
    const {
      node,
      path,
      ancestors,
      inheritedContext,
      recordedGenuine,
      chain: parentChain,
      originTie,
      nestedTrie,
    } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const resolvedNode = resolveIdentity(node);
    const lineageNode = resolveLineage(node);
    const parentOrigins = parentChain?.origins;
    // An orphaned copy standing as a genuine occurrence carries
    // the originating group it was emitted beside, wherever a
    // scorer relocated it: support from it, and from genuine
    // entries inside it, settles only that group's candidates,
    // exactly as support from the child still inside the group
    // does. Without the emitted origin on the chain, a root
    // orphan copy beside a wrapper holding another group's copy
    // read as the standalone genuine entry and suppressed the
    // wrapped copy, losing one of the two originating
    // occurrences. Only origins some candidate is matched
    // against join the chain, so an unrelated copy origin does
    // not split expansions or support keys. The copy tie is
    // its full emitted slot, child index and parent rank
    // included: two slots of one group emit distinct copies,
    // and one slot's orphan must not settle the other slot's
    // copy through the shared group. A group occurrence ties
    // by stamped lineage as well as by allowance-resolved
    // identity, so a serialized repeat of the group past its
    // allowance still settles only its own group's
    // candidates, exactly as the in-process repeat does.
    const copyOrigin = flattenedCopyOriginParents.get(resolvedNode);
    const copyOriginParent = copyOrigin?.canonical;
    let chainOrigins = parentOrigins ?? new Set<OriginToken>();
    const addOrigin = (token: OriginToken): void => {
      if (!chainOrigins.has(token)) {
        chainOrigins = new Set(chainOrigins).add(token);
      }
    };
    if (originTie) {
      addOrigin(originTie);
    }
    // A live group, a copy of it, and a serialized repeat
    // resolving to it all name the one stable group
    // identity candidates carry, alive or collected.
    const lineageGroup = existingEntryIdentity(lineageNode) ?? lineageNode;
    const resolvedGroup =
      resolvedNode === lineageNode
        ? lineageGroup
        : (existingEntryIdentity(resolvedNode) ?? resolvedNode);
    if (originParents.has(lineageGroup)) {
      addOrigin(originToken(lineageGroup));
    }
    if (resolvedGroup !== lineageGroup && originParents.has(resolvedGroup)) {
      addOrigin(originToken(resolvedGroup));
    }
    // A fresh raw wrapper scopes the occurrences inside it:
    // an original moved under one is that wrapper's
    // occurrence, not unrestricted standalone support for a
    // copy moved under a separate wrapper. Tying the chain
    // to the wrapper itself narrows support to plain
    // candidates, as an unrelated originating group does.
    // Retained recorded aggregates and originating groups
    // keep their own ties above.
    if (
      Array.isArray(node.componentResults) &&
      !node.assertion &&
      node.metadata?.componentResultsCopyEntries === undefined &&
      !receivedOwners.has(resolvedNode) &&
      !receivedOwners.has(node) &&
      !originParents.has(lineageGroup) &&
      !originParents.has(resolvedGroup) &&
      !flattenedCopyOriginals.has(resolvedNode) &&
      !isSavedCopyEntry(resolvedNode, savedCopyOriginals) &&
      node.componentResults.some(
        (child) =>
          child &&
          typeof child === 'object' &&
          !Array.isArray(child.componentResults) &&
          byCanonical.has(canonicalWithSaved(child, resolveIdentity, savedCopyOriginals)) &&
          !flattenedCopyOriginals.has(resolveIdentity(child)) &&
          !isSavedCopyEntry(resolveIdentity(child), savedCopyOriginals),
      )
    ) {
      addOrigin(originToken(resolvedNode));
    }
    if (copyOrigin && copyOriginParent !== undefined && originParents.has(copyOriginParent)) {
      addOrigin(
        originSlotToken(
          copyOriginParent,
          copyOrigin.parentRank,
          copyOrigin.childIndex,
          canonicalWithSaved(node, resolveIdentity, savedCopyOriginals),
        ),
      );
    }
    // Follow the compact lineage: each record names the
    // slot entry it was emitted beside, and a slot naming
    // an originating group ties this occurrence to that
    // group even when the group copy was recopied through
    // later aggregations or the group was collected.
    for (
      let record = copyOrigin;
      record !== undefined;
      record = record.slotOrigin === record ? undefined : record.slotOrigin
    ) {
      // The slot's stable identity, taken the same way
      // whether the slot entry is alive or collected: the
      // live entry and its surrogate are different objects,
      // and checking the live one against stable group
      // identities missed the tie after collection.
      const slot = record.slotCanonical;
      if (slot !== undefined && originParents.has(slot)) {
        addOrigin(originToken(slot));
      }
    }
    // A slot tie narrows a whole-group tie for the same group:
    // support inside one child slot settles that slot's
    // candidates, not every slot the group emitted. Computed
    // only where a support group reads it, and cached per
    // chain origin set, which siblings share.
    const effectiveOrigins = (): Set<OriginToken> => {
      let effective = effectiveOriginsCache.get(chainOrigins);
      if (!effective) {
        const slotParents = new Set<GradingResult>();
        for (const token of chainOrigins) {
          if (token.childIndex !== undefined) {
            slotParents.add(token.parent);
          }
        }
        effective =
          slotParents.size === 0
            ? chainOrigins
            : new Set(
                [...chainOrigins].filter(
                  (token) => token.childIndex !== undefined || !slotParents.has(token.parent),
                ),
              );
        effectiveOriginsCache.set(chainOrigins, effective);
      }
      return effective;
    };
    // This occurrence's rank among its originating group, for
    // the slot ties its children carry.
    const originParentNode = originParents.has(lineageGroup)
      ? lineageGroup
      : originParents.has(resolvedGroup)
        ? resolvedGroup
        : undefined;
    let originParentRank: number | undefined;
    if (originParentNode !== undefined) {
      originParentRank = originParentOccurrences.get(originParentNode) ?? 0;
      originParentOccurrences.set(originParentNode, originParentRank + 1);
    }
    const chain: ChainFrame = { node: resolvedNode, parent: parentChain, origins: chainOrigins };
    const childContext = childAssertionContext(node, inheritedContext);
    if (
      recordedGenuine ||
      (!flattenedCopyOriginals.has(resolvedNode) &&
        !isSavedCopyEntry(resolvedNode, savedCopyOriginals))
    ) {
      const canonical = canonicalWithSaved(node, resolveIdentity, savedCopyOriginals);
      const assertionKey = occurrenceAssertionKey(node, inheritedContext);
      const group = byCanonical.get(canonical)?.get(assertionKey);
      if (group) {
        // Origin-matched candidates this occurrence supports:
        // those whose originating group holds the occurrence,
        // or whose group an orphaned copy occurrence was
        // emitted beside. An occurrence under no originating
        // group at all is the standalone genuine entry and
        // supports every candidate of the identity. An
        // occurrence tied to originating groups, none of them
        // this identity's, is one originating occurrence of
        // some other emission and supports only the candidates
        // settled by any occurrence, never every origin-matched
        // candidate as a standalone entry would. The
        // originating groups holding the occurrence join the
        // coalescing key, so an occurrence under one group
        // does not coalesce away a later occurrence under
        // another, and the target list for a given set of
        // groups is built once per group. The '-' key takes
        // the non-standalone target branch below, where no
        // originating group matches, so its targets are the
        // plain candidates alone.
        let originsKey = '';
        const relevantOrigins: OriginToken[] = [];
        if (group.byOrigin !== undefined && group.byOrigin.size > 0) {
          const relevant: number[] = [];
          for (const origin of effectiveOrigins()) {
            if (group.originParents?.has(origin.parent)) {
              relevantOrigins.push(origin);
              relevant.push(originId(origin));
            }
          }
          relevant.sort((a, b) => a - b);
          originsKey =
            relevant.length > 0 ? relevant.join(',') : effectiveOrigins().size > 0 ? '-' : '';
        }
        const supportKey = `${ancestors.join(',')}|${originsKey}`;
        let byAssertion = recordedSupport.get(canonical);
        if (!byAssertion) {
          byAssertion = new Map();
          recordedSupport.set(canonical, byAssertion);
        }
        let recorded = byAssertion.get(assertionKey);
        if (!recorded) {
          recorded = new Set();
          byAssertion.set(assertionKey, recorded);
        }
        if (!recorded.has(supportKey)) {
          recorded.add(supportKey);
          let targets = group.targetsByOrigins?.get(originsKey);
          if (!targets) {
            // Append iteratively, never by argument spread: a
            // group holding 150,000 references to one child
            // makes that many origin candidates, and spreading
            // them into a call exceeds the engine argument
            // limit, turning a passing result into a scoring
            // failure. Provenance bookkeeping must not change
            // the grading outcome.
            targets = [...group.plain];
            if (originsKey === '') {
              for (const byOrigin of group.byOrigin?.values() ?? []) {
                for (const candidateIndex of byOrigin) {
                  targets.push(candidateIndex);
                }
              }
            } else {
              for (const origin of relevantOrigins) {
                const byOrigin =
                  origin.childIndex === undefined
                    ? group.byOriginParent?.get(origin.parent)
                    : group.byOrigin?.get(origin);
                if (byOrigin) {
                  for (const candidateIndex of byOrigin) {
                    targets.push(candidateIndex);
                  }
                }
              }
            }
            (group.targetsByOrigins ??= new Map()).set(originsKey, targets);
          }
          recordCandidateOccurrence(
            targets,
            candidates,
            occurrences,
            seenOccurrences,
            path,
            ancestors,
          );
        }
      }
    }
    // A leaf has nothing to expand, so it needs no expansion
    // bookkeeping at all: recording one entry per originating
    // group for a shared leaf, then comparing each new
    // occurrence against every retained entry, was quadratic
    // in the group count for a scorer wrapping each emitted
    // copy of a shared child in a fresh component group.
    if (!Array.isArray(node.componentResults) || node.componentResults.length === 0) {
      continue;
    }
    const expansionKey = occurrenceStateKey(node, inheritedContext);
    let expansionsByAssertion = expandedUnder.get(resolvedNode);
    if (!expansionsByAssertion) {
      expansionsByAssertion = new Map();
      expandedUnder.set(resolvedNode, expansionsByAssertion);
    }
    let expansionIndex = expansionsByAssertion.get(expansionKey);
    const firstExpansion = expansionIndex === undefined;
    if (!expansionIndex) {
      expansionIndex = {};
      expansionsByAssertion.set(expansionKey, expansionIndex);
    }
    const origins = originParents.size > 0 ? chain.origins : undefined;
    const fileExpansionInto = (
      expansion: Expansion,
      sortedAncestors: number[],
      sortedOrigins: OriginToken[] | undefined,
    ): void => {
      const fileInto = (target: ExpansionBucket): void => {
        target.size++;
        let trieNode = target;
        for (const ancestor of sortedAncestors) {
          let child = trieNode.children.get(ancestor);
          if (!child) {
            child = newExpansionBucket();
            trieNode.children.set(ancestor, child);
          }
          trieNode = child;
        }
        trieNode.expansions.push(expansion);
      };
      if (expansion.origins.size === 0) {
        fileInto((expansionIndex.emptyOrigins ??= newExpansionBucket()));
        return;
      }
      const byOrigin = (expansionIndex.byOrigin ??= new Map());
      for (const origin of expansion.origins) {
        let originBucket = byOrigin.get(origin);
        if (!originBucket) {
          originBucket = newExpansionBucket();
          byOrigin.set(origin, originBucket);
        }
        fileInto(originBucket);
      }
      if (sortedOrigins && sortedOrigins.length <= 8) {
        const byOriginPair = (expansionIndex.byOriginPair ??= new Map());
        for (let first = 0; first < sortedOrigins.length; first++) {
          for (let second = first + 1; second < sortedOrigins.length; second++) {
            let bySecond = byOriginPair.get(sortedOrigins[first]);
            if (!bySecond) {
              bySecond = new Map();
              byOriginPair.set(sortedOrigins[first], bySecond);
            }
            let pairBucket = bySecond.get(sortedOrigins[second]);
            if (!pairBucket) {
              pairBucket = newExpansionBucket();
              bySecond.set(sortedOrigins[second], pairBucket);
            }
            fileInto(pairBucket);
          }
        }
      }
    };
    if (!firstExpansion && expansionIndex.pending) {
      const pending = expansionIndex.pending;
      expansionIndex.pending = undefined;
      fileExpansionInto(
        pending,
        pending.ancestors ?? [],
        pending.origins.size > 1
          ? [...pending.origins].sort((a, b) => originId(a) - originId(b))
          : undefined,
      );
    }
    // Only expansions filed under the smallest bucket among
    // this chain's origins can dominate it, since a dominating
    // expansion holds every one of those origins; with no
    // origins, only the empty-origin expansions can. Earlier
    // expansions this one dominates stay filed: the bucket
    // lookup never rescans them for an unrelated origin, and
    // pruning them was the second linear scan per occurrence.
    const sortedOrigins =
      origins && origins.size > 1
        ? [...origins].sort((a, b) => originId(a) - originId(b))
        : undefined;
    let bucket: ExpansionBucket | undefined;
    if (!origins || origins.size === 0) {
      bucket = expansionIndex.emptyOrigins;
    } else if (sortedOrigins && sortedOrigins.length <= 8) {
      for (let first = 0; first < sortedOrigins.length; first++) {
        for (let second = first + 1; second < sortedOrigins.length; second++) {
          const candidate = expansionIndex.byOriginPair
            ?.get(sortedOrigins[first])
            ?.get(sortedOrigins[second]);
          if (!candidate) {
            bucket = undefined;
            first = sortedOrigins.length;
            break;
          }
          if (!bucket || candidate.size < bucket.size) {
            bucket = candidate;
          }
        }
      }
    } else {
      for (const origin of origins) {
        const candidate = expansionIndex.byOrigin?.get(origin);
        if (!candidate) {
          bucket = undefined;
          break;
        }
        if (!bucket || candidate.size < bucket.size) {
          bucket = candidate;
        }
      }
    }
    const sortedAncestors =
      ancestors.length <= 1 ? ancestors : [...ancestors].sort((a, b) => a - b);
    // A filed expansion dominates this chain when its candidate
    // ancestors are a subset of this chain's and its origins
    // dominate this chain's origins. The trie walk visits only
    // filed ancestor sets inside this chain's ancestors: each
    // step either takes the next filed ancestor from this
    // chain or stops at a filed set, so expansions under
    // unrelated candidate ancestors are never read.
    let dominated = false;
    if (bucket) {
      const trieStack: { node: ExpansionBucket; index: number }[] = [{ node: bucket, index: 0 }];
      while (trieStack.length > 0 && !dominated) {
        const { node: trieNode, index } = trieStack.pop()!;
        dominated = trieNode.expansions.some((prior) =>
          originsDominate(originParents.size > 0 ? prior.origins : undefined, origins),
        );
        for (let next = index; next < sortedAncestors.length; next++) {
          const child = trieNode.children.get(sortedAncestors[next]);
          if (child) {
            trieStack.push({ node: child, index: next + 1 });
          }
        }
      }
    }
    // A dominated expansion forced only to reach an
    // allocating group walks just the paths to that group
    // and its candidate columns below, not the whole
    // subtree again: wide siblings beside the group were
    // already recorded by the dominating expansion, and
    // re-walking them per forced occurrence is quadratic
    // in the sibling and occurrence counts.
    const forcedExpansion = dominated && hasUnallocatedOrigin(node, nestedTrie);
    if (dominated && !forcedExpansion) {
      continue;
    }
    const expansion: Expansion = { origins: chain.origins };
    if (firstExpansion) {
      expansion.ancestors = sortedAncestors;
      expansionIndex.pending = expansion;
    } else {
      fileExpansionInto(expansion, sortedAncestors, sortedOrigins);
    }
    if (Array.isArray(node.componentResults)) {
      const skippedIndexes = nestedCopies.get(path);
      const recordedEntries = node.metadata?.componentResultsCopyEntries;
      let recordedIndexes: Set<number> | undefined;
      if (Array.isArray(recordedEntries)) {
        recordedIndexes = recordedIndexesByArray.get(recordedEntries);
        if (!recordedIndexes) {
          recordedIndexes = new Set(recordedEntries);
          recordedIndexesByArray.set(recordedEntries, recordedIndexes);
        }
      }
      // The slot key each child sits in, when this node is an
      // originating group: the child identity and its rank
      // among matching children, the same key candidate
      // recording uses, never the absolute index.
      let childSlots: { canonical: GradingResult; matchingRank: number }[] | undefined;
      if (originParentNode !== undefined && originParentRank !== undefined) {
        childSlots = [];
        const matchingRanks = new Map<GradingResult, number>();
        for (const child of node.componentResults) {
          if (!child || typeof child !== 'object') {
            childSlots.push({ canonical: child, matchingRank: 0 });
            continue;
          }
          const canonical = canonicalWithSaved(child, resolveIdentity, savedCopyOriginals);
          const matchingRank = matchingRanks.get(canonical) ?? 0;
          matchingRanks.set(canonical, matchingRank + 1);
          childSlots.push({ canonical, matchingRank });
        }
      }
      for (let index = node.componentResults.length - 1; index >= 0; index--) {
        if (!skippedIndexes?.has(index)) {
          const child = node.componentResults[index];
          const childTrie = nestedTrie?.children.get(index);
          const childSlot = childSlots?.[index];
          if (
            forcedExpansion &&
            child &&
            typeof child === 'object' &&
            !allocatingOriginsOf(child, childTrie) &&
            !(
              originParentNode !== undefined &&
              childSlot !== undefined &&
              candidateColumnsByParentChild
                .get(originParentNode)
                ?.get(childSlot.canonical)
                ?.has(childSlot.matchingRank)
            )
          ) {
            continue;
          }
          const childPath = `${path}.${index}`;
          const childCandidate = candidateIndexByPath.get(childPath);
          stack.push({
            node: child,
            path: childPath,
            ancestors:
              childCandidate === undefined || ancestors.includes(childCandidate)
                ? ancestors
                : [...ancestors, childCandidate],
            inheritedContext: childContext,
            recordedGenuine: recordedIndexes !== undefined && !recordedIndexes.has(index),
            chain,
            nestedTrie: childTrie,
            ...(originParentNode !== undefined &&
            originParentRank !== undefined &&
            childSlot !== undefined
              ? {
                  originTie: originDescentToken(
                    originParentNode,
                    originParentRank,
                    childSlot.matchingRank,
                    childSlot.canonical,
                    occurrenceAssertionKey(child, childContext),
                    ancestors.length > 0,
                  ),
                }
              : {}),
          });
        }
      }
    }
  }
  return occurrences;
}

// Candidates caught in a dependency cycle among the undecided: each
// depends on a candidate holding one of its supporting occurrences,
// so no member's support settles first. Found as strongly connected
// components of more than one candidate in that dependency graph.
function reverseCandidateDependencies(
  undecided: number[],
  undecidedSet: Set<number>,
  dependencies: Map<number, number[]>,
): Map<number, number[]> {
  const reverse = new Map<number, number[]>();
  for (const index of undecided) {
    for (const dependency of dependencies.get(index) ?? []) {
      if (!undecidedSet.has(dependency)) {
        continue;
      }
      let list = reverse.get(dependency);
      if (!list) {
        list = [];
        reverse.set(dependency, list);
      }
      list.push(index);
    }
  }
  return reverse;
}

function candidateDependencyFinishOrder(
  undecided: number[],
  undecidedSet: Set<number>,
  dependencies: Map<number, number[]>,
): number[] {
  const visited = new Set<number>();
  const finishOrder: number[] = [];
  for (const start of undecided) {
    if (visited.has(start)) {
      continue;
    }
    const stack: { index: number; expanded: boolean }[] = [{ index: start, expanded: false }];
    while (stack.length > 0) {
      const { index, expanded } = stack.pop()!;
      if (expanded) {
        finishOrder.push(index);
        continue;
      }
      if (visited.has(index)) {
        continue;
      }
      visited.add(index);
      stack.push({ index, expanded: true });
      for (const dependency of dependencies.get(index) ?? []) {
        if (undecidedSet.has(dependency) && !visited.has(dependency)) {
          stack.push({ index: dependency, expanded: false });
        }
      }
    }
  }
  return finishOrder;
}

function sinkCyclicCandidateIndexes(
  undecided: number[],
  dependencies: Map<number, number[]>,
): number[] {
  const undecidedSet = new Set(undecided);
  const reverse = reverseCandidateDependencies(undecided, undecidedSet, dependencies);
  const finishOrder = candidateDependencyFinishOrder(undecided, undecidedSet, dependencies);
  const assigned = new Set<number>();
  const components: number[][] = [];
  for (let i = finishOrder.length - 1; i >= 0; i--) {
    const start = finishOrder[i];
    if (assigned.has(start)) {
      continue;
    }
    const component: number[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const index = stack.pop()!;
      component.push(index);
      for (const dependent of reverse.get(index) ?? []) {
        if (!assigned.has(dependent)) {
          assigned.add(dependent);
          stack.push(dependent);
        }
      }
    }
    components.push(component);
  }
  // Sink components first: a cycle that depends on another undecided
  // component must not settle genuine before that component does,
  // since the downstream decision can make it a copy instead.
  const sink: number[] = [];
  for (const component of components) {
    if (component.length <= 1) {
      continue;
    }
    // A component holding every undecided candidate depends on
    // nothing outside itself by construction; building its
    // member set only to prove that is linear waste on the
    // large cyclic component this appends.
    const members = component.length === undecided.length ? undefined : new Set(component);
    const dependsOutside =
      members !== undefined &&
      component.some((index) =>
        (dependencies.get(index) ?? []).some(
          (dependency) => undecidedSet.has(dependency) && !members.has(dependency),
        ),
      );
    if (!dependsOutside) {
      for (const index of component) {
        sink.push(index);
      }
    }
  }
  return sink;
}

// Candidate decisions through a dependency queue, never by
// rescanning every candidate per settled decision: a chain
// where each copy's original survives only beneath the next
// copy settles one candidate per forward scan, which is
// quadratic synchronous work in grading for provenance
// bookkeeping alone. Each candidate counts its supporting
// occurrences not yet blocked by a skipped ancestor and, per
// occurrence, the ancestors not yet settled genuine; a
// decision notifies only the candidates depending on it.
function candidateDecisionQueue(occurrences: number[][][]): {
  skipped: (boolean | undefined)[];
  decide: (index: number, value: boolean) => void;
  propagate: () => void;
} {
  const skipped: (boolean | undefined)[] = occurrences.map(() => undefined);
  const liveOccurrences = occurrences.map((supporting) => supporting.length);
  const undecidedAncestors = occurrences.map((supporting) =>
    supporting.map((ancestors) => ancestors.length),
  );
  const blockedOccurrences = occurrences.map((supporting) => supporting.map(() => false));
  // Allocated only for a candidate some occurrence actually
  // depends on: a wide cyclic component's occurrences carry
  // no ancestors, and an empty array per candidate there is
  // garbage-collection work with no verdict in it.
  const dependents: ({ candidate: number; occurrence: number }[] | undefined)[] = occurrences.map(
    () => undefined,
  );
  occurrences.forEach((supporting, index) => {
    supporting.forEach((ancestors, occurrence) => {
      for (const ancestor of ancestors) {
        (dependents[ancestor] ??= []).push({ candidate: index, occurrence });
      }
    });
  });
  const notified = occurrences.map(() => false);
  const decisionQueue: number[] = [];
  const decide = (index: number, value: boolean): void => {
    if (skipped[index] === undefined) {
      skipped[index] = value;
      decisionQueue.push(index);
    }
  };
  occurrences.forEach((_supporting, index) => {
    if (liveOccurrences[index] === 0) {
      decide(index, false);
    } else if (undecidedAncestors[index].some((count) => count === 0)) {
      decide(index, true);
    }
  });
  function propagate(): void {
    while (decisionQueue.length > 0) {
      const index = decisionQueue.pop()!;
      if (notified[index]) {
        continue;
      }
      notified[index] = true;
      for (const { candidate, occurrence } of dependents[index] ?? []) {
        if (skipped[candidate] !== undefined) {
          continue;
        }
        if (skipped[index] === true) {
          if (!blockedOccurrences[candidate][occurrence]) {
            blockedOccurrences[candidate][occurrence] = true;
            liveOccurrences[candidate]--;
            if (liveOccurrences[candidate] === 0) {
              decide(candidate, false);
            }
          }
        } else if (!blockedOccurrences[candidate][occurrence]) {
          undecidedAncestors[candidate][occurrence]--;
          if (undecidedAncestors[candidate][occurrence] === 0) {
            decide(candidate, true);
          }
        }
      }
    }
  }
  return { skipped, decide, propagate };
}

function resolveNestedCopyCandidates(
  scoringComponents: GradingResult[],
  rootCopyEntryIndexes: number[] | undefined,
  candidates: NestedCopyCandidate[],
  resolveIdentity: ResolveIdentity,
  nestedCopyEntries: Record<string, number[]>,
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
  resolveLineage: ResolveIdentity = identityResolve,
  externalOriginSlots: ExternalOriginSlot[] = [],
  receivedOwners: Set<GradingResult> = new Set(),
): void {
  if (candidates.length === 0) {
    return;
  }
  const rootCopies = rootCopyEntryIndexes ? new Set(rootCopyEntryIndexes) : undefined;
  const nestedCopies = new Map(
    Object.entries(nestedCopyEntries).map(([path, indexes]) => [path, new Set(indexes)]),
  );
  const occurrences = candidateOccurrenceAncestors(
    scoringComponents,
    rootCopies,
    nestedCopies,
    candidates,
    resolveIdentity,
    savedCopyOriginals,
    resolveLineage,
    externalOriginSlots,
    receivedOwners,
  );
  const skipped = settleCandidateDecisions(occurrences);
  candidates.forEach((candidate, index) => {
    candidate.resolved = skipped[index] === true;
  });
}

// Settle every candidate through the dependency queue: a
// candidate is skipped as a copy when a supporting occurrence
// sits under no skipped candidate, and genuine when every
// supporting occurrence sits under a skipped candidate or
// there is none. Decisions propagate until they stall.
// Candidates left undecided then depend on each other in a
// cycle: each is redundant only because of an occurrence
// beneath another, so skipping them would lose the
// evaluations and they all count as genuine, as in
// resolveCopyDecisions. Settling the cycle lets candidates
// depending on it decide in turn, and every round settles at
// least one candidate, so resolution terminates where
// rescanning for a stable resolved set oscillated between the
// empty set and the mutually dependent pair.
function settleCandidateDecisions(occurrences: number[][][]): (boolean | undefined)[] {
  const { skipped, decide, propagate } = candidateDecisionQueue(occurrences);
  propagate();
  for (;;) {
    const undecided = occurrences.flatMap((_supporting, index) =>
      skipped[index] === undefined ? [index] : [],
    );
    if (undecided.length === 0) {
      break;
    }
    const dependencies = new Map<number, number[]>();
    for (const index of undecided) {
      const dependsOn = new Set<number>();
      for (const ancestors of occurrences[index]) {
        if (ancestors.some((ancestor) => skipped[ancestor] === true)) {
          continue;
        }
        for (const ancestor of ancestors) {
          if (skipped[ancestor] === undefined) {
            dependsOn.add(ancestor);
          }
        }
      }
      dependencies.set(index, [...dependsOn]);
    }
    const cyclic = sinkCyclicCandidateIndexes(undecided, dependencies);
    // An undecided candidate always depends on another undecided
    // candidate, so a cycle exists; settling every undecided
    // candidate as genuine is the terminating fallback regardless.
    for (const index of cyclic.length > 0 ? cyclic : undecided) {
      decide(index, false);
    }
    propagate();
  }
  return skipped;
}

// Copy entries a received list settled as genuine, by exact entry
// and resolved identity. Moving such an entry under a new wrapper
// keeps that received role: the owner-local lookup below only sees
// the list it was received in, so a reparented surviving orphan
// would otherwise resolve as a copy of the occurrence still
// sitting in its original list. A fresh emitted copy of the orphan
// is a different entry, with its own recorded role, and still
// resolves as a copy. Conflicting roles settle against forcing:
// an entry any received list recorded as a skipped copy is left
// to the ordinary copy resolution wherever it now sits, so a
// genuine role in one list never revives a skipped occurrence in
// another. The owner-local reading in the list that settled the
// genuine slot still stands through preservedRecordedGenuineIndexes.
// Both recording walks in one aggregation share the same received
// lists, so the set is built once per aggregation and cached on
// that map instead of rebuilt per walk.
const receivedGenuineCache = new WeakMap<
  Map<GradingResult, GradingResult[] | undefined>,
  {
    recordedIndexes: Map<GradingResult, number[]>;
    resolveIdentity: ResolveIdentity;
    genuine: Set<GradingResult>;
    conflictingSkipped: { owner: GradingResult; index: number; entry: GradingResult }[];
  }
>();

function receivedRoles(
  receivedLists: Map<GradingResult, GradingResult[] | undefined>,
  nestedMapRecordedIndexes: Map<GradingResult, number[]>,
  resolveIdentity: ResolveIdentity,
): {
  genuine: Set<GradingResult>;
  conflictingSkipped: { owner: GradingResult; index: number; entry: GradingResult }[];
} {
  const cached = receivedGenuineCache.get(receivedLists);
  if (
    cached &&
    cached.recordedIndexes === nestedMapRecordedIndexes &&
    cached.resolveIdentity === resolveIdentity
  ) {
    return cached;
  }
  const genuine = new Set<GradingResult>();
  const skipped = new Set<GradingResult>();
  const skippedSlots: { owner: GradingResult; index: number; entry: GradingResult }[] = [];
  for (const [owner, received] of receivedLists) {
    if (!received) {
      continue;
    }
    const recordedIndexes =
      nestedMapRecordedIndexes.get(owner) ??
      savedCopyIndexes(owner.metadata?.componentResultsCopyEntries);
    if (!recordedIndexes) {
      continue;
    }
    const recorded = new Set(recordedIndexes);
    received.forEach((entry, index) => {
      if (entry && typeof entry === 'object') {
        if (recorded.has(index)) {
          skipped.add(entry);
          skipped.add(resolveIdentity(entry));
          skippedSlots.push({ owner, index, entry });
        } else {
          genuine.add(entry);
          genuine.add(resolveIdentity(entry));
        }
      }
    });
  }
  const conflictingSkipped = skippedSlots.filter(
    ({ entry }) => genuine.has(entry) || genuine.has(resolveIdentity(entry)),
  );
  for (const entry of skipped) {
    genuine.delete(entry);
  }
  const roles = {
    recordedIndexes: nestedMapRecordedIndexes,
    resolveIdentity,
    genuine,
    conflictingSkipped,
  };
  receivedGenuineCache.set(receivedLists, roles);
  return roles;
}

function receivedGenuineCopyEntries(
  receivedLists: Map<GradingResult, GradingResult[] | undefined> | undefined,
  nestedMapRecordedIndexes: Map<GradingResult, number[]>,
  resolveIdentity: ResolveIdentity,
): Set<GradingResult> {
  if (!receivedLists) {
    return new Set();
  }
  return receivedRoles(receivedLists, nestedMapRecordedIndexes, resolveIdentity).genuine;
}

// Received entries of one list, by exact entry and resolved
// identity, cached on the received array so the nested walk does
// not rebuild the set at every node visit.
const receivedEntriesCache = new WeakMap<
  GradingResult[],
  { resolveIdentity: ResolveIdentity; entries: Set<GradingResult> }
>();

function receivedEntrySet(
  received: GradingResult[] | undefined,
  resolveIdentity: ResolveIdentity,
): Set<GradingResult> {
  if (!received) {
    return new Set();
  }
  const cached = receivedEntriesCache.get(received);
  if (cached && cached.resolveIdentity === resolveIdentity) {
    return cached.entries;
  }
  const entries = new Set<GradingResult>();
  for (const entry of received) {
    if (entry && typeof entry === 'object') {
      entries.add(entry);
      entries.add(resolveIdentity(entry));
    }
  }
  receivedEntriesCache.set(received, { resolveIdentity, entries });
  return entries;
}

// Indexes in a list holding a received genuine copy entry that did
// not arrive in this owner received list, so its role came from
// another list and stands wherever the entry was moved. An entry
// received in this very list keeps the owner-local reading, which
// settles genuine and skipped slots of the same entry per list.
// The owner lookup resolves through resolveIdentity because a
// legacy conversion clone of the owner stands for the received
// owner entry that holds the received list.
function reparentedGenuineIndexes(
  node: GradingResult,
  components: GradingResult[],
  receivedLists: Map<GradingResult, GradingResult[] | undefined> | undefined,
  receivedGenuine: Set<GradingResult>,
  resolveIdentity: ResolveIdentity,
): Set<number> {
  const indexes = new Set<number>();
  if (receivedGenuine.size === 0) {
    return indexes;
  }
  if (
    !components.some(
      (component) =>
        component &&
        typeof component === 'object' &&
        (receivedGenuine.has(component) || receivedGenuine.has(resolveIdentity(component))),
    )
  ) {
    return indexes;
  }
  const received = receivedLists?.get(resolveIdentity(node));
  const receivedEntries = receivedEntrySet(received, resolveIdentity);
  components.forEach((component, index) => {
    if (
      component &&
      typeof component === 'object' &&
      !receivedEntries.has(component) &&
      !receivedEntries.has(resolveIdentity(component)) &&
      (receivedGenuine.has(component) || receivedGenuine.has(resolveIdentity(component)))
    ) {
      indexes.add(index);
    }
  });
  return indexes;
}

// Current indexes of the received slots an ancestor record settled
// as genuine in this list. A recorded list can hold a genuine
// additional copy beside a skipped copy, or only genuine slots
// under an empty index array. Recomputing such a list from identity
// rewrites the genuine slot to skipped, so the genuine roles stand
// wherever the received entries now sit. Distinct entry objects,
// as after a JSON reload, match their own received slot exactly,
// so removing the genuine clone leaves the skipped clone skipped.
// Identical references carry no occurrence identity: when the full
// received count for an identity is present its slots match in
// received order, when duplicates were removed the recorded
// genuine count stands among the survivors, and entries beyond
// the received count are newly inserted and take fresh roles.
// Removing the genuine identical entry is indistinguishable from
// removing the skipped one, so both removals record the same
// genuine count rather than guessing which occurrence survived.
function preservedRecordedGenuineIndexes(
  node: GradingResult,
  components: GradingResult[],
  recordedIndexes: number[] | undefined,
  receivedLists: Map<GradingResult, GradingResult[] | undefined> | undefined,
  resolveIdentity: ResolveIdentity,
): Set<number> {
  const preserved = new Set<number>();
  if (!recordedIndexes || !receivedLists) {
    return preserved;
  }
  const received = receivedLists.get(resolveIdentity(node));
  if (!received) {
    return preserved;
  }
  const recorded = new Set(recordedIndexes);
  interface ReceivedSlot {
    entry: GradingResult;
    index: number;
    genuine: boolean;
  }
  interface ReturnedEntry {
    component: GradingResult;
    index: number;
  }
  const slotsByIdentity = new Map<GradingResult, ReceivedSlot[]>();
  received.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    // Resolve the received side too: a received entry that is
    // itself a stamped copy resolves to its issued entry, and
    // keying by the raw entry would never match the resolved
    // current components below.
    const resolved = resolveIdentity(entry);
    let slots = slotsByIdentity.get(resolved);
    if (!slots) {
      slots = [];
      slotsByIdentity.set(resolved, slots);
    }
    slots.push({ entry, index, genuine: !recorded.has(index) });
  });
  const returnedByIdentity = new Map<GradingResult, ReturnedEntry[]>();
  components.forEach((component, index) => {
    if (!component || typeof component !== 'object') {
      return;
    }
    const resolved = resolveIdentity(component);
    if (!slotsByIdentity.has(resolved)) {
      return;
    }
    let returned = returnedByIdentity.get(resolved);
    if (!returned) {
      returned = [];
      returnedByIdentity.set(resolved, returned);
    }
    returned.push({ component, index });
  });
  // Exact entry objects first, where the match settles the
  // role: a distinct clone keeps its own slot, and a group
  // of identical references holding one role settles that
  // role by count. A mixed identical group with entries
  // removed settles nothing by itself and falls through to
  // the identity count below.
  const matchExactEntries = (
    slots: ReceivedSlot[],
    returned: ReturnedEntry[],
    match: (entry: ReturnedEntry, slot: ReceivedSlot) => void,
  ): void => {
    const slotsByEntry = new Map<GradingResult, ReceivedSlot[]>();
    for (const slot of slots) {
      let group = slotsByEntry.get(slot.entry);
      if (!group) {
        group = [];
        slotsByEntry.set(slot.entry, group);
      }
      group.push(slot);
    }
    const returnedByEntry = new Map<GradingResult, ReturnedEntry[]>();
    for (const entry of returned) {
      let group = returnedByEntry.get(entry.component);
      if (!group) {
        group = [];
        returnedByEntry.set(entry.component, group);
      }
      group.push(entry);
    }
    for (const [entry, entrySlots] of slotsByEntry) {
      const entryReturned = returnedByEntry.get(entry) ?? [];
      const oneRole = entrySlots.every((slot) => slot.genuine === entrySlots[0].genuine);
      if (entryReturned.length >= entrySlots.length) {
        entrySlots.forEach((slot, rank) => match(entryReturned[rank], slot));
      } else if (oneRole) {
        entryReturned.forEach((returnedEntry, rank) => match(returnedEntry, entrySlots[rank]));
      }
    }
  };
  for (const [identity, slots] of slotsByIdentity) {
    const returned = returnedByIdentity.get(identity) ?? [];
    if (returned.length === 0) {
      continue;
    }
    const matchedReturned = new Set<number>();
    const consumedSlots = new Set<number>();
    const match = (entry: ReturnedEntry, slot: ReceivedSlot): void => {
      matchedReturned.add(entry.index);
      consumedSlots.add(slot.index);
      if (slot.genuine) {
        preserved.add(entry.index);
      }
    };
    matchExactEntries(slots, returned, match);
    const remainingSlots = slots.filter((slot) => !consumedSlots.has(slot.index));
    const remainingReturned = returned.filter((entry) => !matchedReturned.has(entry.index));
    const assigned = Math.min(remainingSlots.length, remainingReturned.length);
    let preservedRemaining = 0;
    for (let rank = 0; rank < assigned; rank++) {
      if (remainingSlots[rank].genuine) {
        preserved.add(remainingReturned[rank].index);
        preservedRemaining++;
      }
    }
    // Duplicates removed with no exact signal: the recorded
    // genuine count stands among the survivors, so the
    // earliest survivors take the genuine roles the slot
    // order assignment above left unclaimed.
    const genuineRemaining = remainingSlots.filter((slot) => slot.genuine).length;
    const targetPreserved = Math.min(remainingReturned.length, genuineRemaining);
    for (let rank = 0; rank < assigned && preservedRemaining < targetPreserved; rank++) {
      if (!preserved.has(remainingReturned[rank].index)) {
        preserved.add(remainingReturned[rank].index);
        preservedRemaining++;
      }
    }
  }
  return preserved;
}

// Whether a list still holds exactly the entries it was received
// with, resolved through provenance stamps, in received order.
function recordedListUnchanged(
  node: GradingResult,
  components: GradingResult[],
  receivedLists: Map<GradingResult, GradingResult[] | undefined> | undefined,
  resolveIdentity: ResolveIdentity,
): boolean {
  const received = receivedLists?.get(resolveIdentity(node));
  return (
    received !== undefined &&
    received.length === components.length &&
    components.every(
      (component, index) =>
        component &&
        typeof component === 'object' &&
        received[index] &&
        typeof received[index] === 'object' &&
        resolveIdentity(component) === resolveIdentity(received[index]),
    )
  );
}

// Which distinct entries hold a recordable list in their subtree,
// following only the children the recording walk descends into, so a
// shared raw subtree is pruned by identity instead of rewalked at
// every occurrence. Copy indexes are cached per entry, since a
// shared wrapper holds the same list at every occurrence.
function recordableSubtrees(
  scoringComponents: GradingResult[],
  rootCopies: Set<number> | undefined,
  subtreeChanged: Set<GradingResult>,
  resolveIdentity: ResolveIdentity,
  nestedMapAddressed: Set<GradingResult>,
  nestedMapStaleAddressed: Set<GradingResult>,
  nestedMapRecordedIndexes: Map<GradingResult, number[]> = new Map(),
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  changedListOwners: Set<GradingResult> = new Set(),
  receivedOwners: Set<GradingResult> = new Set(),
  receivedLists?: Map<GradingResult, GradingResult[] | undefined>,
  emittedCopyOrigins?: EmittedCopyOrigins,
): {
  recordable: Set<GradingResult>;
  hasRecordable: Set<GradingResult>;
  copyEntryIndexesFor: (node: GradingResult, components: GradingResult[]) => number[];
} {
  // Which distinct entries hold a recordable list in their subtree,
  // following only the children the recording walk descends into.
  // Copy indexes are cached per entry, since a shared wrapper holds
  // the same list at every occurrence.
  const recordable = new Set<GradingResult>();
  const receivedGenuine = receivedGenuineCopyEntries(
    receivedLists,
    nestedMapRecordedIndexes,
    resolveIdentity,
  );
  const copyIndexesCache = new Map<GradingResult, number[]>();
  const copyEntryIndexesFor = (node: GradingResult, components: GradingResult[]): number[] => {
    let indexes = copyIndexesCache.get(node);
    if (!indexes) {
      // A list holding only fresh emitted copies, with no
      // recorded roles of its own, settles nothing list-locally:
      // every supporting occurrence inside it sits under a copy
      // candidate, so the cross-list candidate resolution below
      // decides each copy against the whole retained tree, the
      // same dependency reading with strictly more support.
      // Mapping every occurrence in such a list here first, as
      // when a scorer wraps a wide flattened list of copies,
      // repeats that work for no additional verdict. Saved and
      // legacy copies keep the list-local reading, whose
      // recorded roles the candidate resolution does not carry.
      const allFreshCopies =
        components.length > 1 &&
        nestedMapRecordedIndexes.get(node) === undefined &&
        node.metadata?.componentResultsCopyEntries === undefined &&
        components.every((component) => {
          if (!component || typeof component !== 'object') {
            return false;
          }
          const resolved = resolveIdentity(component);
          return (
            flattenedCopyOriginals.has(resolved) &&
            !isSavedCopyEntry(resolved, savedCopyOriginals) &&
            !isLegacyCanonical(component, resolveIdentity, savedCopyOriginals)
          );
        });
      indexes = allFreshCopies
        ? []
        : retainedCopyEntryIndexes(
            components,
            (entry) =>
              flattenedCopyOriginals.has(entry) || isSavedCopyEntry(entry, savedCopyOriginals),
            resolveIdentity,
            new Set(),
            savedCopyOriginals,
            emittedCopyOrigins,
          );
      const preservedGenuine = preservedRecordedGenuineIndexes(
        node,
        components,
        nestedMapRecordedIndexes.get(node) ??
          savedCopyIndexes(node.metadata?.componentResultsCopyEntries),
        receivedLists,
        resolveIdentity,
      );
      for (const index of reparentedGenuineIndexes(
        node,
        components,
        receivedLists,
        receivedGenuine,
        resolveIdentity,
      )) {
        preservedGenuine.add(index);
      }
      if (preservedGenuine.size > 0) {
        indexes = indexes.filter((index) => !preservedGenuine.has(index));
      }
      copyIndexesCache.set(node, indexes);
    }
    return indexes;
  };
  // Genuine occurrences surviving in the retained tree, by canonical
  // entry and effective assertion: an occurrence summaries reach
  // without descending into a recorded copy. A saved copy whose
  // supporting occurrence is gone from everywhere else in the tree
  // is the surviving evaluation, even when neither its own list
  // nor its recorded path changed, as when a scorer empties the
  // wrapper that held the original beside the wrapper holding the
  // copy. Such a list loses its authoritative reading below and
  // is recorded again, so the refreshed roles replace the stale
  // saved record summaries would otherwise apply. Occurrences
  // inside a copy subtree do not support: summaries skip that
  // subtree, and a flattened alias of the original wrapper still
  // holding the original in its shared list is exactly that shape.
  const survivingOccurrences = new Map<GradingResult, Set<string>>();
  {
    const visitedContexts = new Map<GradingResult, Set<string>>();
    const stack: {
      node: GradingResult;
      excluded: boolean;
      inheritedContext?: InheritedAssertionContext;
    }[] = [];
    for (let index = scoringComponents.length - 1; index >= 0; index--) {
      stack.push({
        node: scoringComponents[index],
        excluded: rootCopies?.has(index) ?? false,
        inheritedContext: undefined,
      });
    }
    while (stack.length > 0) {
      const { node, excluded, inheritedContext } = stack.pop()!;
      if (!node || typeof node !== 'object') {
        continue;
      }
      const childContext = childAssertionContext(node, inheritedContext);
      const assertionKey = occurrenceAssertionKey(node, inheritedContext);
      const contextKey = `${excluded ? 'x' : 'g'}:${occurrenceStateKey(node, inheritedContext)}`;
      let contexts = visitedContexts.get(node);
      if (contexts?.has(contextKey)) {
        continue;
      }
      if (!contexts) {
        contexts = new Set();
        visitedContexts.set(node, contexts);
      }
      contexts.add(contextKey);
      const resolved = resolveIdentity(node);
      const copyEntry =
        flattenedCopyOriginals.has(resolved) || isSavedCopyEntry(resolved, savedCopyOriginals);
      if (!excluded && !copyEntry) {
        const canonical = canonicalWithSaved(node, resolveIdentity, savedCopyOriginals);
        let keys = survivingOccurrences.get(canonical);
        if (!keys) {
          keys = new Set();
          survivingOccurrences.set(canonical, keys);
        }
        keys.add(assertionKey);
      }
      // An excluded occurrence contributes no surviving
      // occurrence, and every descendant of it is excluded
      // too, so expanding its subtree only builds frames and
      // context keys that record nothing: this walk records
      // only surviving occurrences, and the excludedEntries
      // set root support reads is filled by the separate
      // full walk in resolveCopyRoles, which still descends
      // into excluded subtrees. The same entry reached
      // genuinely elsewhere still expands there: its genuine
      // context key differs from the excluded one recorded
      // here.
      if (!excluded && Array.isArray(node.componentResults)) {
        for (let index = node.componentResults.length - 1; index >= 0; index--) {
          const child = node.componentResults[index];
          const childResolved =
            child && typeof child === 'object' ? resolveIdentity(child) : undefined;
          stack.push({
            node: child,
            excluded:
              childResolved !== undefined &&
              (flattenedCopyOriginals.has(childResolved) ||
                isSavedCopyEntry(childResolved, savedCopyOriginals)),
            inheritedContext: childContext,
          });
        }
      }
    }
  }
  const savedCopiesSupported = (node: GradingResult, components: GradingResult[]): boolean =>
    components.every((component) => {
      if (
        !component ||
        typeof component !== 'object' ||
        !isSavedCopyEntry(resolveIdentity(component), savedCopyOriginals) ||
        isLegacyCanonical(component, resolveIdentity, savedCopyOriginals)
      ) {
        return true;
      }
      const canonical = canonicalWithSaved(component, resolveIdentity, savedCopyOriginals);
      const keys = survivingOccurrences.get(canonical);
      if (!keys || keys.size === 0) {
        return false;
      }
      // The copy is scored under its own assertion, or the list
      // owner's when it carries none. With neither recorded here,
      // the assertion it inherits from above the owner is not
      // known at this walk, so any surviving occurrence keeps the
      // authoritative reading rather than re-recording on a guess.
      const assertion =
        component.assertion ??
        (node.metadata?.promotedComponentResult === true ? undefined : node.assertion);
      return (
        assertion === undefined ||
        keys.has(occurrenceAssertionKey(component, childAssertionContext(node, undefined)))
      );
    });
  const parents = new Map<GradingResult, Set<GradingResult>>();
  const graphSeen = new Set<GradingResult>();
  const graphStack: GradingResult[] = [];
  for (let index = scoringComponents.length - 1; index >= 0; index--) {
    if (!rootCopies?.has(index)) {
      graphStack.push(scoringComponents[index]);
    }
  }
  while (graphStack.length > 0) {
    const node = graphStack.pop()!;
    if (!node || typeof node !== 'object' || graphSeen.has(node)) {
      continue;
    }
    graphSeen.add(node);
    const components = node.componentResults;
    if (!Array.isArray(components)) {
      continue;
    }
    let freshCopy = false;
    let savedCopy = false;
    for (const component of components) {
      if (!component || typeof component !== 'object') {
        continue;
      }
      const resolvedComponent = resolveIdentity(component);
      freshCopy ||= flattenedCopyOriginals.has(resolvedComponent);
      savedCopy ||= isSavedCopyEntry(resolvedComponent, savedCopyOriginals);
      if (freshCopy && savedCopy) {
        break;
      }
    }
    // Recorded roles are authoritative for a list this aggregation
    // did not mutate: an embedded aggregate that arrived with its
    // own copy record, or a list an ancestor nested map addresses
    // at an unchanged path, keeps that record, and the outer
    // aggregate writes no nested entry for it. Re-recording such
    // lists is what double counted reloaded multi-level aggregates,
    // where two maps covered the same entries. A list is recorded
    // again only when this call emitted copies into it, its owner
    // list changed while the scorer ran, its saved path went stale,
    // a scorer relocated it under a wrapper no record reaches, or
    // a saved copy in it lost the supporting occurrence elsewhere
    // in the tree that its recorded role depends on.
    // A list an ancestor record addresses with no copy indexes
    // holds genuine per occurrence roles. Recomputing it from
    // identity rewrites a genuine additional copy to skipped
    // when its owner is repeated through serialization, so the
    // recorded empty role stands while the list is unchanged.
    // A changed list is recorded again instead, with the
    // received genuine slots preserved and only newly inserted
    // entries taking fresh roles, so a copy the scorer moved
    // into the list is still marked skipped beside them.
    // The node's own recorded copy indexes settle its list the
    // same way an ancestor nested map entry does: an embedded
    // aggregate that recorded no copies in its list holds
    // genuine per occurrence roles there, including an
    // orphaned copy standing as its originating occurrence,
    // and recomputing that list in an outer aggregation
    // rewrites the orphan to skipped beside another
    // originating occurrence of the same evaluation.
    const nestedMapIndexes = nestedMapRecordedIndexes.get(node);
    const recordedIndexes =
      nestedMapIndexes ?? savedCopyIndexes(node.metadata?.componentResultsCopyEntries);
    const receivedListKnown = receivedLists?.has(resolveIdentity(node)) ?? false;
    const listUnchanged =
      receivedListKnown && recordedListUnchanged(node, components, receivedLists, resolveIdentity);
    // An ancestor record stands even when this list was not
    // received as its own owner, since the ancestor aggregate
    // addressed it by path. The node's own record stands only
    // for the list as received, unchanged: a fresh entry a
    // scorer built carrying copied metadata, with a copy
    // inserted into its list, takes fresh roles instead of
    // inheriting the genuine reading.
    const recordedGenuineList =
      recordedIndexes?.length === 0 &&
      (nestedMapIndexes === undefined ? listUnchanged : !receivedListKnown || listUnchanged);
    const authoritativeSavedList =
      recordedGenuineList ||
      (savedCopy &&
        !freshCopy &&
        receivedOwners.has(resolveIdentity(node)) &&
        !changedListOwners.has(resolveIdentity(node)) &&
        !nestedMapStaleAddressed.has(node) &&
        savedCopiesSupported(node, components) &&
        ((Array.isArray(node.metadata?.componentResultsCopyEntries) &&
          node.metadata.componentResultsCopyEntries.length > 0) ||
          nestedMapAddressed.has(node)));
    const recognizedCopy =
      (freshCopy && !recordedGenuineList) || (savedCopy && !authoritativeSavedList);
    // A list that already carries recorded copy roles needs them
    // refreshed when its structure changed, even if the change
    // removed its last recognized copy and it carries no assert-set
    // marker: the saved indexes then point at whichever genuine
    // entry moved into a removed copy's place, and summaries skip
    // that entry instead of the copy that is gone.
    const savedCopyIndexList = node.metadata?.componentResultsCopyEntries;
    // A list addressed by an ancestor aggregate's saved nested copy
    // map needs the same refresh: that map, not this entry's own
    // metadata, is what summaries apply to the list, so removing
    // the last recognized copy from it otherwise leaves the saved
    // indexes pointing at whichever genuine entry moved into the
    // removed copy's place. Recording the refreshed roles at this
    // entry's path replaces the stale map entry summaries would
    // otherwise rebase from the ancestor.
    const isRecordable =
      recognizedCopy ||
      (nestedMapStaleAddressed.has(node) && !recordedGenuineList) ||
      (!recordedGenuineList &&
        (node.metadata?.assertionSet != null ||
          (Array.isArray(savedCopyIndexList) && savedCopyIndexList.length > 0) ||
          nestedMapAddressed.has(node)) &&
        subtreeChanged.has(resolveIdentity(node)));
    let copies: Set<number> | undefined;
    if (isRecordable) {
      recordable.add(node);
      const copyIndexes = copyEntryIndexesFor(node, components);
      copies = copyIndexes.length > 0 ? new Set(copyIndexes) : undefined;
    }
    components.forEach((child, index) => {
      if (!child || typeof child !== 'object') {
        return;
      }
      if (!copies?.has(index)) {
        let childParents = parents.get(child);
        if (!childParents) {
          childParents = new Set();
          parents.set(child, childParents);
        }
        childParents.add(node);
      }
      // Evaluate every distinct entry, including one inside a copy
      // this list skips: a repeated occurrence of that copy elsewhere
      // is a genuine addition summaries descend into, and its nested
      // lists need their roles recorded there. Parent edges above
      // still follow only the children the walk descends into, so a
      // shared raw subtree stays pruned by identity.
      graphStack.push(child);
    });
  }
  const hasRecordable = new Set(recordable);
  const recordableStack = [...recordable];
  while (recordableStack.length > 0) {
    const node = recordableStack.pop()!;
    for (const parent of parents.get(node) ?? []) {
      if (!hasRecordable.has(parent)) {
        hasRecordable.add(parent);
        recordableStack.push(parent);
      }
    }
  }
  return { recordable, hasRecordable, copyEntryIndexesFor };
}

// Caches for origin slot resolution in one provenance pass:
// matching slots per origin parent and original entry, built
// once per parent list, and recorded copy slots per owner,
// validated once. Rescanning a wide recorded list for every
// candidate in it is quadratic.
interface OriginSlotCaches {
  matchingSlots: Map<GradingResult, Map<GradingResult, number[]>>;
  recordedCopySlots: Map<GradingResult, Set<number> | undefined>;
}

// Recorded copy slots per owner, validated once for this
// provenance pass: following every newly emitted copy of a
// recorded slot back to its group otherwise refilters the
// owner's whole recorded index array and rescans it for the
// absolute slot, quadratic in the recorded list width when
// an outer scorer wraps each such copy in its own wrapper.
function recordedCopySlotsFor(
  owner: GradingResult,
  caches: OriginSlotCaches,
): Set<number> | undefined {
  if (owner.metadata?.componentResultsCopyEntries === undefined) {
    return undefined;
  }
  let slots = caches.recordedCopySlots.get(owner);
  if (slots === undefined && !caches.recordedCopySlots.has(owner)) {
    const indexes = savedCopyIndexes(owner.metadata?.componentResultsCopyEntries);
    slots = indexes ? new Set(indexes) : undefined;
    caches.recordedCopySlots.set(owner, slots);
  }
  return slots;
}

// Matching slots per original entry in one parent list,
// built once per parent for this provenance pass.
function matchingSlotsFor(
  owner: GradingResult,
  resolveIdentity: ResolveIdentity,
  caches: OriginSlotCaches,
): Map<GradingResult, number[]> {
  let slotsByOriginal = caches.matchingSlots.get(owner);
  if (!slotsByOriginal) {
    slotsByOriginal = new Map();
    (owner.componentResults ?? []).forEach((entry, slot) => {
      if (entry && typeof entry === 'object') {
        const slots = slotsByOriginal!.get(resolveIdentity(entry));
        if (slots) {
          slots.push(slot);
        } else {
          slotsByOriginal!.set(resolveIdentity(entry), [slot]);
        }
      }
    });
    caches.matchingSlots.set(owner, slotsByOriginal);
  }
  return slotsByOriginal;
}

// The recorded skipped slot entry a copy was emitted beside,
// when that slot carries its own origin to follow.
function followedSlotEntry(
  followedEntry: GradingResult,
  copyOrigin: { childIndex: number; slotIndex?: number },
  originParent: GradingResult,
  resolveIdentity: ResolveIdentity,
  caches: OriginSlotCaches,
  followGenuineSlots = false,
): GradingResult | undefined {
  const recordedSlots = recordedCopySlotsFor(originParent, caches);
  // The recorded child index is a rank among matching
  // entries in the parent list, so the absolute slot is that
  // matching occurrence of the entry this copy stands for.
  // Distinct copy entries in one aggregate list each carry
  // rank zero, so the absolute slot recorded at emission
  // names the originating slot directly; the rank reading
  // alone followed the second group's leaf copy to the
  // first group's slot.
  const original =
    flattenedOriginal(followedEntry) ?? flattenedOriginal(resolveIdentity(followedEntry));
  // The rank reading is only for origins recorded before the
  // absolute slot existed: when a slot is recorded and the
  // entry there is not this copy's original, falling back to
  // the rank slot would follow the wrong group's slot, the
  // reading the absolute slot was added to replace. Building
  // the matching-slot map is also skipped then, and when no
  // recorded slot can be followed at all.
  const absoluteSlots =
    copyOrigin.slotIndex === undefined
      ? original && (recordedSlots?.size || followGenuineSlots)
        ? [
            (matchingSlotsFor(originParent, resolveIdentity, caches).get(
              resolveIdentity(original),
            ) ?? [])[copyOrigin.childIndex],
          ]
        : []
      : [copyOrigin.slotIndex];
  for (const absoluteSlot of absoluteSlots) {
    if (absoluteSlot === undefined) {
      continue;
    }
    const slotEntry = originParent.componentResults?.[absoluteSlot];
    if (!slotEntry || typeof slotEntry !== 'object') {
      continue;
    }
    // A recorded skipped slot follows to its group. A slot
    // that stood genuine in the parent list follows too when
    // the entry there was itself emitted as a copy: a leaf
    // copy retained genuine beside a wrapper around the
    // other group still stands for its own group's leaf
    // occurrence, and stopping at the parent list tied its
    // support to that wrapper.
    if (
      !recordedSlots?.has(absoluteSlot) &&
      (!followGenuineSlots ||
        (!flattenedCopyOriginParents.has(slotEntry) &&
          !flattenedCopyOriginParents.has(resolveIdentity(slotEntry))))
    ) {
      continue;
    }
    if (
      original === undefined ||
      slotEntry === original ||
      slotEntry === followedEntry ||
      flattenedOriginal(slotEntry) === original
    ) {
      return slotEntry;
    }
  }
  return undefined;
}

// Origin slot a copy was emitted from, following a recorded
// skipped slot's provenance to the group that emitted it.
function originSlotInfoFor(
  component: GradingResult,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  emittedCopyOrigins: EmittedCopyOrigins | undefined,
  caches: OriginSlotCaches,
  followOrigin = false,
  followGenuineSlots = false,
) {
  const resolved = resolveIdentity(component);
  const canonical = canonicalWithSaved(component, resolveIdentity, savedCopyOriginals);
  const emittedKey = occurrenceAssertionKey(component, undefined);
  const originCount =
    emittedCopyOrigins === undefined
      ? 0
      : (emittedOriginCounts(emittedCopyOrigins).get(canonical)?.get(emittedKey) ?? 0);
  let copyOrigin = flattenedCopyOriginParents.get(resolved);
  const inheritedMultiplicity = hasInheritedMultiplicity(copyOrigin);
  if (originCount <= 1 && !inheritedMultiplicity) {
    followGenuineSlots = false;
  }
  // A copy emitted from one originating occurrence in this
  // pass needs no recorded-slot follow, unless it carries
  // inherited lineage from an earlier aggregation: that
  // leaf still stands for its earlier originating group,
  // and reading it as a plain candidate let the surviving
  // group occurrence settle it. Following plain
  // single-origin copies allocated a visited set per
  // candidate in a wide list of distinct copies.
  if (originCount <= 1 && !followOrigin && !inheritedMultiplicity) {
    return {
      canonical,
      copyOrigin: undefined,
      originParent: undefined,
      originParents: undefined,
      originChain: undefined,
      siblingOriginParents: undefined,
      originCount,
      emittedKey,
    };
  }
  let originParent = copyOrigin?.parent.deref();
  // A copy emitted beside a slot that was itself recorded
  // as a skipped copy follows that slot's provenance to its
  // original under the group that emitted it: tying support
  // to the skipped slot instead of the group leaves the
  // wrapped copy counted beside the group occurrence it
  // stands for. Each step moves to the origin recorded for
  // the skipped slot entry, so a chain of recorded copies
  // settles on the genuine originating group.
  let followedOrigins: Set<object> | undefined;
  let followedEntry: GradingResult = resolved;
  const originChain: GradingResult[] = [];
  let siblingOriginParents: Set<GradingResult> | undefined;
  while (copyOrigin && !followedOrigins?.has(copyOrigin)) {
    (followedOrigins ??= new Set()).add(copyOrigin);
    originChain.push(originParent ?? copyOrigin.canonical);
    siblingOriginParents = collectSiblingOriginParents(copyOrigin, siblingOriginParents);
    const slotEntry = originParent
      ? followedSlotEntry(
          followedEntry,
          copyOrigin,
          originParent,
          resolveIdentity,
          caches,
          followGenuineSlots,
        )
      : undefined;
    if (!slotEntry) {
      const compact = compactSlotOrigin(copyOrigin, followGenuineSlots);
      if (compact) {
        copyOrigin = compact;
        originParent = copyOrigin.parent.deref();
        continue;
      }
      break;
    }
    const slotOrigin =
      flattenedCopyOriginParents.get(slotEntry) ??
      flattenedCopyOriginParents.get(resolveIdentity(slotEntry)) ??
      (hasInheritedMultiplicity(copyOrigin) ? copyOrigin.slotOrigin : undefined);
    if (!slotOrigin || slotOrigin === copyOrigin) {
      break;
    }
    followedEntry = slotEntry;
    copyOrigin = slotOrigin;
    originParent = copyOrigin.parent.deref();
  }
  // The follow loop reads the live parent itself for its
  // recorded slots, and originChain holds those live
  // parents for the same reading. The identity returned
  // for restriction and support matching is the final
  // record's canonical stable group identity, the same
  // object alive or collected, as at every other group
  // key site.
  originParent = copyOrigin?.canonical;
  // Inherited lineage names a foreign group only when the
  // recorded sibling copies named more than one originating
  // group. A single sibling group is the candidate's own
  // group: exposing it as foreign kept a redundant copy
  // beside its own group, or beside a standalone genuine
  // occurrence, from settling.
  const inheritedSiblings =
    siblingOriginParents !== undefined && siblingOriginParents.size > 1
      ? siblingOriginParents
      : undefined;
  // Copies emitted in this pass name their immediate parent,
  // but a multi-copy candidate can also carry inherited
  // lineage from an earlier aggregation: selecting only the
  // emitted set discarded the earlier originating groups, so
  // the followed origin failed membership and another
  // group's copy suppressed the nested candidate. The
  // retained origin groups are the union of both readings.
  const emittedParents =
    emittedCopyOrigins === undefined || originCount <= 1
      ? undefined
      : emittedOriginParents(emittedCopyOrigins).get(canonical)?.get(emittedKey);
  const originParents =
    emittedParents === undefined
      ? inheritedSiblings
      : inheritedSiblings === undefined
        ? emittedParents
        : unionOriginParentSets(emittedParents, inheritedSiblings);
  return {
    canonical,
    copyOrigin,
    originParent,
    originParents,
    originChain,
    siblingOriginParents: inheritedSiblings,
    originCount,
    emittedKey,
  };
}

interface NestedMapRoles {
  addressed: Set<GradingResult>;
  staleAddressed: Set<GradingResult>;
  recordedIndexes: Map<GradingResult, number[]>;
}

// The saved nested copy maps in the returned tree, resolved to
// the entries their index paths address. The root resolver reads
// the recorded indexes too, so a received genuine role recorded
// only in an ancestor's nested map still protects an entry a
// scorer lifts to the root list.
function nestedMapRoles(
  scoringComponents: GradingResult[],
  changedListOwners: Set<GradingResult>,
  resolveIdentity: ResolveIdentity,
): NestedMapRoles {
  // Entries whose component list an ancestor aggregate's saved
  // nested copy map addresses, by the index path that map records
  // relative to the aggregate holding it. Those lists carry saved
  // roles summaries will apply even though the entry itself may
  // hold no copy record of its own, as when a scorer wrapped its
  // supplied flattened list and the aggregate recorded only the
  // nested map for the wrapper.
  const addressed = new Set<GradingResult>();
  const recordedIndexes = new Map<GradingResult, number[]>();
  // Addressed entries whose saved path may no longer point at the
  // entry it was recorded for, because a list on that path
  // changed: reordering the aggregate's list moves another entry
  // into the saved path, and summaries rebase the stale indexes
  // onto that entry unless the refreshed roles recorded at its
  // current path replace them. The entry now at the saved path
  // needs recording even though its own list never changed. A
  // change elsewhere in the aggregate leaves the saved path and
  // the addressed list as they were, so the saved roles stand.
  const staleAddressed = new Set<GradingResult>();
  const addressedStack = [...scoringComponents];
  const addressedSeen = new Set<GradingResult>();
  while (addressedStack.length > 0) {
    const node = addressedStack.pop()!;
    if (!node || typeof node !== 'object' || addressedSeen.has(node)) {
      continue;
    }
    addressedSeen.add(node);
    const savedNested = node.metadata?.componentResultsNestedCopyEntries;
    if (savedNested && typeof savedNested === 'object' && !Array.isArray(savedNested)) {
      for (const [savedPath, savedIndexes] of Object.entries(savedNested)) {
        let target: GradingResult | undefined = node;
        let pathChanged = changedListOwners.has(resolveIdentity(node));
        for (const segment of savedPath.split('.')) {
          const index = Number(segment);
          if (
            !target ||
            !Number.isInteger(index) ||
            index < 0 ||
            !Array.isArray(target.componentResults)
          ) {
            target = undefined;
            break;
          }
          target = target.componentResults[index];
          if (target && typeof target === 'object') {
            pathChanged ||= changedListOwners.has(resolveIdentity(target));
          }
        }
        if (target && typeof target === 'object') {
          addressed.add(target);
          const indexes = savedCopyIndexes(savedIndexes);
          if (indexes) {
            recordedIndexes.set(target, indexes);
          }
          if (pathChanged) {
            staleAddressed.add(target);
          }
        }
      }
    }
    if (Array.isArray(node.componentResults)) {
      for (const child of node.componentResults) {
        addressedStack.push(child);
      }
    }
  }
  return { addressed, staleAddressed, recordedIndexes };
}

function nestedCopyEntryIndexes(
  scoringComponents: GradingResult[],
  rootCopyEntryIndexes: number[] | undefined,
  changedListOwners: Set<GradingResult>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
  receivedOwners: Set<GradingResult> = new Set(),
  receivedLists?: Map<GradingResult, GradingResult[] | undefined>,
  emittedCopyOrigins?: EmittedCopyOrigins,
  resolveLineage: ResolveIdentity = identityResolve,
  precomputedNestedMap?: NestedMapRoles,
): Record<string, number[]> {
  const subtreeChanged = changedSubtreeOwners(
    scoringComponents,
    changedListOwners,
    resolveIdentity,
  );
  const {
    addressed: nestedMapAddressed,
    staleAddressed: nestedMapStaleAddressed,
    recordedIndexes: nestedMapRecordedIndexes,
  } = precomputedNestedMap ?? nestedMapRoles(scoringComponents, changedListOwners, resolveIdentity);

  const isWholeListRepeatCached = wholeListRepeatValidator();
  const rootCopies = rootCopyEntryIndexes ? new Set(rootCopyEntryIndexes) : undefined;
  const { recordable, hasRecordable, copyEntryIndexesFor } = recordableSubtrees(
    scoringComponents,
    rootCopies,
    subtreeChanged,
    resolveIdentity,
    nestedMapAddressed,
    nestedMapStaleAddressed,
    nestedMapRecordedIndexes,
    savedCopyOriginals,
    changedListOwners,
    receivedOwners,
    receivedLists,
    emittedCopyOrigins,
  );
  const receivedGenuine = receivedGenuineCopyEntries(
    receivedLists,
    nestedMapRecordedIndexes,
    resolveIdentity,
  );
  // Root copy occurrences by lineage, split by whether the
  // root already skipped them. Lineage, not resolved
  // identity: a serialized root clone that lost its stamp
  // allowance stays raw under identity resolution, but its
  // lineage is still the issued copy it stands for.
  const rootUnskippedCopyLineage = new Set<GradingResult>();
  const rootSkippedCopyLineage = new Set<GradingResult>();
  scoringComponents.forEach((component, index) => {
    if (!component || typeof component !== 'object') {
      return;
    }
    const lineage = resolveLineage(component);
    if (flattenedCopyOriginals.has(lineage)) {
      (rootCopies?.has(index) ? rootSkippedCopyLineage : rootUnskippedCopyLineage).add(lineage);
    }
  });
  // Candidates resolved as skipped whose subtree claimed a copy
  // allowance during the walk: summaries never descend into them,
  // so that claim must not turn a later occurrence into a repeat.
  // The walk reruns with those candidates pruned, each rerun
  // pruning at least one more candidate.
  const prunedCandidatePaths = new Set<string>();
  for (;;) {
    const nested: Record<string, number[]> = {};
    const candidates: NestedCopyCandidate[] = [];
    // Pending candidates by the copy entry whose unsupported
    // first claim they hold, with the list and index of that
    // claim. Every pending occurrence of that claim is
    // registered, including the same wrapper list retained
    // twice: persistence expands one list occurrence into
    // two, so both pending occurrences read genuine once a
    // supported occurrence takes the allowance, exactly as
    // the serialized return reads. A supported occurrence
    // taking the allowance from that claim revokes exactly
    // these candidates: they are still pending, not
    // recorded, at transfer time, and leaving them for
    // candidate resolution skipped them a second time
    // against the retained group. Candidates of other
    // identities, and candidates that never held the
    // transferred claim, keep their resolution.
    const pendingCandidatesByClaim = new Map<
      GradingResult,
      { list: GradingResult[]; index: number; candidates: NestedCopyCandidate[] }
    >();
    const ancestors = new Set<GradingResult>();
    const taintedCandidatePaths = new Set<string>();
    // One retained-copy allowance across the nested lists of the
    // returned tree: a copy entry was emitted once, so its first
    // occurrence in any nested list can be the redundant copy and
    // every repeat in another list is a genuine addition summaries
    // descend into. The same list retained at two paths is one
    // list occurrence expanded by persistence, so its copies keep
    // their roles at each path instead of becoming repeats. A
    // serialized repeat of a whole received list is distinct
    // objects resolving to the same entries in the same order:
    // lists marked as whole-list repeats of a received list keep
    // their internal copy roles at each repeat. Fresh lists that
    // merely hold the same entries were never received as a list,
    // so the copy in the second is a genuine repeat.
    const seenCopies = new Map<
      GradingResult,
      { list: GradingResult[]; index: number; supported?: boolean }
    >();
    // The indexes in a returned owner's list that hold the
    // copy roles that owner record names as skipped. Distinct
    // owners can share one received list, as a spread copy of
    // an aggregate beside the aggregate itself: in process
    // both hold the same array, so its recorded copies keep
    // their roles at each owner, but a scorer returning its
    // list through JSON expands the shared array into one
    // array per owner, and list identity alone then reads
    // the second owner's recorded copy as a genuine repeat.
    // The role therefore follows the recorded entry itself,
    // by resolved identity and recorded multiplicity, within
    // its owner's list: reordering, filtering, or extending
    // that list moves the role with the entry, an extra
    // occurrence past the recorded count is a genuine
    // addition, and occurrences the preserved-genuine
    // assignment already settled keep that role instead.
    // A fresh wrapper holding the same entry earns no role:
    // it is no received owner, or no record names the entry
    // in its list. Computed once per owner node, so a wide
    // list with many copies is not rescanned per copy.
    const recordedOwnerRoleCache = new Map<GradingResult, Set<number>>();
    const recordedOwnerRoles = (
      node: GradingResult,
      components: GradingResult[],
      savedRecordedIndexes: number[] | undefined,
      preservedGenuine: Set<number>,
    ): Set<number> => {
      let roles = recordedOwnerRoleCache.get(node);
      if (roles !== undefined) {
        return roles;
      }
      roles = new Set<number>();
      recordedOwnerRoleCache.set(node, roles);
      const received = receivedLists?.get(resolveIdentity(node));
      if (!received || savedRecordedIndexes === undefined) {
        return roles;
      }
      const recorded = new Set(savedRecordedIndexes);
      const recordedCounts = new Map<GradingResult, number>();
      received.forEach((entry, index) => {
        if (entry && typeof entry === 'object' && recorded.has(index)) {
          const resolved = resolveIdentity(entry);
          recordedCounts.set(resolved, (recordedCounts.get(resolved) ?? 0) + 1);
        }
      });
      if (recordedCounts.size === 0) {
        return roles;
      }
      const assignedCounts = new Map<GradingResult, number>();
      components.forEach((component, index) => {
        if (!component || typeof component !== 'object' || preservedGenuine.has(index)) {
          return;
        }
        const resolved = resolveIdentity(component);
        const recordedCount = recordedCounts.get(resolved);
        if (recordedCount === undefined) {
          return;
        }
        const assigned = assignedCounts.get(resolved) ?? 0;
        if (assigned < recordedCount) {
          roles.add(index);
          assignedCounts.set(resolved, assigned + 1);
        }
      });
      return roles;
    };
    const originSlotCaches: OriginSlotCaches = {
      matchingSlots: new Map(),
      recordedCopySlots: new Map(),
    };
    const originSlotInfo = (component: GradingResult) =>
      originSlotInfoFor(
        component,
        resolveIdentity,
        savedCopyOriginals,
        emittedCopyOrigins,
        originSlotCaches,
        false,
        // Inherited lineage follows genuine slots too: a leaf
        // retained genuine in an earlier list and nested by a
        // later scorer still stands for its originating
        // group, and stopping at that list read it as a plain
        // candidate the surviving group occurrence settled.
        true,
      );
    // Origin slots copies already settled skipped outside the
    // nested candidates consumed, shared with the nested
    // allocation so one retained group occurrence settles one
    // copy in a child column across the root, list-local, and
    // nested resolvers together.
    const externalOriginSlots: ExternalOriginSlot[] = [];
    const addExternalOriginSlot = (component: GradingResult, assertionKey: string): void => {
      const { canonical, copyOrigin, originParent, originParents, emittedKey } =
        originSlotInfo(component);
      if (
        originParent !== undefined &&
        copyOrigin !== undefined &&
        assertionKey === emittedKey &&
        originParents?.has(originParent)
      ) {
        externalOriginSlots.push({
          canonical,
          assertionKey,
          originParent,
          originChildIndex: copyOrigin.childIndex,
          originRecord: copyOrigin,
        });
      }
    };
    for (const index of rootCopyEntryIndexes ?? []) {
      const component = scoringComponents[index];
      if (component && typeof component === 'object') {
        addExternalOriginSlot(component, occurrenceAssertionKey(component, undefined));
      }
    }
    const rootSeenCopies = new Set<GradingResult>();
    const rootRepeatIndexes = new Set<number>();
    scoringComponents.forEach((component, index) => {
      if (
        component &&
        typeof component === 'object' &&
        (flattenedCopyOriginals.has(resolveIdentity(component)) ||
          isSavedCopyEntry(resolveIdentity(component), savedCopyOriginals))
      ) {
        const resolved = resolveIdentity(component);
        if (rootSeenCopies.has(resolved)) {
          rootRepeatIndexes.add(index);
        } else {
          // The allowance is shared with the root list: a copy
          // entry already occurring there has claimed its one
          // redundant occurrence, so the same entry under a wrapper
          // a scorer appended is a genuine repeat, not a second
          // copy summaries may also skip. The one exception is
          // a nested occurrence beside its genuine original,
          // handled where repeats are decided below.
          seenCopies.set(resolved, {
            list: scoringComponents,
            index,
            supported: rootCopies?.has(index) ?? false,
          });
        }
        rootSeenCopies.add(resolved);
      }
    });
    // A recorded skipped slot in a retained received list claims
    // the allowance ahead of a fresh occurrence of the same entry
    // elsewhere in the tree: conflicting roles settle with the
    // recorded role standing in its own list, and the fresh
    // occurrence reading as the genuine repeat. Only conflicting
    // entries need the priority, and seeding only owners still
    // present in the returned tree keeps a dropped recorded list
    // from claiming an allowance it no longer holds. With no
    // conflicting entry this costs one cached lookup.
    if (receivedLists) {
      const { conflictingSkipped } = receivedRoles(
        receivedLists,
        nestedMapRecordedIndexes,
        resolveIdentity,
      );
      if (conflictingSkipped.length > 0) {
        const returnedListByOwner = new Map<GradingResult, GradingResult[]>();
        const returnedSeen = new Set<GradingResult>();
        const returnedStack = [...scoringComponents];
        while (returnedStack.length > 0) {
          const node = returnedStack.pop()!;
          if (!node || typeof node !== 'object' || returnedSeen.has(node)) {
            continue;
          }
          returnedSeen.add(node);
          if (Array.isArray(node.componentResults)) {
            returnedListByOwner.set(resolveIdentity(node), node.componentResults);
            for (const child of node.componentResults) {
              returnedStack.push(child);
            }
          }
        }
        for (const { owner, index, entry } of conflictingSkipped) {
          const returnedList = returnedListByOwner.get(resolveIdentity(owner));
          if (!returnedList) {
            continue;
          }
          if (
            flattenedCopyOriginals.has(resolveIdentity(entry)) ||
            isSavedCopyEntry(resolveIdentity(entry), savedCopyOriginals)
          ) {
            const resolved = resolveIdentity(entry);
            if (!seenCopies.has(resolved)) {
              seenCopies.set(resolved, { list: returnedList, index, supported: true });
            }
          }
        }
      }
    }
    const stack: {
      node: GradingResult;
      path: string;
      exit?: boolean;
      force?: boolean;
      candidateAncestors?: string[];
      inheritedContext?: InheritedAssertionContext;
    }[] = [];
    for (let index = scoringComponents.length - 1; index >= 0; index--) {
      if (!rootCopies?.has(index)) {
        stack.push({
          node: scoringComponents[index],
          path: `${index}`,
          force: rootRepeatIndexes.has(index),
        });
      }
    }
    while (stack.length > 0) {
      const { node, path, exit, force, candidateAncestors, inheritedContext } = stack.pop()!;
      if (!node || typeof node !== 'object') {
        continue;
      }
      if (exit) {
        ancestors.delete(node);
        continue;
      }
      if (ancestors.has(node) || (!force && !hasRecordable.has(node))) {
        continue;
      }
      ancestors.add(node);
      stack.push({ node, path, exit: true });
      const components = node.componentResults;
      if (!Array.isArray(components)) {
        continue;
      }
      let recordedCopies: Set<number> | undefined;
      // Allocated only when a repeat or candidate actually
      // occurs in the list: a set per visited entry in a wide
      // tree is garbage-collection work with no verdict in it.
      let repeatIndexes: Set<number> | undefined;
      let candidateIndexesInList: Set<number> | undefined;
      let genuineSurrogates: Map<GradingResult, Set<string>> | undefined;
      const childContext = childAssertionContext(node, inheritedContext);
      // A recognized copy needs its roles recorded wherever the list
      // now sits, including under a fresh wrapper a scorer returned
      // around the flattened list, which summaries would otherwise
      // read as a raw group. With no recognized copy, an assert-set
      // list whose subtree changed needs recording, and so does a
      // list whose saved copy indexes a change may have left
      // pointing at a genuine entry: its recorded roles replace the
      // copy quotas summaries would infer there, and the stale
      // saved indexes summaries would otherwise apply. Any other
      // list keeps its existing reading, so the recording walk is
      // skipped entirely.
      if (recordable.has(node)) {
        const copyEntryIndexes = copyEntryIndexesFor(node, components);
        // A copy the list-local lookup left canonical may still be a
        // copy of an evaluation surviving outside this list; those
        // candidates are resolved against the whole retained tree
        // after the walk.
        const recorded = new Set(copyEntryIndexes);
        const savedRecordedIndexes =
          nestedMapRecordedIndexes.get(node) ??
          savedCopyIndexes(node.metadata?.componentResultsCopyEntries);
        const preservedGenuine = preservedRecordedGenuineIndexes(
          node,
          components,
          savedRecordedIndexes,
          receivedLists,
          resolveIdentity,
        );
        for (const index of reparentedGenuineIndexes(
          node,
          components,
          receivedLists,
          receivedGenuine,
          resolveIdentity,
        )) {
          preservedGenuine.add(index);
        }
        // Two distinct copy identities of one evaluation
        // beside its genuine original in one fresh list, with
        // an unskipped root occurrence of one of them: both
        // nested occurrences are supported and skip, exactly
        // as in separate wrappers. List-local recording alone
        // spends the one original slot on the last-listed
        // identity and leaves the other as a candidate whose
        // only support is its root occurrence, which a
        // serialized return leaves raw after the supported
        // clones claim their allowances, so the reading
        // flipped with the labelling and the serialization
        // boundary. Recording both here keys on lineage and
        // list composition, not traversal or stamp order.
        // One keyed pass over the list, no per-copy rescan.
        const multiSupportedIndexes = new Set<number>();
        if (
          components !== scoringComponents &&
          !isWholeListRepeatCached(components) &&
          !candidateAncestors?.length &&
          nestedMapRecordedIndexes.get(node) === undefined &&
          savedCopyIndexes(node.metadata?.componentResultsCopyEntries) === undefined &&
          rootUnskippedCopyLineage.size > 0
        ) {
          const genuineSurrogateSet = new Map<GradingResult, Set<string>>();
          const copyGroups = new Map<
            GradingResult,
            Map<string, { index: number; resolved: GradingResult; lineage: GradingResult }[]>
          >();
          components.forEach((component, index) => {
            if (!component || typeof component !== 'object') {
              return;
            }
            const resolved = resolveIdentity(component);
            if (!flattenedCopyOriginals.has(resolved)) {
              if (!isSavedCopyEntry(resolved, savedCopyOriginals)) {
                const surrogate = entryCanonicalSurrogate(resolved);
                let keys = genuineSurrogateSet.get(surrogate);
                if (!keys) {
                  keys = new Set();
                  genuineSurrogateSet.set(surrogate, keys);
                }
                keys.add(occurrenceAssertionKey(component, childContext));
              }
              return;
            }
            const canonical = entryCanonicalSurrogate(resolved);
            const assertionKey = occurrenceAssertionKey(component, childContext);
            let byAssertion = copyGroups.get(canonical);
            if (!byAssertion) {
              byAssertion = new Map();
              copyGroups.set(canonical, byAssertion);
            }
            const group = byAssertion.get(assertionKey) ?? [];
            group.push({ index, resolved, lineage: resolveLineage(component) });
            byAssertion.set(assertionKey, group);
          });
          for (const [canonical, byAssertion] of copyGroups) {
            const genuineKeys = genuineSurrogateSet.get(canonical);
            if (!genuineKeys) {
              continue;
            }
            for (const [groupAssertionKey, group] of byAssertion) {
              // Support must sit under the copy's own effective
              // assertion: the same child re-wrapped under a
              // different assertion is a different observation,
              // not the original this copy stands for.
              if (!genuineKeys.has(groupAssertionKey)) {
                continue;
              }
              const lineages = new Set(group.map((entry) => entry.lineage));
              if (
                group.length < 2 ||
                lineages.size !== group.length ||
                group.some(
                  (entry) =>
                    preservedGenuine.has(entry.index) ||
                    prunedCandidatePaths.has(`${path}.${entry.index}`) ||
                    rootSkippedCopyLineage.has(entry.lineage) ||
                    (seenCopies.has(entry.resolved) &&
                      seenCopies.get(entry.resolved)!.list !== scoringComponents),
                ) ||
                !group.some((entry) => rootUnskippedCopyLineage.has(entry.lineage))
              ) {
                continue;
              }
              for (const entry of group) {
                multiSupportedIndexes.add(entry.index);
              }
            }
          }
        }
        // A repeated copy entry is a genuine addition, as at the root:
        // only its first occurrence in the whole tree can resolve as a
        // copy against an occurrence surviving outside the list.
        const prunedIndexes: number[] = [];
        const recordedOwnerRoleSet = recordedOwnerRoles(
          node,
          components,
          savedRecordedIndexes,
          preservedGenuine,
        );
        let recordedOwnerRoleIndexes: Set<number> | undefined;
        components.forEach((component, index) => {
          const resolved =
            component && typeof component === 'object' ? resolveIdentity(component) : undefined;
          if (
            resolved !== undefined &&
            (flattenedCopyOriginals.has(resolved) || isSavedCopyEntry(resolved, savedCopyOriginals))
          ) {
            if (preservedGenuine.has(index)) {
              // A received genuine slot keeps its role and does
              // not claim the copy allowance: claiming it would
              // read a recorded skipped slot beside it, or in a
              // repeated occurrence of this list, as a genuine
              // repeat instead of the copy it was recorded as.
              for (const candidateAncestor of candidateAncestors ?? []) {
                taintedCandidatePaths.add(candidateAncestor);
              }
              return;
            }
            if (multiSupportedIndexes.has(index)) {
              // Recorded supported above: taking the allowance
              // here keeps a later occurrence in another list
              // a genuine repeat.
              seenCopies.set(resolved, { list: components, index, supported: true });
              for (const candidateAncestor of candidateAncestors ?? []) {
                taintedCandidatePaths.add(candidateAncestor);
              }
              return;
            }
            const seen = seenCopies.get(resolved);
            // A copy inside a marked whole-list repeat keeps its
            // role in that list whatever claim came first: a
            // standalone root copy claiming the allowance must not
            // disable copy roles in every repeated received list
            // beside it. Within one list a second occurrence at a
            // different index is still a genuine repeat, and a copy
            // in a fresh list after any earlier claim is genuine.
            // A nested copy beside its genuine original is
            // supported there even when an unskipped root
            // occurrence of the same copy claimed the
            // allowance first: reserving it for the root left
            // the redundant nested occurrence scoring beside
            // the original. When the root occurrence was
            // already skipped beside its retained group, the
            // allowance is spent there, per identity, and the
            // nested occurrence is a genuine repeat instead of
            // a second skip sharing it. An orphaned nested
            // copy with no original beside it stays a genuine
            // repeat.
            // Keyed once per list: scanning the list for every
            // copy candidate is quadratic on a wide list.
            if (components !== scoringComponents && !genuineSurrogates) {
              genuineSurrogates = new Map();
              for (const entry of components) {
                if (entry && typeof entry === 'object') {
                  const entryResolved = resolveIdentity(entry);
                  if (!flattenedCopyOriginals.has(entryResolved)) {
                    const surrogate = entryCanonicalSurrogate(entryResolved);
                    let keys = genuineSurrogates.get(surrogate);
                    if (!keys) {
                      keys = new Set();
                      genuineSurrogates.set(surrogate, keys);
                    }
                    // The supporting original must sit under
                    // the copy's own effective assertion and
                    // rendered label: the same unannotated
                    // child re-wrapped under a different
                    // assertion is a different observation,
                    // and treating it as support suppressed
                    // the nested copy against the root
                    // occurrence while the serialized return
                    // counted both.
                    keys.add(occurrenceAssertionKey(entry, childContext));
                  }
                }
              }
            }
            const besideOriginal =
              components !== scoringComponents &&
              (genuineSurrogates
                ?.get(entryCanonicalSurrogate(resolved))
                ?.has(occurrenceAssertionKey(component, childContext)) ??
                false);
            // An earlier claim only reserves the allowance when
            // that occurrence was unsupported: an unskipped root
            // occurrence, or a nested occurrence with no
            // original beside it in a distinct list. A supported
            // occurrence beside its original, a multi-supported
            // recording, and a root occurrence already skipped
            // beside its retained group each spend it, so a
            // later supported occurrence is a genuine repeat.
            const supportedBesideOriginal =
              seen !== undefined &&
              seen.list !== components &&
              seen.supported !== true &&
              !(seen.list === scoringComponents && rootCopies?.has(seen.index)) &&
              besideOriginal;
            // Inside a marked whole-list repeat the nested
            // occurrence normally keeps its copy role, but
            // not when the root occurrence was already
            // skipped beside its retained group: the
            // allowance is spent there, so the nested
            // occurrence beside the original is genuine,
            // exactly as outside a repeat.
            const rootSpentBesideOriginal =
              seen !== undefined &&
              seen.list === scoringComponents &&
              rootCopies?.has(seen.index) === true &&
              components !== scoringComponents &&
              (genuineSurrogates
                ?.get(entryCanonicalSurrogate(resolved))
                ?.has(occurrenceAssertionKey(component, childContext)) ??
                false);
            // A copy holding a recorded role in its owner's
            // list keeps that role at this owner occurrence
            // even when an earlier owner of the same received
            // list claimed the allowance first: serialization
            // expanding the shared list into separate arrays
            // does not make this occurrence a genuine repeat.
            // Only a would-be repeat earns the exemption: a
            // sole recorded occurrence still settles through
            // candidate resolution, so a copy whose external
            // original a scorer removed counts as the
            // surviving occurrence instead of staying skipped
            // on its stale record.
            const recordedOwnerRole = seen !== undefined && recordedOwnerRoleSet.has(index);
            if (recordedOwnerRole) {
              (recordedOwnerRoleIndexes ??= new Set()).add(index);
            }
            const repeat =
              seen !== undefined &&
              !supportedBesideOriginal &&
              !recordedOwnerRole &&
              (rootSpentBesideOriginal ||
                (seen.list === components
                  ? seen.index !== index
                  : !isWholeListRepeatCached(components)));
            if (!seen) {
              // A copy already skipped in this list has spent
              // its allowance whatever classified the skip: a
              // list-local skip beside its retained group is
              // recorded even though the group is not the
              // original besideOriginal looks for, and marking
              // that claim unsupported let a later supported
              // list take the allowance again, skipping both
              // occurrences. An unrecorded unsupported reserve
              // still transfers to a supported list.
              seenCopies.set(resolved, {
                list: components,
                index,
                supported: besideOriginal || recorded.has(index),
              });
            } else if (supportedBesideOriginal && !repeat) {
              // Accepting the supported nested occurrence takes
              // the allowance: a second slot in this list is a
              // genuine repeat, not another supported copy.
              // The pending candidate that held the transferred
              // claim is revoked before candidate resolution:
              // its occurrence is genuine now that the
              // supported occurrence spends the one allowance,
              // and resolving it against the retained group
              // as well skipped both occurrences. Only the
              // candidate tied to this claim, by list and
              // index, is removed; another identity's pending
              // candidate still settles against its own group.
              const pending = pendingCandidatesByClaim.get(resolved);
              if (pending && seen && pending.list === seen.list && pending.index === seen.index) {
                // Each registered candidate was pushed onto
                // this same array above and is removed only
                // here, with the registration deleted, so
                // every one is still present to splice out.
                for (const candidate of pending.candidates) {
                  candidates.splice(candidates.indexOf(candidate), 1);
                }
                pendingCandidatesByClaim.delete(resolved);
              }
              seenCopies.set(resolved, { list: components, index, supported: true });
            }
            for (const candidateAncestor of candidateAncestors ?? []) {
              taintedCandidatePaths.add(candidateAncestor);
            }
            if (repeat) {
              (repeatIndexes ??= new Set()).add(index);
            }
            const entryPath = `${path}.${index}`;
            if (prunedCandidatePaths.has(entryPath)) {
              prunedIndexes.push(index);
            } else if (!recorded.has(index) && !recordedOwnerRole && !repeat) {
              (candidateIndexesInList ??= new Set()).add(index);
              const { canonical, copyOrigin, originParent, originParents, emittedKey } =
                originSlotInfo(component);
              const assertionKey = occurrenceAssertionKey(component, childContext);
              const candidate: NestedCopyCandidate = {
                canonical,
                assertionKey,
                entryPath,
                setPath: path,
                index,
                resolved: false,
                // Origin-matched support, as at the root: only
                // when this aggregation emitted copies of the
                // identity from more than one originating
                // occurrence does the originating group settle
                // this candidate alone, and only under the
                // assertion the copies were emitted under: a
                // wrapper assertion the emitted copies never
                // carried must not borrow multiplicity counted
                // under another assertion.
                ...(originParent !== undefined &&
                assertionKey === emittedKey &&
                originParents?.has(originParent)
                  ? {
                      originParent,
                      originChildIndex: copyOrigin?.childIndex,
                      originParentRank: copyOrigin?.parentRank,
                      originParents,
                      originRecord: copyOrigin,
                    }
                  : {}),
              };
              candidates.push(candidate);
              if (!seen || seen.supported !== true) {
                // This occurrence is pending under the
                // unsupported first claim; a later supported
                // transfer from that claim's list and index
                // revokes it above.
                // The registration is keyed by the resolved
                // entry and its claim is that entry's first
                // unsupported claim, which seenCopies keeps
                // until a transfer deletes the registration:
                // a later pending candidate of the same entry
                // therefore always holds the same claim.
                const claim = seen ?? { list: components, index };
                const pending = pendingCandidatesByClaim.get(resolved);
                if (pending) {
                  pending.candidates.push(candidate);
                } else {
                  pendingCandidatesByClaim.set(resolved, {
                    list: claim.list,
                    index: claim.index,
                    candidates: [candidate],
                  });
                }
              }
            }
          }
        });
        nested[path] = [
          ...new Set([
            ...copyEntryIndexes.filter((index) => !repeatIndexes?.has(index)),
            ...multiSupportedIndexes,
            ...(recordedOwnerRoleIndexes ?? []),
            ...prunedIndexes,
          ]),
        ];
        for (const index of nested[path]) {
          const component = components[index];
          if (component && typeof component === 'object') {
            addExternalOriginSlot(component, occurrenceAssertionKey(component, childContext));
          }
        }
        recordedCopies = nested[path].length > 0 ? new Set(nested[path]) : undefined;
      }
      for (let index = components.length - 1; index >= 0; index--) {
        if (recordedCopies?.has(index)) {
          continue;
        }
        // Exact negation of the pop-time prune below: a child
        // that cannot record and is not forced expands nothing,
        // so pushing its frame only to discard it is waste in
        // wide lists.
        if (!force && !repeatIndexes?.has(index) && !hasRecordable.has(components[index])) {
          continue;
        }
        stack.push({
          node: components[index],
          path: `${path}.${index}`,
          force: force || (repeatIndexes?.has(index) ?? false),
          candidateAncestors: candidateIndexesInList?.has(index)
            ? [...(candidateAncestors ?? []), `${path}.${index}`]
            : candidateAncestors,
          inheritedContext: childContext,
        });
      }
    }
    resolveNestedCopyCandidates(
      scoringComponents,
      rootCopyEntryIndexes,
      candidates,
      resolveIdentity,
      nested,
      savedCopyOriginals,
      resolveLineage,
      externalOriginSlots,
      receivedOwners,
    );
    const resolvedTainted = candidates.filter(
      (candidate) =>
        candidate.resolved &&
        taintedCandidatePaths.has(candidate.entryPath) &&
        !prunedCandidatePaths.has(candidate.entryPath),
    );
    if (resolvedTainted.length > 0) {
      for (const candidate of resolvedTainted) {
        prunedCandidatePaths.add(candidate.entryPath);
      }
      continue;
    }
    for (const candidate of candidates) {
      if (candidate.resolved) {
        nested[candidate.setPath].push(candidate.index);
      }
    }
    // A standalone copy in a fresh list beside a whole-list
    // repeat is a genuine addition, as at the root: the copy
    // role is already used inside the repeat, so reconciling
    // only root claims would discard both occurrences.
    const ownerAt = (path: string): GradingResult | undefined => {
      let owner: GradingResult | undefined;
      for (const part of path.split('.')) {
        const index = Number(part);
        if (!Number.isInteger(index) || index < 0) {
          return undefined;
        }
        owner = owner === undefined ? scoringComponents[index] : owner.componentResults?.[index];
        if (!owner || typeof owner !== 'object') {
          return undefined;
        }
      }
      return owner;
    };
    const skippedInRepeats = new Set<GradingResult>();
    for (const [path, indexes] of Object.entries(nested)) {
      const owner = ownerAt(path);
      if (
        owner &&
        Array.isArray(owner.componentResults) &&
        isWholeListRepeatCached(owner.componentResults)
      ) {
        for (const index of indexes) {
          const entry = owner.componentResults[index];
          if (entry && typeof entry === 'object') {
            skippedInRepeats.add(resolveIdentity(entry));
          }
        }
      }
    }
    if (skippedInRepeats.size > 0) {
      for (const [path, indexes] of Object.entries(nested)) {
        const owner = ownerAt(path);
        if (
          owner &&
          Array.isArray(owner.componentResults) &&
          !isWholeListRepeatCached(owner.componentResults)
        ) {
          nested[path] = indexes.filter((index) => {
            const entry = owner.componentResults![index];
            return (
              !entry || typeof entry !== 'object' || !skippedInRepeats.has(resolveIdentity(entry))
            );
          });
        }
      }
    }
    for (const indexes of Object.values(nested)) {
      indexes.sort((a, b) => a - b);
    }
    return nested;
  }
}

// Root copy indexes predicted by one dependency queue over
// the root and nested candidates together, or undefined when
// the tree carries a feature the queue does not model. The
// round loop below settles an alternating root and nested
// chain one root decision per round and recomputes the
// nested roles over the whole tree each time, which is
// quadratic in the chain length for provenance bookkeeping
// alone. Where every copy is a fresh emitted copy with a
// distinct canonical identity, no copy sits inside another
// copy, no entry repeats, and no recorded roles, saved
// copies, whole list repeats, or assert set lists are in
// play, a candidate is skipped exactly while a supporting
// occurrence survives under no skipped candidate, at the
// root and nested alike: the same dependency reading each
// resolver applies with the other set held fixed. The queue
// therefore settles both sets in one pass. The caller still
// verifies the prediction with one ordinary round and falls
// back to the round loop when it does not hold, so a shape
// this reading misses keeps the exact round semantics.
function hasRecordedRoleMetadata(node: GradingResult): boolean {
  const metadata = node.metadata;
  return (
    metadata?.componentResultsCopyEntries !== undefined ||
    metadata?.componentResultsNestedCopyEntries !== undefined ||
    metadata?.componentResultCopyProvenance !== undefined ||
    metadata?.promotedComponentResult === true ||
    metadata?.assertionSet != null
  );
}

// One queued candidate for a fresh copy entry, or undefined
// when its canonical identity already stands as a candidate:
// two copies of one evaluation need the origin allocation the
// queue does not model.
function queuedCandidateFor(
  node: GradingResult,
  path: string,
  setPath: string,
  index: number,
  inheritedContext: InheritedAssertionContext | undefined,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  emittedCopyOrigins: EmittedCopyOrigins | undefined,
  originSlotCaches: OriginSlotCaches,
  seenCanonicals: Set<GradingResult>,
): NestedCopyCandidate | undefined {
  const assertionKey = occurrenceAssertionKey(node, inheritedContext);
  const { canonical, copyOrigin, originParent, originParents, emittedKey } = originSlotInfoFor(
    node,
    resolveIdentity,
    savedCopyOriginals,
    emittedCopyOrigins,
    originSlotCaches,
    false,
    true,
  );
  if (seenCanonicals.has(canonical)) {
    return undefined;
  }
  seenCanonicals.add(canonical);
  const originMatched =
    originParent !== undefined && assertionKey === emittedKey && originParents?.has(originParent);
  return {
    canonical,
    assertionKey,
    entryPath: path,
    setPath,
    index,
    resolved: false,
    ...(originMatched
      ? {
          originParent,
          originChildIndex: copyOrigin?.childIndex,
          originParentRank: copyOrigin?.parentRank,
          originParents,
          originRecord: copyOrigin,
        }
      : {}),
  };
}

// The root and nested copy candidates of a plain tree, in
// walk order with the root candidates named by position, or
// undefined when the tree carries a feature the dependency
// queue does not model.
function collectQueuedCandidates(
  scoringComponents: GradingResult[],
  isRootCopyEntry: (entry: GradingResult) => boolean,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  emittedCopyOrigins: EmittedCopyOrigins | undefined,
): { candidates: NestedCopyCandidate[]; rootCandidateIndexes: number[] } | undefined {
  const candidates: NestedCopyCandidate[] = [];
  const rootCandidateIndexes: number[] = [];
  const seenNodes = new Set<GradingResult>();
  const seenCanonicals = new Set<GradingResult>();
  const originSlotCaches: OriginSlotCaches = {
    matchingSlots: new Map(),
    recordedCopySlots: new Map(),
  };
  const isWholeListRepeatCached = wholeListRepeatValidator();
  if (isWholeListRepeatCached(scoringComponents)) {
    return undefined;
  }
  const stack: {
    node: GradingResult;
    path: string;
    setPath: string;
    index: number;
    underCopy: boolean;
    inheritedContext?: InheritedAssertionContext;
  }[] = [];
  for (let index = scoringComponents.length - 1; index >= 0; index--) {
    stack.push({
      node: scoringComponents[index],
      path: `${index}`,
      setPath: '',
      index,
      underCopy: false,
    });
  }
  while (stack.length > 0) {
    const { node, path, setPath, index, underCopy, inheritedContext } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    if (seenNodes.has(node) || hasRecordedRoleMetadata(node)) {
      return undefined;
    }
    seenNodes.add(node);
    const resolved = resolveIdentity(node);
    if (isSavedCopyEntry(resolved, savedCopyOriginals)) {
      return undefined;
    }
    const copyEntry = flattenedCopyOriginals.has(resolved);
    const rootCandidate = setPath === '' && isRootCopyEntry(resolved);
    if ((rootCandidate && !copyEntry) || (copyEntry && setPath === '' && !rootCandidate)) {
      return undefined;
    }
    if (copyEntry) {
      if (underCopy) {
        return undefined;
      }
      const candidate = queuedCandidateFor(
        node,
        path,
        setPath,
        index,
        inheritedContext,
        resolveIdentity,
        savedCopyOriginals,
        emittedCopyOrigins,
        originSlotCaches,
        seenCanonicals,
      );
      if (!candidate) {
        return undefined;
      }
      if (rootCandidate) {
        rootCandidateIndexes.push(candidates.length);
      }
      candidates.push(candidate);
    }
    if (Array.isArray(node.componentResults)) {
      if (isWholeListRepeatCached(node.componentResults)) {
        return undefined;
      }
      const childContext = childAssertionContext(node, inheritedContext);
      for (let childIndex = node.componentResults.length - 1; childIndex >= 0; childIndex--) {
        stack.push({
          node: node.componentResults[childIndex],
          path: `${path}.${childIndex}`,
          setPath: path,
          index: childIndex,
          underCopy: underCopy || copyEntry,
          inheritedContext: childContext,
        });
      }
    }
  }
  return { candidates, rootCandidateIndexes };
}

function queuedRootCopyPrediction(
  scoringComponents: GradingResult[],
  isRootCopyEntry: (entry: GradingResult) => boolean,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  emittedCopyOrigins: EmittedCopyOrigins | undefined,
  resolveLineage: ResolveIdentity,
): number[] | undefined {
  const collected = collectQueuedCandidates(
    scoringComponents,
    isRootCopyEntry,
    resolveIdentity,
    savedCopyOriginals,
    emittedCopyOrigins,
  );
  if (!collected) {
    return undefined;
  }
  const { candidates, rootCandidateIndexes } = collected;
  if (candidates.length < 32 || rootCandidateIndexes.length === 0) {
    return undefined;
  }
  const occurrences = candidateOccurrenceAncestors(
    scoringComponents,
    undefined,
    new Map(),
    candidates,
    resolveIdentity,
    savedCopyOriginals,
    resolveLineage,
    [],
  );
  const skipped = settleCandidateDecisions(occurrences);
  return rootCandidateIndexes
    .filter((index) => skipped[index] === true)
    .map((index) => candidates[index].index)
    .sort((a, b) => a - b);
}

// The entry holding the list a nested index path names, with
// the assertion context above it, or undefined when the path
// does not resolve or an ancestor on it is itself skipped.
function nestedOwnerContext(
  scoringComponents: GradingResult[],
  parts: number[],
  nestedSkippedPaths: Set<string>,
): { owner: GradingResult; ownerContext: InheritedAssertionContext | undefined } | undefined {
  let owner: GradingResult | undefined;
  let inheritedContext: InheritedAssertionContext | undefined;
  for (let depth = 0; depth < parts.length; depth++) {
    if (depth > 0 && nestedSkippedPaths.has(parts.slice(0, depth + 1).join('.'))) {
      return undefined;
    }
    owner = depth === 0 ? scoringComponents[parts[0]] : owner?.componentResults?.[parts[depth]];
    if (!owner || typeof owner !== 'object') {
      return undefined;
    }
    if (depth < parts.length - 1) {
      inheritedContext = childAssertionContext(owner, inheritedContext);
    }
  }
  if (!owner) {
    return undefined;
  }
  return { owner, ownerContext: assertionContext(owner, inheritedContext) };
}

// Origin slots nested copies already settled skipped consumed,
// shared with the root revision so one retained group
// occurrence settles one copy across the nested and root
// resolvers together. Each nested skipped slot is recorded by
// its path, not by an occurrence walk: that walk dedupes a
// shared subtree after its first genuine occurrence, so a
// wrapper placed twice would record its skipped copy once and
// the root revision would spend one genuine occurrence twice.
// A slot under a skipped ancestor consumed nothing, so those
// paths record no slot.
function nestedConsumedOriginSlotsFor(
  scoringComponents: GradingResult[],
  rootSkipped: Set<number>,
  nestedEntries: Record<string, number[]>,
  nestedSkippedPaths: Set<string>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult>,
  emittedCopyOrigins: EmittedCopyOrigins | undefined,
): ExternalOriginSlot[] {
  const collected: { path: string; slot: ExternalOriginSlot }[] = [];
  const originSlotCaches: OriginSlotCaches = {
    matchingSlots: new Map(),
    recordedCopySlots: new Map(),
  };
  for (const [path, indexes] of Object.entries(nestedEntries)) {
    const parts = path.split('.').map(Number);
    if (rootSkipped.has(parts[0])) {
      continue;
    }
    const ownerAt = nestedOwnerContext(scoringComponents, parts, nestedSkippedPaths);
    if (!ownerAt) {
      continue;
    }
    const { owner, ownerContext } = ownerAt;
    for (const index of indexes) {
      const node = owner.componentResults?.[index];
      if (!node || typeof node !== 'object') {
        continue;
      }
      const assertionKey = occurrenceAssertionKey(node, ownerContext);
      const { canonical, copyOrigin, originParent, originParents, emittedKey } = originSlotInfoFor(
        node,
        resolveIdentity,
        savedCopyOriginals,
        emittedCopyOrigins,
        originSlotCaches,
      );
      if (
        originParent !== undefined &&
        copyOrigin !== undefined &&
        assertionKey === emittedKey &&
        originParents?.has(originParent)
      ) {
        collected.push({
          path,
          slot: {
            canonical,
            assertionKey,
            originParent,
            originChildIndex: copyOrigin.childIndex,
            originRecord: copyOrigin,
          },
        });
      }
    }
  }
  // The same copy role re-emitted at each aggregation level
  // records a nested skip at every level: a live copy beside
  // a serialized group, the copy of that copy beside the
  // aggregate holding it, and so on. When the ancestor lists
  // together re-emit every copy role of the descendant list,
  // that is the standard flattening of the aggregate, and
  // the one genuine occurrence under the group settles each
  // role once: recording a consumed slot per level spent the
  // occurrence several times over and read the root copy of
  // the same role genuine again when every sibling group had
  // been serialized. The re-emission can be split across
  // levels, a middle aggregate retaining only the first
  // group's copy and an outer scorer returning only the
  // second group's copy beside it, so completeness is read
  // over the union of the ancestor lists, not one list. A
  // retention whose ancestor lists together still miss a
  // descendant role is a scorer returning those copies
  // again, so its slots still compete separately, as do
  // distinct originating occurrences, which carry distinct
  // role records. A rebased record is a fresh object naming
  // the same role, so roles key on the role record.
  const roleIds = new Map<
    FlattenedCopyOrigin,
    Map<GradingResult, Map<GradingResult, Map<string, number>>>
  >();
  let nextRoleId = 0;
  const roleIdFor = (slot: ExternalOriginSlot): number => {
    const roleRecord = originRoleRecord(slot.originRecord!);
    let byCanonical = roleIds.get(roleRecord);
    if (!byCanonical) {
      byCanonical = new Map();
      roleIds.set(roleRecord, byCanonical);
    }
    let byOrigin = byCanonical.get(slot.canonical);
    if (!byOrigin) {
      byOrigin = new Map();
      byCanonical.set(slot.canonical, byOrigin);
    }
    let byAssertion = byOrigin.get(slot.originParent);
    if (!byAssertion) {
      byAssertion = new Map();
      byOrigin.set(slot.originParent, byAssertion);
    }
    let roleId = byAssertion.get(slot.assertionKey);
    if (roleId === undefined) {
      roleId = nextRoleId++;
      byAssertion.set(slot.assertionKey, roleId);
    }
    return roleId;
  };
  const rolesByPath = new Map<string, Set<number>>();
  for (const { path, slot } of collected) {
    let roles = rolesByPath.get(path);
    if (!roles) {
      roles = new Set();
      rolesByPath.set(path, roles);
    }
    roles.add(roleIdFor(slot));
  }
  // Roles the ancestor lists of each path re-emit between
  // them, built once per path: rescanning every ancestor
  // list per collected slot is quadratic in the slot count
  // on a deep split-complete chain.
  const ancestorRolesByPath = new Map<string, Set<number>>();
  for (const path of rolesByPath.keys()) {
    const ancestorRoles = new Set<number>();
    // Strict-prefix lookup instead of comparing every path
    // against every other: sibling buckets can never be
    // ancestors, and rescanning them made shallow results
    // quadratic.
    const segments = path.split('.');
    for (let length = 1; length < segments.length; length++) {
      const roles = rolesByPath.get(segments.slice(0, length).join('.'));
      if (roles) {
        for (const role of roles) {
          ancestorRoles.add(role);
        }
      }
    }
    ancestorRolesByPath.set(path, ancestorRoles);
  }
  const completeByPath = new Map<string, boolean>();
  for (const [path, descendantRoles] of rolesByPath) {
    const ancestorRoles = ancestorRolesByPath.get(path)!;
    completeByPath.set(
      path,
      [...descendantRoles].every((role) => ancestorRoles.has(role)),
    );
  }
  return collected
    .filter(
      ({ path, slot }) =>
        !(completeByPath.get(path) && ancestorRolesByPath.get(path)!.has(roleIdFor(slot))),
    )
    .map(({ slot }) => slot);
}

// Entries occurring only inside skipped subtrees, nested or
// root, hold no supporting occurrence for a root copy. An entry
// also reached outside those subtrees still supports through
// that path.
function excludedEntriesFor(
  scoringComponents: GradingResult[],
  rootSkipped: Set<number>,
  nestedSkippedPaths: Set<string>,
  resolveIdentity: ResolveIdentity,
): Set<GradingResult> {
  const genuineEntries = new Set<GradingResult>();
  const excludedEntries = new Set<GradingResult>();
  const visited = new Map<GradingResult, boolean>();
  const stack: { node: GradingResult; path: string; excluded: boolean }[] = [];
  for (let index = scoringComponents.length - 1; index >= 0; index--) {
    stack.push({
      node: scoringComponents[index],
      path: `${index}`,
      excluded: rootSkipped.has(index),
    });
  }
  while (stack.length > 0) {
    const { node, path, excluded } = stack.pop()!;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const priorExcluded = visited.get(node);
    if (priorExcluded !== undefined && (priorExcluded === false || excluded)) {
      continue;
    }
    visited.set(node, excluded);
    const resolved = resolveIdentity(node);
    if (excluded) {
      excludedEntries.add(resolved);
    } else {
      genuineEntries.add(resolved);
    }
    if (Array.isArray(node.componentResults)) {
      for (let index = node.componentResults.length - 1; index >= 0; index--) {
        const childPath = `${path}.${index}`;
        stack.push({
          node: node.componentResults[index],
          path: childPath,
          excluded: excluded || nestedSkippedPaths.has(childPath),
        });
      }
    }
  }
  for (const entry of genuineEntries) {
    excludedEntries.delete(entry);
  }
  return excludedEntries;
}

// Root and nested copy decisions against the same final tree. The
// root lookup alone treats an occurrence beneath a nested copy as
// genuine support, but summaries skip that nested copy with its
// whole subtree, so a root copy supported only there is the
// surviving occurrence and counts. Recompute the root roles with
// nested-skipped and root-skipped subtrees excluded, then the
// nested roles under the revised root roles, until neither
// changes. Excluding a root-skipped subtree matters as much as a
// nested one: an entry reached only through a skipped root copy
// is skipped with it, and counting that path as genuine support
// revives the root set the previous round replaced, so the two
// sets alternate forever. The revision is not monotone in
// general, so a repeated root set ends the loop instead of
// cycling: only copies skipped in every state of the cycle stay
// skipped, and the rest count, the same conservative reading an
// undecided cycle gets in resolveCopyDecisions. Root sets are
// finite, so the loop always terminates.
function resolveCopyRoles(
  scoringComponents: GradingResult[],
  isRootCopyEntry: (entry: GradingResult) => boolean,
  changedListOwners: Set<GradingResult>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
  receivedOwners: Set<GradingResult> = new Set(),
  receivedLists?: Map<GradingResult, GradingResult[] | undefined>,
  emittedCopyOrigins?: EmittedCopyOrigins,
  resolveLineage: ResolveIdentity = identityResolve,
): { copyEntryIndexes: number[]; nestedCopyEntries: Record<string, number[]> } {
  // A copy already skipped inside a marked whole-list repeat has
  // used its copy role in that list, so the same copy standing
  // alone at the root is a genuine addition beside the repeats,
  // not a further redundant occurrence summaries may also skip.
  // Without this, two wrappers around the received list plus the
  // flattened copy at the root skip all three occurrences.
  const isWholeListRepeatCached = wholeListRepeatValidator();
  // An entry a received list recorded as genuine keeps that role
  // when a scorer lifts it into the root list, the same
  // protection the nested resolver gives a reparented entry:
  // the orphan a scorer retained beside a wrapper holding its
  // original settled genuine in that list, and recognizing it
  // as a root copy against the original suppressed it a second
  // time, where reloading the aggregate first counted it. A
  // fresh emitted copy of the orphan is a different entry with
  // its own recorded role and stays a root candidate, and an
  // entry any received list recorded as skipped is already
  // excluded from the genuine set. The nested map roles are
  // resolved once here and shared with every nested recording
  // below, which reads the same returned tree.
  const nestedMap = nestedMapRoles(scoringComponents, changedListOwners, resolveIdentity);
  const receivedGenuine = receivedGenuineCopyEntries(
    receivedLists,
    nestedMap.recordedIndexes,
    resolveIdentity,
  );
  const isRootCopyCandidate = (entry: GradingResult): boolean =>
    isRootCopyEntry(entry) && !receivedGenuine.has(entry);
  // The entry holding the list a nested index path names,
  // or undefined when a segment is not a valid index or
  // the path no longer resolves.
  const ownerAtPath = (path: string): GradingResult | undefined => {
    let owner: GradingResult | undefined;
    for (const part of path.split('.')) {
      const index = Number(part);
      if (!Number.isInteger(index) || index < 0) {
        return undefined;
      }
      owner = owner === undefined ? scoringComponents[index] : owner.componentResults?.[index];
      if (!owner || typeof owner !== 'object') {
        return undefined;
      }
    }
    return owner;
  };
  const reconcileRootClaims = (
    rootIndexes: number[],
    nested: Record<string, number[]>,
  ): number[] => {
    const skippedInRepeats = new Set<GradingResult>();
    for (const [path, indexes] of Object.entries(nested)) {
      const owner = ownerAtPath(path);
      if (
        owner &&
        typeof owner === 'object' &&
        Array.isArray(owner.componentResults) &&
        isWholeListRepeatCached(owner.componentResults)
      ) {
        for (const index of indexes) {
          const entry = owner.componentResults[index];
          if (entry && typeof entry === 'object') {
            skippedInRepeats.add(resolveIdentity(entry));
          }
        }
      }
    }
    if (skippedInRepeats.size === 0) {
      return rootIndexes;
    }
    return rootIndexes.filter(
      (index) => !skippedInRepeats.has(resolveIdentity(scoringComponents[index])),
    );
  };
  let copyEntryIndexes = retainedCopyEntryIndexes(
    scoringComponents,
    isRootCopyCandidate,
    resolveIdentity,
    new Set(),
    savedCopyOriginals,
    emittedCopyOrigins,
  );
  let nestedCopyEntries = nestedCopyEntryIndexes(
    scoringComponents,
    copyEntryIndexes,
    changedListOwners,
    resolveIdentity,
    savedCopyOriginals,
    receivedOwners,
    receivedLists,
    emittedCopyOrigins,
    resolveLineage,
    nestedMap,
  );
  const reconciled = reconcileRootClaims(copyEntryIndexes, nestedCopyEntries);
  if (reconciled.length !== copyEntryIndexes.length) {
    copyEntryIndexes = reconciled;
    nestedCopyEntries = nestedCopyEntryIndexes(
      scoringComponents,
      copyEntryIndexes,
      changedListOwners,
      resolveIdentity,
      savedCopyOriginals,
      receivedOwners,
      receivedLists,
      emittedCopyOrigins,
      resolveLineage,
      nestedMap,
    );
  }
  // One ordinary round: the root roles revised against the
  // nested roles settled under them. The queue prediction
  // above is verified through this same round, so a verified
  // prediction is a fixpoint of the exact round semantics.
  const reviseRootIndexes = (
    rootIndexes: number[],
    nestedEntries: Record<string, number[]>,
  ): number[] => {
    const nestedSkippedPaths = new Set<string>();
    for (const [path, indexes] of Object.entries(nestedEntries)) {
      for (const index of indexes) {
        nestedSkippedPaths.add(`${path}.${index}`);
      }
    }
    const rootSkipped = new Set(rootIndexes);
    const nestedConsumedOriginSlots = nestedConsumedOriginSlotsFor(
      scoringComponents,
      rootSkipped,
      nestedEntries,
      nestedSkippedPaths,
      resolveIdentity,
      savedCopyOriginals,
      emittedCopyOrigins,
    );
    const excludedEntries = excludedEntriesFor(
      scoringComponents,
      rootSkipped,
      nestedSkippedPaths,
      resolveIdentity,
    );
    return reconcileRootClaims(
      retainedCopyEntryIndexes(
        scoringComponents,
        isRootCopyCandidate,
        resolveIdentity,
        excludedEntries,
        savedCopyOriginals,
        emittedCopyOrigins,
        nestedConsumedOriginSlots,
      ),
      nestedEntries,
    );
  };
  const nestedHasSkipped = (nestedEntries: Record<string, number[]>): boolean =>
    Object.values(nestedEntries).some((indexes) => indexes.length > 0);
  // With no root copy candidate at all, the root set is empty
  // and no revision round can change it: the queue prediction
  // and the revision loop below only ever move root indexes.
  // Skipping them saves several full-tree walks when a scorer
  // wraps every emitted copy beneath fresh wrappers, leaving
  // only nested candidates to settle.
  const hasRootCandidates = scoringComponents.some(
    (component) =>
      component && typeof component === 'object' && isRootCopyCandidate(resolveIdentity(component)),
  );
  // Settle root and nested decisions through the shared
  // dependency queue where the tree is plain enough for it,
  // verified by one ordinary round; any other shape, or a
  // prediction the round does not confirm, keeps the round
  // loop below exactly as it was.
  let queueSettled = false;
  if (hasRootCandidates && nestedHasSkipped(nestedCopyEntries)) {
    const predicted = queuedRootCopyPrediction(
      scoringComponents,
      isRootCopyCandidate,
      resolveIdentity,
      savedCopyOriginals,
      emittedCopyOrigins,
      resolveLineage,
    );
    if (predicted !== undefined) {
      const predictedNested = nestedCopyEntryIndexes(
        scoringComponents,
        predicted,
        changedListOwners,
        resolveIdentity,
        savedCopyOriginals,
        receivedOwners,
        receivedLists,
        emittedCopyOrigins,
        resolveLineage,
        nestedMap,
      );
      const revised = reviseRootIndexes(predicted, predictedNested);
      if (
        revised.length === predicted.length &&
        revised.every((index, position) => index === predicted[position])
      ) {
        copyEntryIndexes = predicted;
        nestedCopyEntries = predictedNested;
        queueSettled = true;
      }
    }
  }
  const seenRootStates: number[][] = [copyEntryIndexes];
  for (;;) {
    if (!hasRootCandidates || queueSettled || !nestedHasSkipped(nestedCopyEntries)) {
      break;
    }
    const revised = reviseRootIndexes(copyEntryIndexes, nestedCopyEntries);
    if (
      revised.length === copyEntryIndexes.length &&
      revised.every((index, position) => index === copyEntryIndexes[position])
    ) {
      break;
    }
    // Root sets compare position by position: retainedCopyEntryIndexes
    // returns candidate indexes in ascending order, so equal sets
    // always arrive in the same order.
    const cycleStart = seenRootStates.findIndex(
      (state) =>
        state.length === revised.length &&
        state.every((index, position) => index === revised[position]),
    );
    if (cycleStart >= 0) {
      // The revision returned to a root set already visited, so
      // further rounds would cycle through the same states. Keep
      // only the copies every state of the cycle skips and record
      // the nested roles under that settled root set.
      const cycleStates = seenRootStates.slice(cycleStart);
      copyEntryIndexes = cycleStates[0].filter((index) =>
        cycleStates.every((state) => state.includes(index)),
      );
      nestedCopyEntries = nestedCopyEntryIndexes(
        scoringComponents,
        copyEntryIndexes,
        changedListOwners,
        resolveIdentity,
        savedCopyOriginals,
        receivedOwners,
        receivedLists,
        emittedCopyOrigins,
        resolveLineage,
        nestedMap,
      );
      break;
    }
    seenRootStates.push(revised);
    copyEntryIndexes = revised;
    nestedCopyEntries = nestedCopyEntryIndexes(
      scoringComponents,
      copyEntryIndexes,
      changedListOwners,
      resolveIdentity,
      savedCopyOriginals,
      receivedOwners,
      receivedLists,
      emittedCopyOrigins,
      resolveLineage,
      nestedMap,
    );
  }
  const returnedTree: ReturnedTreeCorrespondence = {
    roots: scoringComponents,
    recordedPaths: new Set([
      ...copyEntryIndexes.map((index) => `${index}`),
      ...Object.entries(nestedCopyEntries).flatMap(([path, indexes]) =>
        indexes.map((index) => `${path}.${index}`),
      ),
    ]),
  };
  stampRecordedOriginLineage(scoringComponents, copyEntryIndexes, resolveIdentity, returnedTree);
  for (const [path, indexes] of Object.entries(nestedCopyEntries)) {
    const owner = ownerAtPath(path);
    if (owner && Array.isArray(owner.componentResults)) {
      stampRecordedOriginLineage(owner.componentResults, indexes, resolveIdentity, returnedTree);
    }
  }
  return { copyEntryIndexes, nestedCopyEntries };
}

// Serializable provenance for the entries a scoring function receives.
// A Python scoring function gets context.componentResults as JSON and
// returns it as JSON, so the entries it hands back are clones and
// object identity alone reads the unchanged flattened list as a raw
// list of its own, counting flattened copies as independent
// assertions. Each reachable entry is therefore stamped with a
// one-call provenance id in its metadata before the scorer runs; a
// returned clone carrying an issued id resolves to the entry it came
// from, exactly as the identical object would. An id resolves for
// as many returned entries as the received tree held occurrences of
// that entry: serialization duplicates a descendant shared by a
// canonical group and its flattened alias, and whichever occurrence
// a reordered list reaches first, both are the received entry, not
// scorer additions. A retained stamped entry claims its allowance
// ahead of any clone, so a clone prepended to the retained list is
// the scorer addition, not a second copy. A returned entry beyond that count is a scorer
// duplicate and adds a genuine evaluation, as does an entry with no
// issued id. Concurrent aggregations can share a nested entry, so an
// entry carries every active call's stamp at once and each call
// removes only its own: no call overwrites or restores away another
// call's stamp while that call is still in flight. The stamps are
// stripped from every returned and retained entry before the result
// is stored, restoring any value the key held before, so provenance
// never reaches a stored result. Cleanup retires every issued id
// on every path, including a throw while stamping, while reading
// the returned tree, or while walking it to strip: a clone cleanup
// removes only this call's id from the clone metadata and never
// retires the id itself, because the stamped entry it came from
// may still carry another call's stamp, and the final sweep over
// the stamped entries retires each id exactly once.
const COMPONENT_RESULT_PROVENANCE_KEY = 'componentResultProvenance';

// Stamps currently active on an entry, across every aggregation in
// flight that received it, with the value the provenance key held
// before the first of them stamped it. Weak keys keep the registry
// from retaining results.
const activeProvenanceIds = new Set<string>();
const activeProvenanceStamps = new WeakMap<GradingResult, ActiveProvenanceStamp>();

interface ComponentProvenance {
  // Builds the clone resolution map from the tree the scorer left
  // behind and returns the identity resolver for it.
  // The verdict root is not a component-list occurrence, so it
  // claims no allowance: a serialized verdict clone holding a
  // filtered list that still contains the selected component
  // must leave that component clone its allowance, or the
  // retained occurrence reads as raw and no promoted path is
  // recorded. The same object also standing in a component list
  // is an occurrence there and claims as usual.
  resolverFor(roots: GradingResult[], verdictRoot?: GradingResult): ResolveIdentity;
  // Resolves the entry a scorer returned as its verdict, without
  // claiming any component-list allowance: the verdict is not an
  // additional list occurrence, so a serialized direct selection
  // resolves to the received entry even when the retained
  // original already claimed the sole allowance for its list
  // occurrence.
  resolveVerdict(entry: GradingResult): GradingResult;
  // The received entry a returned clone was stamped from,
  // without the occurrence allowance: a repeat past the
  // allowance is a genuine addition, but its lineage still
  // names the originating entry it repeats, which origin
  // support resolution needs independently of the allowance
  // that distinguishes retained occurrences from repeats.
  resolveLineage(entry: GradingResult): GradingResult;
  // Removes every stamp from the given trees and from the stamped
  // entries themselves.
  strip(roots: GradingResult[]): void;
}

// Occurrences of each entry in the received tree, propagated over
// the distinct-entry graph from the roots so a shared subtree is
// counted once however many lists reference it. Counts saturate: a
// returned tree holds finitely many entries, so an exact count past
// that size decides nothing. Entries in or below a reference cycle
// occur without bound; serialization rejects such a tree outright
// and identity resolves an in-process scorer, so no finite
// allowance is the honest count for them.
// A list holding one distinct child once is stored as that
// child itself, not a one-entry map: most lists in a wide
// tree are single-child groups, and a map per group is
// garbage-collection work with no verdict in it.
type ChildOccurrences = GradingResult | Map<GradingResult, number>;

// Takes ownership of the root occurrence counts map: it is
// filled in place and returned, and the caller reads only the
// returned map.
function receivedOccurrences(
  occurrences: Map<GradingResult, number>,
  childOccurrences: Map<GradingResult, ChildOccurrences>,
  entries: Map<GradingResult, unknown>,
): Map<GradingResult, number> {
  const parentCounts = new Map<GradingResult, number>();
  for (const children of childOccurrences.values()) {
    if (children instanceof Map) {
      for (const child of children.keys()) {
        parentCounts.set(child, (parentCounts.get(child) ?? 0) + 1);
      }
    } else {
      parentCounts.set(children, (parentCounts.get(children) ?? 0) + 1);
    }
  }
  const ready: GradingResult[] = [];
  for (const node of entries.keys()) {
    if (!parentCounts.has(node)) {
      ready.push(node);
    }
  }
  const settled = new Set<GradingResult>();
  const propagate = (child: GradingResult, perParent: number, count: number): void => {
    const added =
      count > Number.MAX_SAFE_INTEGER / perParent ? Number.MAX_SAFE_INTEGER : count * perParent;
    occurrences.set(
      child,
      Math.min(Number.MAX_SAFE_INTEGER, (occurrences.get(child) ?? 0) + added),
    );
    const remaining = (parentCounts.get(child) ?? 1) - 1;
    parentCounts.set(child, remaining);
    if (remaining === 0) {
      ready.push(child);
    }
  };
  while (ready.length > 0) {
    const node = ready.pop()!;
    settled.add(node);
    const count = occurrences.get(node) ?? 0;
    const children = childOccurrences.get(node);
    if (children instanceof Map) {
      for (const [child, perParent] of children) {
        propagate(child, perParent, count);
      }
    } else if (children !== undefined) {
      propagate(children, 1, count);
    }
  }
  if (settled.size < entries.size) {
    for (const node of entries.keys()) {
      if (!settled.has(node)) {
        occurrences.set(node, Number.MAX_SAFE_INTEGER);
      }
    }
  }
  return occurrences;
}

type ProvenanceOriginal = {
  hadMetadata: boolean;
  hadKey: boolean;
  originalValue: unknown;
  // Stamp ids another in-flight call had placed in the value this
  // entry inherited, so restoring a mixed genuine value does not
  // resurrect a stamp that has since retired.
  inheritedIds: string[];
};

type ActiveProvenanceStamp = ProvenanceOriginal & {
  ids: Set<string>;
};

function provenanceIdsInValue(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

// Only a plain metadata object can carry a stamp without changing
// shape: spreading an array, a function, or a class instance into a
// plain object would hand the scorer a different container than the
// grader returned. Such entries stay unstamped, exactly like
// primitive metadata; identity still resolves them for an
// in-process scorer, and a serialized clone reads as the scorer's
// own entry.
function hasStampableMetadata(node: GradingResult): boolean {
  if (node.metadata === undefined) {
    return true;
  }
  if (node.metadata === null) {
    // Explicit null metadata is a sentinel a scoring function can
    // rely on: stamping it would hand the scorer an object where
    // the grader returned null, and cleanup would then delete the
    // property. It stays unstamped, like array and primitive
    // metadata, so its observable value is preserved.
    return false;
  }
  if (typeof node.metadata !== 'object' || Array.isArray(node.metadata)) {
    return false;
  }
  // A grader can build its result in another realm, for example
  // with vm.runInNewContext, so plain metadata there carries that
  // realm Object prototype. Class instances and built in
  // containers inherit from a prototype that has one of its own.
  if (Symbol.toStringTag in node.metadata) {
    return false;
  }
  const prototype = Object.getPrototypeOf(node.metadata);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function setProvenanceStampValue(node: GradingResult, ids: Set<string>, addedId: string): void {
  node.metadata = {
    ...node.metadata,
    // The just-added id is the sole stamp in the common
    // case; spreading the set to read it back allocates an
    // array per stamped entry in a wide tree.
    [COMPONENT_RESULT_PROVENANCE_KEY]: ids.size === 1 ? addedId : [...ids],
  };
}

// The value the provenance key held before stamping. A fresh copy of
// an entry another in-flight call already stamped inherits that stamp
// through the shared metadata object; it is not a pre-stamp value to
// restore later.
function captureProvenanceOriginal(node: GradingResult): ActiveProvenanceStamp {
  const hadMetadata = node.metadata != null;
  const present = hadMetadata && COMPONENT_RESULT_PROVENANCE_KEY in node.metadata!;
  const presentValue = present ? node.metadata![COMPONENT_RESULT_PROVENANCE_KEY] : undefined;
  const inheritedIds = provenanceIdsInValue(presentValue).filter((entry) =>
    activeProvenanceIds.has(entry),
  );
  const onlyInherited =
    inheritedIds.length > 0 &&
    (typeof presentValue === 'string' ||
      (Array.isArray(presentValue) && inheritedIds.length === presentValue.length));
  const hadKey = present && !onlyInherited;
  return {
    hadMetadata,
    hadKey,
    originalValue: hadKey ? presentValue : undefined,
    inheritedIds,
    ids: new Set(),
  };
}

// The stamp ids a metadata value carries, or none when reading the
// metadata itself throws: cleanup must still retire the issued ids
// even when one entry cannot be read.
function provenanceValueIds(node: GradingResult): { ids: string[]; wasArray: boolean } {
  try {
    const value = node?.metadata?.[COMPONENT_RESULT_PROVENANCE_KEY];
    return { ids: provenanceIdsInValue(value), wasArray: Array.isArray(value) };
  } catch {
    return { ids: [], wasArray: false };
  }
}

// Writes the provenance key on an entry: the given value, or no key
// at all when desired is undefined, dropping a metadata object the
// stamp itself created once it is empty again. The metadata object
// is rewritten in place first, so a shallow clone sharing it is
// cleaned with the entry; a frozen metadata object falls back to
// replacing the entry metadata, and an entry that allows neither
// keeps its stamp, whose id is meaningless outside this call.
function applyProvenanceValue(
  node: GradingResult,
  desired: { value: unknown } | undefined,
  original: ProvenanceOriginal,
): void {
  let metadata: GradingResult['metadata'];
  try {
    metadata = node.metadata;
  } catch {
    return;
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return;
  }
  try {
    if (desired) {
      metadata[COMPONENT_RESULT_PROVENANCE_KEY] = desired.value;
    } else {
      delete metadata[COMPONENT_RESULT_PROVENANCE_KEY];
      if (!original.hadMetadata) {
        let empty = true;
        for (const key in metadata) {
          if (Object.prototype.hasOwnProperty.call(metadata, key)) {
            empty = false;
            break;
          }
        }
        if (empty) {
          delete node.metadata;
        }
      }
    }
    return;
  } catch {
    // Fall through to replacing the metadata object.
  }
  try {
    if (desired) {
      node.metadata = { ...metadata, [COMPONENT_RESULT_PROVENANCE_KEY]: desired.value };
    } else {
      const { [COMPONENT_RESULT_PROVENANCE_KEY]: _removed, ...rest } = metadata;
      if (Object.keys(rest).length === 0 && !original.hadMetadata) {
        delete node.metadata;
      } else {
        node.metadata = rest;
      }
    }
  } catch {
    // A frozen returned entry keeps its stamp; it cannot be
    // rewritten here, and the id is meaningless outside this call.
  }
}

// Restores the value the provenance key held before stamping, with
// any inherited stamp ids filtered out of a mixed genuine value so
// a retired stamp never reappears in a stored result.
function restoreProvenanceOriginalValue(node: GradingResult, original: ProvenanceOriginal): void {
  if (!original.hadKey) {
    applyProvenanceValue(node, undefined, original);
    return;
  }
  const value = original.originalValue;
  if (Array.isArray(value) && original.inheritedIds.length > 0) {
    const genuine = value.filter(
      (entry) => !(typeof entry === 'string' && original.inheritedIds.includes(entry)),
    );
    applyProvenanceValue(node, genuine.length > 0 ? { value: genuine } : undefined, original);
    return;
  }
  applyProvenanceValue(node, { value }, original);
}

function stampComponentProvenance(
  roots: GradingResult[],
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
): ComponentProvenance {
  const token =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const issued = new Map<string, GradingResult>();
  const stamped = new Map<GradingResult, ProvenanceOriginal & { id?: string }>();
  // Issued ids not yet retired. Every id leaves this set exactly
  // once, through retireStamp, on the stamped entry itself or in
  // the final sweep, so no path can leave an id registered as
  // still active after this call is done.
  const pending = new Set<string>();
  let stripCompleted = false;

  // Retires one issued id: removes it from the active registry and
  // from its stamped entry, leaving any other in-flight call stamp
  // on that entry in place, with the pre-stamp value returning when
  // the last stamp on the entry retires.
  function retireStamp(id: string): void {
    if (!pending.delete(id)) {
      return;
    }
    activeProvenanceIds.delete(id);
    const node = issued.get(id)!;
    const active = activeProvenanceStamps.get(node);
    if (active) {
      active.ids.delete(id);
      if (active.ids.size > 0) {
        applyProvenanceValue(
          node,
          { value: active.ids.size === 1 ? [...active.ids][0] : [...active.ids] },
          active,
        );
        return;
      }
      activeProvenanceStamps.delete(node);
      restoreProvenanceOriginalValue(node, active);
      return;
    }
    const original = stamped.get(node);
    if (original) {
      restoreProvenanceOriginalValue(node, original);
    }
  }

  function sweepPendingStamps(): void {
    for (const id of [...pending]) {
      try {
        retireStamp(id);
      } catch {
        pending.delete(id);
        activeProvenanceIds.delete(id);
      }
    }
  }

  const rootOccurrences = new Map<GradingResult, number>();
  for (const root of roots) {
    if (root && typeof root === 'object') {
      rootOccurrences.set(root, (rootOccurrences.get(root) ?? 0) + 1);
    }
  }
  const childOccurrences = new Map<GradingResult, ChildOccurrences>();
  let occurrences: Map<GradingResult, number>;
  try {
    const stack = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (!node || typeof node !== 'object' || stamped.has(node)) {
        continue;
      }
      const id = `${token}:${issued.size}`;
      let active: ActiveProvenanceStamp | undefined;
      try {
        if (!hasStampableMetadata(node)) {
          throw new TypeError('metadata container cannot carry a provenance stamp');
        }
        active = activeProvenanceStamps.get(node);
        if (!active) {
          active = captureProvenanceOriginal(node);
          activeProvenanceStamps.set(node, active);
        }
        active.ids.add(id);
        activeProvenanceIds.add(id);
        setProvenanceStampValue(node, active.ids, id);
        stamped.set(node, { ...active, id });
        issued.set(id, node);
        pending.add(id);
      } catch {
        if (active) {
          active.ids.delete(id);
          activeProvenanceIds.delete(id);
          // The stamp assignment is atomic, so a failed stamp left
          // the prior value in place and needs no restore. Only a
          // stamp that was written before a later step failed is
          // rewritten here, to the remaining stamps or the
          // pre-stamp value.
          if (provenanceValueIds(node).ids.includes(id)) {
            if (active.ids.size > 0) {
              applyProvenanceValue(
                node,
                { value: active.ids.size === 1 ? [...active.ids][0] : [...active.ids] },
                active,
              );
            } else {
              restoreProvenanceOriginalValue(node, active);
            }
          }
          if (active.ids.size === 0) {
            activeProvenanceStamps.delete(node);
          }
        }
        // A frozen entry cannot be stamped; identity still resolves it
        // for an in-process scorer, and a serialized clone of it reads
        // as the scorer's own entry.
        stamped.set(node, {
          hadMetadata: false,
          hadKey: false,
          originalValue: undefined,
          inheritedIds: [],
        });
      }
      if (Array.isArray(node.componentResults)) {
        let children: ChildOccurrences | undefined;
        for (const child of node.componentResults) {
          if (child && typeof child === 'object') {
            if (children === undefined) {
              children = child;
            } else if (children instanceof Map) {
              children.set(child, (children.get(child) ?? 0) + 1);
            } else {
              // A repeated sole child overwrites its count
              // of one with two in the same construction.
              children = new Map([
                [children, 1],
                [child, children === child ? 2 : 1],
              ]);
            }
          }
          stack.push(child);
        }
        if (children !== undefined) {
          childOccurrences.set(node, children);
        }
      }
    }
    occurrences = receivedOccurrences(rootOccurrences, childOccurrences, stamped);
  } catch (err) {
    // Stamping itself threw, for example reading a component list:
    // retire every stamp already placed before the error escapes,
    // so no entry keeps a stamp and no id stays registered active.
    stripCompleted = true;
    sweepPendingStamps();
    throw err;
  }

  function provenanceId(node: GradingResult): string | undefined {
    // Fast path for the common single-stamp string value:
    // building the id array on every identity resolution is
    // allocation churn in wide trees.
    const metadata = node.metadata as Record<string, unknown> | undefined;
    const value = metadata?.[COMPONENT_RESULT_PROVENANCE_KEY];
    if (typeof value === 'string') {
      return issued.has(value) ? value : undefined;
    }
    return provenanceValueIds(node).ids.find((id) => issued.has(id));
  }

  // A returned clone, or an entry this call could not stamp that
  // inherited a stamp through shared metadata, is cleaned through
  // the issued id it carries. Only this call's id leaves the clone
  // metadata value: the id itself is retired on the stamped entry
  // it came from, never here, because that entry may still carry
  // another in-flight call's stamp. Stamps placed on this exact
  // entry by other calls stay; an inherited
  // stamp from the original entry does not stay on the clone,
  // because the other call will not strip this clone and the
  // stored clone would keep it. When the clone shares the original
  // entry metadata object, the other call stamp stays in that
  // shared value until that call retires it on the original.
  function restoreCloneStamp(
    node: GradingResult,
    own: (ProvenanceOriginal & { id?: string }) | undefined,
  ): void {
    const { ids: valueIds, wasArray } = provenanceValueIds(node);
    const ourIds = valueIds.filter((id) => issued.has(id));
    if (ourIds.length === 0) {
      return;
    }
    const original = own ?? stamped.get(issued.get(ourIds[0])!);
    if (!original) {
      return;
    }
    const active = activeProvenanceStamps.get(node);
    let sharedMetadata = false;
    try {
      sharedMetadata = ourIds.some((id) => {
        const source = issued.get(id);
        return source?.metadata != null && source.metadata === node.metadata;
      });
    } catch {
      sharedMetadata = false;
    }
    const remaining = valueIds.filter(
      (id) =>
        !issued.has(id) && (active?.ids.has(id) || (sharedMetadata && activeProvenanceIds.has(id))),
    );
    if (remaining.length > 0) {
      applyProvenanceValue(
        node,
        { value: remaining.length === 1 && !wasArray ? remaining[0] : remaining },
        original,
      );
    } else {
      restoreProvenanceOriginalValue(node, original);
    }
  }

  // A stamped entry itself is restored whatever the scorer did to
  // its stamp value, by retiring its id. A clone is cleaned
  // through the issued id it carries, without retiring it.
  function restoreStamp(node: GradingResult): void {
    const own = stamped.get(node);
    if (own?.id !== undefined) {
      retireStamp(own.id);
      return;
    }
    restoreCloneStamp(node, own);
  }

  // Received-list signatures are snapshotted here, before the
  // scorer runs: a scorer that edits a received array in place
  // must not turn fresh lists matching the mutated contents into
  // whole-list repeats of a list it never received.
  const receivedListSignatures = new Map<string, number>();
  const receivedSignatureLengths = new Set<number>();
  // Only a list of at least two entries can earn the
  // whole-list repeat exemption by signature, so only those
  // signatures are recorded: recording every one-entry list
  // in a wide tree built a map entry per group for a lookup
  // that is never made. The lengths let a returned list
  // whose length matches no received list skip building its
  // signature string at all.
  const recordSignature = (list: GradingResult[], signature: string | undefined): void => {
    if (signature !== undefined && list.length >= 2) {
      receivedListSignatures.set(signature, (receivedListSignatures.get(signature) ?? 0) + 1);
      receivedSignatureLengths.add(list.length);
    }
  };
  const signatureOf = (
    list: GradingResult[],
    idOf: (entry: GradingResult) => string | undefined,
  ) => {
    if (list.length === 0) {
      return undefined;
    }
    if (list.length === 1) {
      const entry = list[0];
      return entry && typeof entry === 'object' ? idOf(entry) : undefined;
    }
    const ids: string[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') {
        return undefined;
      }
      const id = idOf(entry);
      if (id === undefined) {
        return undefined;
      }
      ids.push(id);
    }
    return ids.join('\n');
  };
  recordSignature(
    roots,
    signatureOf(roots, (entry) => stamped.get(entry)?.id),
  );
  // Per-owner signatures are snapshotted with the list identity
  // for the same reason: a scorer appending to an owner's
  // received array in place must not make the mutated contents
  // read as the list that owner was received with.
  const receivedListsByOwner = new Map<
    GradingResult,
    { list: GradingResult[]; signature: string | undefined; length: number }
  >();
  for (const node of stamped.keys()) {
    if (Array.isArray(node.componentResults)) {
      const signature = signatureOf(node.componentResults, (entry) => stamped.get(entry)?.id);
      receivedListsByOwner.set(node, {
        list: node.componentResults,
        signature,
        // Snapshot length: the list itself is live, and a scorer
        // appending to it in place must not move the length the
        // signature was taken at.
        length: node.componentResults.length,
      });
      recordSignature(node.componentResults, signature);
    }
  }
  return {
    resolverFor(returnedRoots, verdictRoot) {
      const clones = new Map<GradingResult, GradingResult>();
      const claimed = new Map<string, number>();
      const visited = new Set<GradingResult>();
      const returned: GradingResult[] = [];
      // Entries beneath a flattened copy claim their allowance
      // after entries elsewhere: a scorer that moves an original
      // group under its flattened copy and returns the copy
      // beside the original would otherwise spend the original
      // allowance on the clone beneath the copy, leaving the
      // root original raw and unable to support skipping the
      // copy. The copy itself claims in place, and a supporting
      // entry occurring only beneath a copy still claims once
      // the entries elsewhere have had their turn.
      const returnedUnderCopy: boolean[] = [];
      // The returned parent and slot of each entry, so a clone
      // still sitting in the source slot of a retained owner
      // can claim ahead of a reparented clone of the same
      // entry below.
      const returnedParent: (GradingResult | undefined)[] = [];
      const returnedSlot: number[] = [];
      const returnedInherited: (InheritedAssertionContext | undefined)[] = [];
      const isCopyNode = (node: GradingResult): boolean => {
        if (flattenedCopyOriginals.has(node) || isSavedCopyEntry(node, savedCopyOriginals)) {
          return true;
        }
        const id = provenanceId(node);
        const entry = id === undefined ? undefined : issued.get(id);
        return (
          entry !== undefined &&
          (flattenedCopyOriginals.has(entry) || isSavedCopyEntry(entry, savedCopyOriginals))
        );
      };
      let verdictAlsoComponent = false;
      // Parallel stacks instead of a frame object per entry:
      // a wide returned tree otherwise allocates one object
      // per entry only to discard it on the pop.
      const walkNodes: GradingResult[] = [];
      const walkUnder: boolean[] = [];
      const walkRoot: boolean[] = [];
      const walkParent: (GradingResult | undefined)[] = [];
      const walkSlot: number[] = [];
      const walkInherited: (InheritedAssertionContext | undefined)[] = [];
      for (let index = returnedRoots.length - 1; index >= 0; index--) {
        walkNodes.push(returnedRoots[index]);
        walkUnder.push(false);
        walkRoot.push(true);
        walkParent.push(undefined);
        walkSlot.push(-1);
        walkInherited.push(undefined);
      }
      while (walkNodes.length > 0) {
        const node = walkNodes.pop()!;
        const under = walkUnder.pop()!;
        const isRoot = walkRoot.pop()!;
        const parent = walkParent.pop();
        const slot = walkSlot.pop()!;
        const inherited = walkInherited.pop();
        if (!node || typeof node !== 'object') {
          continue;
        }
        if (!isRoot && node === verdictRoot) {
          verdictAlsoComponent = true;
        }
        if (visited.has(node)) {
          continue;
        }
        visited.add(node);
        returned.push(node);
        returnedUnderCopy.push(under);
        returnedParent.push(parent);
        returnedSlot.push(slot);
        returnedInherited.push(inherited);
        if (Array.isArray(node.componentResults)) {
          const childUnder = under || isCopyNode(node);
          for (let index = node.componentResults.length - 1; index >= 0; index--) {
            walkNodes.push(node.componentResults[index]);
            walkUnder.push(childUnder);
            walkRoot.push(false);
            walkParent.push(node);
            walkSlot.push(index);
            walkInherited.push(childAssertionContext(node, inherited));
          }
        }
      }
      // A returned list that repeats a whole received list, entry
      // for entry in order, duplicates that list as a unit: the
      // genuine evaluations in it count once per repeat and the
      // copies inside it keep their copy roles, exactly as an
      // in-process scorer repeating the same list object under two
      // wrappers reads. Its clones therefore resolve past the
      // per-entry allowance, which exists to tell a repeated
      // standalone entry, a genuine addition, from the received
      // occurrence. A list with any entry added, removed, or
      // reordered is not a whole-list repeat and its clones claim
      // the allowance as usual.
      const wholeListRepeatEntries = new Set<GradingResult>();
      // Serialized clones of each received owner holding its
      // received list, counted before marking: a lone clone is
      // the received occurrence and keeps its roles unmarked,
      // while repeated clones of one owner each preserve the
      // internal copy roles as whole list repeats.
      const receivedOwnerCloneCounts = new Map<GradingResult, number>();
      for (const node of returned) {
        if (!Array.isArray(node.componentResults) || node.componentResults.length === 0) {
          continue;
        }
        const ownerId = provenanceId(node);
        const issuedOwner = ownerId === undefined ? undefined : issued.get(ownerId);
        const received = issuedOwner ? receivedListsByOwner.get(issuedOwner) : undefined;
        if (!issuedOwner || !received || received.length !== node.componentResults.length) {
          continue;
        }
        const receivedSignature = received.signature;
        const returnedSignature = signatureOf(node.componentResults, (entry) =>
          provenanceId(entry),
        );
        if (receivedSignature !== undefined && receivedSignature === returnedSignature) {
          receivedOwnerCloneCounts.set(
            issuedOwner,
            (receivedOwnerCloneCounts.get(issuedOwner) ?? 0) + 1,
          );
        }
      }
      for (const node of returned) {
        if (!Array.isArray(node.componentResults)) {
          continue;
        }
        // A received entry still holding the list it was received
        // with is not repeating that list: its per occurrence
        // roles were settled when the list was emitted, and two
        // received lists with the same signature can carry
        // different roles, as when the second wrapper around a
        // standalone copy holds the genuine added occurrence.
        // Marking both as repeats rewrites the genuine role to
        // skipped in a later no-op aggregation.
        if (receivedListsByOwner.get(node)?.list === node.componentResults) {
          continue;
        }
        // A serialized owner clone still holds the list it was
        // received with, entry for entry by stamp. It is the
        // received occurrence, not a repeat of it, so it keeps
        // its per occurrence roles. Only the first clone of an
        // owner earns this: a second clone is a repeat.
        const ownerId = provenanceId(node);
        const issuedOwner = ownerId === undefined ? undefined : issued.get(ownerId);
        if (issuedOwner) {
          const received = receivedListsByOwner.get(issuedOwner);
          if (received && received.length === node.componentResults.length) {
            const receivedSignature = received.signature;
            const returnedSignature = signatureOf(node.componentResults, (entry) =>
              provenanceId(entry),
            );
            if (receivedSignature !== undefined && receivedSignature === returnedSignature) {
              // Repeated clones of the same received owner repeat
              // that owner subtree. Owner identity names the
              // occurrence even when received aliases make the
              // list signature non unique, so each occurrence
              // preserves its internal copy roles as a whole list
              // repeat. A lone clone stays unmarked above.
              // An owner whose recorded nested roles include a
              // genuine additional occurrence keeps those roles
              // unmarked: blanket repeat marking recomputes them
              // from identity and rewrites the genuine role to
              // skipped.
              const recordedNested = node.metadata?.componentResultsNestedCopyEntries;
              const hasGenuineNestedRole =
                recordedNested !== null &&
                typeof recordedNested === 'object' &&
                !Array.isArray(recordedNested) &&
                Object.values(recordedNested).some(
                  (indexes) => Array.isArray(indexes) && indexes.length === 0,
                );
              // The same genuine role can live in the owner own
              // copy entries instead of an ancestor nested map: a
              // copy entry the owner record does not name is a
              // genuine additional occurrence it settled, and
              // blanket repeat marking recomputes it to skipped.
              const recordedOwn = node.metadata?.componentResultsCopyEntries;
              // Keyed membership built once per owner: scanning
              // the recorded index array per copy is quadratic
              // in the copy count. A lone owner clone earns no
              // repeat marking, so the guard does not run for it
              // at all.
              const recordedOwnIndexes =
                Array.isArray(recordedOwn) && (receivedOwnerCloneCounts.get(issuedOwner) ?? 0) >= 2
                  ? new Set(recordedOwn)
                  : undefined;
              const hasGenuineOwnRole =
                recordedOwnIndexes !== undefined &&
                node.componentResults.some(
                  (entry, index) =>
                    entry &&
                    typeof entry === 'object' &&
                    isCopyNode(entry) &&
                    !recordedOwnIndexes.has(index),
                );
              if (
                (receivedOwnerCloneCounts.get(issuedOwner) ?? 0) >= 2 &&
                !hasGenuineNestedRole &&
                !hasGenuineOwnRole
              ) {
                markWholeListRepeat(node.componentResults);
                for (const entry of node.componentResults) {
                  wholeListRepeatEntries.add(entry);
                }
              }
              continue;
            }
          }
        }
        // A signature shared by two received lists cannot tell
        // which occurrence a returned list repeats, and those
        // occurrences can carry different roles. A one entry
        // list is a standalone entry, whose repeat is a genuine
        // addition the allowance already reads. Neither earns
        // the repeat exemption by signature alone.
        if (
          node.componentResults.length < 2 ||
          !receivedSignatureLengths.has(node.componentResults.length)
        ) {
          continue;
        }
        const signature = signatureOf(node.componentResults, (entry) => provenanceId(entry));
        if (signature !== undefined && receivedListSignatures.get(signature) === 1) {
          markWholeListRepeat(node.componentResults);
          for (const entry of node.componentResults) {
            wholeListRepeatEntries.add(entry);
          }
        }
      }
      // A scorer that duplicates its whole returned list and
      // serializes the result leaves two exact halves with no
      // object shared between them. That list was never a
      // received list, so no signature above marks it, and
      // the second supported nested clone exhausts its stamp
      // allowance and stays raw, scoring beside the original
      // where the in-process duplication skips it. Exact
      // halves with no shared object therefore read as a
      // whole-list duplication: every entry resolves past
      // the allowance and nested lists keep their copy
      // roles, as the identical live return reads. A live
      // return shares objects between halves and is left
      // alone; identity already reads it correctly. Fresh
      // equal objects with no copy lineage are independent
      // observations, not a duplication, so a half must
      // contain an issued copy. A one-entry half is a
      // standalone repeat, a genuine addition the allowance
      // already reads, so halves hold at least two entries.
      // A list whose recorded roles include a genuine
      // occurrence keeps those roles unmarked, as above.
      {
        const verdictList = verdictRoot?.componentResults;
        if (Array.isArray(verdictList) && verdictList.length >= 4 && verdictList.length % 2 === 0) {
          const half = verdictList.length / 2;
          const collectSubtree = (roots: GradingResult[]): Set<GradingResult> => {
            const seen = new Set<GradingResult>();
            const stack = [...roots];
            while (stack.length > 0) {
              const node = stack.pop()!;
              if (!node || typeof node !== 'object' || seen.has(node)) {
                continue;
              }
              seen.add(node);
              if (Array.isArray(node.componentResults)) {
                for (const child of node.componentResults) {
                  stack.push(child);
                }
              }
            }
            return seen;
          };
          const firstHalf = verdictList.slice(0, half);
          const secondHalf = verdictList.slice(half);
          const firstObjects = collectSubtree(firstHalf);
          const secondObjects = collectSubtree(secondHalf);
          const sharesObject = [...secondObjects].some((node) => firstObjects.has(node));
          const containsCopy = [...firstObjects].some((node) => isCopyNode(node));
          if (!sharesObject && containsCopy) {
            const compared = new Map<GradingResult, Set<GradingResult>>();
            const equalEntry = (a: GradingResult, b: GradingResult): boolean => {
              if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
                return a === b;
              }
              let partners = compared.get(a);
              if (partners?.has(b)) {
                return true;
              }
              if (!partners) {
                partners = new Set();
                compared.set(a, partners);
              }
              partners.add(b);
              const aId = provenanceId(a);
              const bId = provenanceId(b);
              if ((aId !== undefined || bId !== undefined) && aId !== bId) {
                return false;
              }
              if (
                a.pass !== b.pass ||
                a.score !== b.score ||
                a.reason !== b.reason ||
                JSON.stringify(a.assertion ?? null) !== JSON.stringify(b.assertion ?? null) ||
                a.metadata?.renderedAssertionValue !== b.metadata?.renderedAssertionValue ||
                JSON.stringify(a.metadata?.classification ?? null) !==
                  JSON.stringify(b.metadata?.classification ?? null) ||
                JSON.stringify(a.namedScores ?? null) !== JSON.stringify(b.namedScores ?? null)
              ) {
                return false;
              }
              const aChildren = Array.isArray(a.componentResults) ? a.componentResults : undefined;
              const bChildren = Array.isArray(b.componentResults) ? b.componentResults : undefined;
              if ((aChildren === undefined) !== (bChildren === undefined)) {
                return false;
              }
              if (!aChildren || !bChildren) {
                return true;
              }
              return (
                aChildren.length === bChildren.length &&
                aChildren.every((child, index) => equalEntry(child, bChildren[index]))
              );
            };
            if (firstHalf.every((entry, index) => equalEntry(entry, secondHalf[index]))) {
              for (const node of [...firstObjects, ...secondObjects]) {
                wholeListRepeatEntries.add(node);
                if (!Array.isArray(node.componentResults)) {
                  continue;
                }
                if (receivedListsByOwner.get(node)?.list === node.componentResults) {
                  continue;
                }
                const recordedNested = node.metadata?.componentResultsNestedCopyEntries;
                const hasGenuineNestedRole =
                  recordedNested !== null &&
                  typeof recordedNested === 'object' &&
                  !Array.isArray(recordedNested) &&
                  Object.values(recordedNested).some(
                    (indexes) => Array.isArray(indexes) && indexes.length === 0,
                  );
                const recordedOwn = node.metadata?.componentResultsCopyEntries;
                const recordedOwnIndexes = Array.isArray(recordedOwn)
                  ? new Set(recordedOwn)
                  : undefined;
                const hasGenuineOwnRole =
                  recordedOwnIndexes !== undefined &&
                  node.componentResults.some(
                    (entry, index) =>
                      entry &&
                      typeof entry === 'object' &&
                      isCopyNode(entry) &&
                      !recordedOwnIndexes.has(index),
                  );
                if (!hasGenuineNestedRole && !hasGenuineOwnRole) {
                  markWholeListRepeat(node.componentResults);
                }
              }
            }
          }
        }
      }
      // Retained stamped entries claim their allowance first, wherever
      // they sit in the returned tree: a clone the scorer prepended
      // ahead of the retained list must not consume the claim and
      // leave both entries marked as copies. Whole-list repeats
      // resolve next, past the allowance, spending only the
      // surplus: an exempt repeat claim that consumed the
      // finite child allowances a retained owner sharing those
      // children still needs would leave that owner unresolved
      // and its emitted copy counted again, so descendant
      // allowances stay reserved for the remaining clones,
      // which claim last in returned order. A repeat with no
      // clone demand against its allowance spends as before,
      // so genuine roles inside a repeated owner keep the
      // reading they had.
      // Clones beneath a flattened copy claim after clones
      // elsewhere in both clone phases, whole-list repeats
      // included: the list beneath a copy can match a received
      // list, and resolving it past the allowance there would
      // still spend the claim the root original needs.
      // Clone-phase demand per stamp id, counted before any
      // exempt claim spends: the reserve an exempt repeat
      // must leave standing for retained owners. Only
      // original entries reserve: a genuine additional copy
      // inside a repeated owner keeps the reading it had,
      // where the repeat claims spend its allowance first.
      // Partition once into claim phases, in claim order
      // (entries outside a copy first, then entries beneath
      // one), instead of rescanning the whole returned tree
      // per phase and retesting copy identity per scan.
      // Within each phase, a clone still sitting in the source slot of
      // a retained owner claims before a reparented clone: two groups
      // sharing one child, returned with that child also lifted to the
      // root between them, otherwise spend both allowances for
      // original children on the first group's child and the lifted
      // clone, leaving the second group's child unresolved and its
      // emitted copy counted again. The lifted clone is the genuine
      // addition, exactly as the identical return in the same process
      // reads. A source slot is read from the received list signature
      // snapshotted before the scorer ran, so editing a received list
      // in place cannot invent one. Membership in that received
      // list, not the old absolute index, names a retained child:
      // a scorer that reorders the owner's list still retains the
      // same children, and reading only the old slot left the
      // reordered child unreserved, so a lifted clone spent its
      // allowance and the emitted copy counted again.
      // Membership alone is not enough when the received list
      // holds the same child at several slots: a set of slot
      // ids reads every clone of that child under the owner
      // as a retained source slot, however many clones the
      // scorer returned, so an extra clone past the received
      // multiplicity claimed the retained-child allowance
      // ahead of another owner's retained child and the
      // emitted copy counted again, in one group order but
      // not the other. Count the received slots per id, and
      // let only that many returned children of each returned
      // parent occurrence occupy source slots, in returned
      // order. Every returned child naming a received slot
      // spends one, stamped and whole-list entries included,
      // so the budget is settled in one pass before the claim
      // phases below reorder clones by copy ancestry.
      const receivedSlotCounts = new Map<GradingResult, Map<string, number> | undefined>();
      const sourceSlotsUsed = new Map<GradingResult, Map<string, number>>();
      const sourceSlotClone: boolean[] = returned.map((node, position) => {
        const parent = returnedParent[position];
        const slot = returnedSlot[position];
        if (!parent || slot < 0) {
          return false;
        }
        const parentId = provenanceId(parent);
        const issuedParent = stamped.has(parent)
          ? parent
          : parentId === undefined
            ? undefined
            : issued.get(parentId);
        if (!issuedParent) {
          return false;
        }
        let slotCounts = receivedSlotCounts.get(issuedParent);
        if (slotCounts === undefined && !receivedSlotCounts.has(issuedParent)) {
          const signature = receivedListsByOwner.get(issuedParent)?.signature;
          if (signature !== undefined) {
            slotCounts = new Map();
            for (const id of signature.split('\n')) {
              slotCounts.set(id, (slotCounts.get(id) ?? 0) + 1);
            }
          }
          receivedSlotCounts.set(issuedParent, slotCounts);
        }
        const id = provenanceId(node);
        const receivedCount = id === undefined ? undefined : slotCounts?.get(id);
        if (id === undefined || receivedCount === undefined) {
          return false;
        }
        let used = sourceSlotsUsed.get(parent);
        if (!used) {
          used = new Map();
          sourceSlotsUsed.set(parent, used);
        }
        const usedCount = used.get(id) ?? 0;
        if (usedCount >= receivedCount) {
          return false;
        }
        used.set(id, usedCount + 1);
        return true;
      });
      // A serialized copy clone beside its genuine original
      // is the supported occurrence role resolution can
      // suppress; an unsupported clone of the same copy
      // elsewhere is the genuine addition. Serialization
      // loses the nested clone identity before those roles
      // run, so allocating the sole stamp allowance in
      // traversal order let an unsupported root clone claim
      // it and left the supported nested clone raw, scoring
      // it again beside the original. Supported copy clones
      // therefore claim ahead of unsupported ones within
      // each phase below, exactly as the identical
      // in-process return reads. Support is read from stamp
      // identity, never object identity, so live and
      // serialized returns allocate alike, and the genuine
      // keys of a parent list are built once for every copy
      // clone in it instead of rescanning the list per copy.
      // A copy beneath another copy has no support: the
      // original beside it sits inside a skipped subtree.
      // The mirror hazard exhausts the original's stamp
      // instead of the copy's: reparented clones of the
      // shared original nested in a fresh wrapper claim its
      // whole occurrence allowance in traversal order,
      // leaving the standalone original that supports the
      // copy unresolved, so role resolution finds no
      // genuine original and counts the copy again, where
      // the identical in-process return skips it. Original
      // clones that can support a copy clone in the
      // returned tree therefore claim in the same tier as
      // supported copy clones. Support is not limited to
      // an original beside its copy in one list: a root
      // original supports a nested copy, and two standalone
      // originals support two copies, while one standalone
      // original still supports only one skip. Only an
      // original in the root list or beside a copy clone in
      // its own list can support: reserving the nested
      // clones inside the fresh wrapper instead would spend
      // the cap on the very clones that exhaust the
      // allowance, and a nested original under a fresh
      // wrapper is not standalone support in either
      // reading. Reservations
      // per canonical key are capped at the copy clones
      // present for that key, in returned order, so an
      // over-supply of originals keeps its normal order
      // past the cap instead of spending allowance other
      // clones need. Eligibility for both tiers is read
      // once from the returned tree here, before any claim
      // below runs, and never recomputed during allocation.
      const supportedCopyClone = new Set<GradingResult>();
      const supportingOriginalClone = new Set<GradingResult>();
      {
        // Support keys carry the effective assertion and
        // rendered label beside the canonical entry: the
        // same original under a dog wrapper and a cat
        // wrapper is two observations, and canonical-only
        // reservation gave the first the sole stamp
        // allowance, leaving the matching-context original
        // unresolved and its copy counted again.
        const inheritedByNode = new Map<GradingResult, InheritedAssertionContext | undefined>();
        returned.forEach((node, position) => {
          if (!inheritedByNode.has(node)) {
            inheritedByNode.set(node, returnedInherited[position]);
          }
        });
        const genuineKeysByParent = new Map<GradingResult, Map<GradingResult, Set<string>>>();
        const genuineKeysOf = (parent: GradingResult): Map<GradingResult, Set<string>> => {
          let keys = genuineKeysByParent.get(parent);
          if (!keys) {
            keys = new Map();
            const childInherited = childAssertionContext(parent, inheritedByNode.get(parent));
            for (const entry of parent.componentResults ?? []) {
              if (!entry || typeof entry !== 'object' || isCopyNode(entry)) {
                continue;
              }
              const entryId = provenanceId(entry);
              const issuedEntry = stamped.has(entry)
                ? entry
                : entryId === undefined
                  ? undefined
                  : issued.get(entryId);
              if (issuedEntry) {
                const surrogate = entryCanonicalSurrogate(issuedEntry);
                let assertionKeys = keys.get(surrogate);
                if (!assertionKeys) {
                  assertionKeys = new Set();
                  keys.set(surrogate, assertionKeys);
                }
                assertionKeys.add(occurrenceAssertionKey(entry, childInherited));
              }
            }
            genuineKeysByParent.set(parent, keys);
          }
          return keys;
        };
        const copyClonesByKey = new Map<GradingResult, Map<string, number>>();
        const copyKeysByParent = new Map<GradingResult, Map<GradingResult, Set<string>>>();
        const copyCountsByParent = new Map<
          GradingResult,
          Map<GradingResult, Map<string, number>>
        >();
        for (let position = 0; position < returned.length; position++) {
          const node = returned[position];
          const parent = returnedParent[position];
          if (
            !parent ||
            returnedUnderCopy[position] ||
            stamped.has(node) ||
            wholeListRepeatEntries.has(node) ||
            !isCopyNode(node)
          ) {
            continue;
          }
          const id = provenanceId(node);
          const issuedCopy = id === undefined ? undefined : issued.get(id);
          if (!issuedCopy) {
            continue;
          }
          const savedOriginal = savedCopyOriginals.get(issuedCopy);
          const canonicalKey =
            savedOriginal && savedOriginal !== issuedCopy
              ? entryCanonicalSurrogate(savedOriginal)
              : entryCanonicalSurrogate(issuedCopy);
          const assertionKey = occurrenceAssertionKey(node, returnedInherited[position]);
          let clonesByAssertion = copyClonesByKey.get(canonicalKey);
          if (!clonesByAssertion) {
            clonesByAssertion = new Map();
            copyClonesByKey.set(canonicalKey, clonesByAssertion);
          }
          clonesByAssertion.set(assertionKey, (clonesByAssertion.get(assertionKey) ?? 0) + 1);
          let parentKeys = copyKeysByParent.get(parent);
          if (!parentKeys) {
            parentKeys = new Map();
            copyKeysByParent.set(parent, parentKeys);
          }
          let parentAssertionKeys = parentKeys.get(canonicalKey);
          if (!parentAssertionKeys) {
            parentAssertionKeys = new Set();
            parentKeys.set(canonicalKey, parentAssertionKeys);
          }
          parentAssertionKeys.add(assertionKey);
          let parentCounts = copyCountsByParent.get(parent);
          if (!parentCounts) {
            parentCounts = new Map();
            copyCountsByParent.set(parent, parentCounts);
          }
          let parentCountByAssertion = parentCounts.get(canonicalKey);
          if (!parentCountByAssertion) {
            parentCountByAssertion = new Map();
            parentCounts.set(canonicalKey, parentCountByAssertion);
          }
          parentCountByAssertion.set(
            assertionKey,
            (parentCountByAssertion.get(assertionKey) ?? 0) + 1,
          );
          if (genuineKeysOf(parent).get(canonicalKey)?.has(assertionKey)) {
            supportedCopyClone.add(node);
          }
        }
        if (copyClonesByKey.size > 0) {
          const reservedByKey = new Map<GradingResult, Map<GradingResult, Map<string, number>>>();
          for (let position = 0; position < returned.length; position++) {
            const node = returned[position];
            if (
              returnedUnderCopy[position] ||
              stamped.has(node) ||
              wholeListRepeatEntries.has(node) ||
              isCopyNode(node)
            ) {
              continue;
            }
            const id = provenanceId(node);
            const issuedEntry = id === undefined ? undefined : issued.get(id);
            if (!issuedEntry) {
              continue;
            }
            // Mirror the copy-clone keying above: a copy
            // whose key comes from its saved original must
            // still find the original occurrence that
            // supports it, whichever of the two entries the
            // returned clone was stamped from.
            const savedOriginal = savedCopyOriginals.get(issuedEntry);
            const canonicalKeys =
              savedOriginal && savedOriginal !== issuedEntry
                ? [entryCanonicalSurrogate(savedOriginal), entryCanonicalSurrogate(issuedEntry)]
                : [entryCanonicalSurrogate(issuedEntry)];
            const parent = returnedParent[position];
            const assertionKey = occurrenceAssertionKey(node, returnedInherited[position]);
            // Cap reservations by this list's own copy
            // demand: surplus originals in one list must not
            // take another list's claim under global demand.
            const demandParent = (parent ?? verdictRoot) as GradingResult;
            const canonicalKey = canonicalKeys.find(
              (key) =>
                (parent === verdictRoot ||
                  (parent !== undefined &&
                    (copyKeysByParent.get(parent)?.get(key)?.has(assertionKey) ?? false))) &&
                (reservedByKey.get(demandParent)?.get(key)?.get(assertionKey) ?? 0) <
                  (parent === verdictRoot || parent === undefined
                    ? (copyClonesByKey.get(key)?.get(assertionKey) ?? 0)
                    : (copyCountsByParent.get(parent)?.get(key)?.get(assertionKey) ?? 0)),
            );
            if (canonicalKey !== undefined && parent !== undefined) {
              let reservedByParent = reservedByKey.get(demandParent);
              if (!reservedByParent) {
                reservedByParent = new Map();
                reservedByKey.set(demandParent, reservedByParent);
              }
              let reservedByAssertion = reservedByParent.get(canonicalKey);
              if (!reservedByAssertion) {
                reservedByAssertion = new Map();
                reservedByParent.set(canonicalKey, reservedByAssertion);
              }
              reservedByAssertion.set(
                assertionKey,
                (reservedByAssertion.get(assertionKey) ?? 0) + 1,
              );
              supportingOriginalClone.add(node);
            }
          }
        }
      }
      const stampedClaims: GradingResult[] = [];
      const wholeListClaims: GradingResult[][] = [[], []];
      const cloneClaims: GradingResult[][][] = [
        [[], []],
        [[], []],
      ];
      const cloneDemandCounted: boolean[][][] = [
        [[], []],
        [[], []],
      ];
      const cloneDemand = new Map<string, number>();
      for (const under of [false, true]) {
        for (let position = 0; position < returned.length; position++) {
          if (returnedUnderCopy[position] !== under) {
            continue;
          }
          const node = returned[position];
          if (stamped.has(node)) {
            stampedClaims.push(node);
            continue;
          }
          if (wholeListRepeatEntries.has(node)) {
            wholeListClaims[under ? 1 : 0].push(node);
            continue;
          }
          const phase = sourceSlotClone[position] ? 0 : 1;
          cloneClaims[under ? 1 : 0][phase].push(node);
          const demandCounted = !isCopyNode(node);
          cloneDemandCounted[under ? 1 : 0][phase].push(demandCounted);
          if (demandCounted) {
            const id = provenanceId(node);
            if (id !== undefined) {
              cloneDemand.set(id, (cloneDemand.get(id) ?? 0) + 1);
            }
          }
        }
      }
      // Supported copy clones and supporting original clones
      // first within each phase, stable in returned order
      // among themselves and among the clones behind them.
      const parentByNode = new Map<GradingResult, GradingResult | undefined>();
      returned.forEach((node, position) => {
        if (!parentByNode.has(node)) {
          parentByNode.set(node, returnedParent[position]);
        }
      });
      const claimPriority = (node: GradingResult): number => {
        // A supported nested copy occurrence is the one role
        // resolution suppresses; a supported root occurrence
        // of the same copy is the genuine addition. Giving
        // the sole stamp allowance to the root in returned
        // order left the nested occurrence raw after
        // serialization.
        const parent = parentByNode.get(node);
        if (supportedCopyClone.has(node) && parent && parent !== verdictRoot) {
          return 2;
        }
        return supportedCopyClone.has(node) || supportingOriginalClone.has(node) ? 1 : 0;
      };
      for (const under of [0, 1]) {
        for (const phase of [0, 1]) {
          const nodes = cloneClaims[under][phase];
          if (!nodes.some((node) => claimPriority(node) > 0)) {
            continue;
          }
          const demand = cloneDemandCounted[under][phase];
          const order = Array.from({ length: nodes.length }, (_entry, index) => index).sort(
            (a, b) => claimPriority(nodes[b]) - claimPriority(nodes[a]),
          );
          cloneClaims[under][phase] = order.map((index) => nodes[index]);
          cloneDemandCounted[under][phase] = order.map((index) => demand[index]);
        }
      }
      const claim = (node: GradingResult, pastAllowance: boolean, demandCounted: boolean): void => {
        if (node === verdictRoot && !verdictAlsoComponent) {
          return;
        }
        const id = provenanceId(node);
        if (id === undefined) {
          return;
        }
        const claims = claimed.get(id) ?? 0;
        const allowance = occurrences.get(issued.get(id)!) ?? 1;
        if (pastAllowance) {
          if (claims + (cloneDemand.get(id) ?? 0) < allowance) {
            claimed.set(id, claims + 1);
          }
          clones.set(node, issued.get(id)!);
          return;
        }
        if (demandCounted) {
          cloneDemand.set(id, Math.max(0, (cloneDemand.get(id) ?? 0) - 1));
        }
        if (claims < allowance) {
          claimed.set(id, claims + 1);
          clones.set(node, issued.get(id)!);
        }
      };
      for (const node of stampedClaims) {
        if (node === verdictRoot && !verdictAlsoComponent) {
          continue;
        }
        const id = stamped.get(node)?.id;
        if (id === undefined) {
          continue;
        }
        const claims = claimed.get(id) ?? 0;
        if (claims < (occurrences.get(node) ?? 1)) {
          claimed.set(id, claims + 1);
        }
      }
      for (const under of [0, 1]) {
        for (const node of wholeListClaims[under]) {
          claim(node, true, false);
        }
        for (const phase of [0, 1]) {
          const clonesInPhase = cloneClaims[under][phase];
          for (let position = 0; position < clonesInPhase.length; position++) {
            claim(clonesInPhase[position], false, cloneDemandCounted[under][phase][position]);
          }
        }
      }
      return (entry) => clones.get(entry) ?? entry;
    },
    resolveVerdict(entry) {
      const id = provenanceId(entry);
      return id === undefined ? entry : (issued.get(id) ?? entry);
    },
    // The same stamp lookup as resolveVerdict: the
    // difference is at the call sites, where list identity
    // resolution claims the received occurrence allowance
    // and lineage resolution deliberately does not.
    resolveLineage(entry) {
      const id = provenanceId(entry);
      return id === undefined ? entry : (issued.get(id) ?? entry);
    },
    strip(returnedRoots) {
      if (stripCompleted) {
        return;
      }
      stripCompleted = true;
      try {
        const visited = new Set<GradingResult>();
        const walk = [...returnedRoots, ...stamped.keys()];
        while (walk.length > 0) {
          const node = walk.pop()!;
          if (!node || typeof node !== 'object' || visited.has(node)) {
            continue;
          }
          visited.add(node);
          // One unreadable entry must not stop cleanup of the
          // rest: restore and child reads are isolated per entry,
          // and the sweep below retires any stamp this walk could
          // not reach.
          try {
            restoreStamp(node);
          } catch {
            // The sweep still retires this entry stamp.
          }
          try {
            if (Array.isArray(node.componentResults)) {
              for (const child of node.componentResults) {
                walk.push(child);
              }
            }
          } catch {
            // Children behind an unreadable list cannot be reached;
            // their stamped originals are still swept below.
          }
        }
      } finally {
        sweepPendingStamps();
      }
    },
  };
}

// Provenance of the component lists a scoring function leaves behind.
// A returned root list of its own entries is raw and holds no
// flattened copies. Any other root list has the roles of its entries
// recorded by index, scorer-added entries as genuine evaluations and
// retained flattened copies as the only entries summaries may skip,
// whether or not the list itself changed: a scorer can leave every
// entry in place and still break the content match copy quotas rely
// on by editing a copy's reason, score, or pass in place, and the
// edited copy would then be scored as a separate evaluation.
// Inferring copies from the retained groups instead would also
// consume an independent identical sibling when the scorer filtered
// the copy itself out. A retained copy counts as a copy only while
// the evaluation it stands for still occurs inside another retained
// entry, resolved through surviving aliases: removing an assert-set
// wrapper leaves the grader group copy holding the classifier, so
// the classifier copy beside it is still a copy, while a copy whose
// group and original the scorer removed is the only occurrence left
// and counts as genuine. Nested lists inside the retained entries
// get the same treatment by index path (see nestedCopyEntryIndexes),
// including a flattened list a scorer relocated under a fresh
// wrapper and a set the scorer mutated under a raw root list.
// Identity, resolved through the provenance stamps for clones that
// crossed a serialization boundary, is the provenance signal here: a
// list of unstamped clones of the flattened entries is the scorer's
// own and reads as raw. An entry the scorer received nested inside
// another entry is still a received entry, not a scorer addition: a
// scorer that promotes an embedded aggregate's already flattened
// list to the root retains its copies, which the copy registry
// recognizes wherever they now sit, so that list records copy roles
// instead of reading as raw and scoring each copy again.
function scoringComponentProvenance(
  scoringResult: GradingResult,
  flattenedComponentResults: GradingResult[],
  flattenedEntries: Set<GradingResult>,
  flattenedCopyOrigins: Map<GradingResult, { parent: GradingResult; original: GradingResult }>,
  nestedSnapshot: Map<GradingResult, GradingResult[] | undefined>,
  resolveIdentity: ResolveIdentity,
  savedCopyOriginals: Map<GradingResult, GradingResult> = new Map(),
  resolveLineage: ResolveIdentity = identityResolve,
): {
  rawComponentList: boolean;
  rawEntryIndexes: number[];
  copyEntryIndexes: number[] | undefined;
  nestedCopyEntries: Record<string, number[]>;
} {
  const scoringComponents =
    'componentResults' in scoringResult
      ? scoringResult.componentResults
      : flattenedComponentResults;
  if (!Array.isArray(scoringComponents)) {
    return {
      rawComponentList: false,
      rawEntryIndexes: [],
      copyEntryIndexes: undefined,
      nestedCopyEntries: {},
    };
  }
  const rawEntryIndexes = scoringComponents.flatMap((component, index) => {
    if (!component || typeof component !== 'object') {
      return [index];
    }
    const resolved = resolveIdentity(component);
    // A generated flattened copy is provenance too, wherever it was
    // generated: a scorer that builds and returns a fresh aggregate
    // of its own hands back entries this call never received, but
    // the copies aggregation emitted into that aggregate's list are
    // known to the copy registry, so the list is a flattened list
    // with copy roles to record, not a raw list of the scorer's own
    // entries. Reading it as raw scored each such copy beside the
    // group holding its original, and the metadata merge stripped
    // the aggregate's own recorded copy indexes on the way.
    return flattenedEntries.has(resolved) ||
      nestedSnapshot.has(resolved) ||
      flattenedCopyOriginals.has(resolved) ||
      isSavedCopyEntry(resolved, savedCopyOriginals)
      ? []
      : [index];
  });
  const rawComponentList =
    scoringComponents.length > 0 && rawEntryIndexes.length === scoringComponents.length;
  if (rawComponentList) {
    const nestedCopyEntries = nestedCopyEntryIndexes(
      scoringComponents,
      undefined,
      changedNestedComponentListOwners(nestedSnapshot, scoringComponents, resolveIdentity),
      resolveIdentity,
      savedCopyOriginals,
      new Set(nestedSnapshot.keys()),
      nestedSnapshot,
      flattenedCopyOrigins,
      resolveLineage,
    );
    return { rawComponentList, rawEntryIndexes, copyEntryIndexes: undefined, nestedCopyEntries };
  }
  const { copyEntryIndexes, nestedCopyEntries } = resolveCopyRoles(
    scoringComponents,
    (entry) =>
      flattenedCopyOrigins.has(entry) ||
      flattenedCopyOriginals.has(entry) ||
      isSavedCopyEntry(entry, savedCopyOriginals),
    changedNestedComponentListOwners(nestedSnapshot, scoringComponents, resolveIdentity),
    resolveIdentity,
    savedCopyOriginals,
    new Set(nestedSnapshot.keys()),
    nestedSnapshot,
    flattenedCopyOrigins,
    resolveLineage,
  );
  return { rawComponentList, rawEntryIndexes, copyEntryIndexes, nestedCopyEntries };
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

    if (isRedteamGuardrail && !result.pass && !result.metadata?.graderError) {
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

  async testResult(
    scoringFunction?: ScoringFunction,
    initialScore?: number,
  ): Promise<GradingResult> {
    if (this.result) {
      return this.result;
    }
    assertionKeyCache.clear();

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

    // Flatten nested component results, and copy the assertion into the child results.
    // Remember which flattened entries are copies, and of which child of
    // which retained group, so a scoring function that changes the list
    // can have the surviving copy roles recorded exactly.
    if (
      !scoringFunction &&
      this.componentResults.some(
        (result) =>
          result.metadata?.promotedComponentResult === true &&
          Array.isArray(result.metadata?.promotedComponentPath) &&
          result.metadata.promotedComponentPath[0] === -1,
      )
    ) {
      // A direct input carrying an external promoted path
      // was detached from the holder that path names: in
      // this new list the path can alias an unrelated
      // identical classifier, genuine or not, and no copies
      // need be emitted for the stale alias to suppress the
      // surviving verdict. Clear it unless the path still
      // resolves, in the received inputs, to a known emitted
      // or saved copy of the selected occurrence.
      const savedOriginals = snapshotSavedNestedCopyOriginals(this.componentResults);
      this.componentResults = this.componentResults.map((result) => {
        const promotedPath = result.metadata?.promotedComponentPath;
        if (
          result.metadata?.promotedComponentResult !== true ||
          !Array.isArray(promotedPath) ||
          promotedPath[0] !== -1
        ) {
          return result;
        }
        let list: GradingResult[] | undefined = this.componentResults;
        let terminal: GradingResult | undefined;
        let resolved = true;
        for (let index = 0; index < promotedPath.length; index++) {
          const segment = promotedPath[index];
          if (segment === -1 && index === 0) {
            continue;
          }
          if (!Number.isInteger(segment) || segment < 0 || !list?.[segment]) {
            resolved = false;
            break;
          }
          terminal = list[segment];
          list = Array.isArray(terminal.componentResults) ? terminal.componentResults : undefined;
        }
        if (
          resolved &&
          terminal &&
          (flattenedCopyOriginals.has(terminal) ||
            isSavedCopyEntry(terminal, savedOriginals) ||
            externalSelectionTerminals.get(result)?.deref() === terminal ||
            (typeof result.metadata?.promotedComponentExternalSelectionToken === 'string' &&
              terminal.metadata?.promotedComponentExternalSelectionToken ===
                result.metadata.promotedComponentExternalSelectionToken))
        ) {
          return result;
        }
        const metadata = { ...result.metadata };
        delete metadata.promotedComponentResult;
        delete metadata.promotedComponentPath;
        return { ...result, metadata };
      });
    }
    const flattenedCopyOrigins = new Map<
      GradingResult,
      { parent: GradingResult; original: GradingResult }
    >();
    // Rank of each result among repeated occurrences of the same
    // object, so a copy emitted beside the second occurrence of
    // one group records that occurrence, not the first.
    const parentRanks = new Map<GradingResult, number>();
    const flattenedComponentResults = this.componentResults.flatMap((result) => {
      const parentRank = parentRanks.get(result) ?? 0;
      parentRanks.set(result, parentRank + 1);
      if (result.componentResults) {
        // Rank among matching source slots, so a copy retained
        // after its sibling copies were filtered still names its
        // own original occurrence in the returned parent.
        const matchingRanks = new Map<GradingResult, number>();
        const recordedSlots = new Set(
          savedCopyIndexes(result.metadata?.componentResultsCopyEntries) ?? [],
        );
        const siblingOrigins =
          recordedSlots.size > 0 ? recordedSiblingOriginsByCanonical(result) : undefined;
        return [
          result,
          ...result.componentResults.map((subResult, slotIndex) => {
            const childIndex = matchingRanks.get(subResult) ?? 0;
            matchingRanks.set(subResult, childIndex + 1);
            // A copy inheriting the parent assertion inherits
            // the rendered label recorded beside it too: a
            // scorer retaining only the copy leaves it as the
            // surviving occurrence, and without the label it
            // scores against the literal template. A child
            // with its own assertion, or its own rendered
            // label, keeps both exactly as they were. A
            // promoted verdict assertion aliases the selected
            // component, so it defines no assertion context
            // for the retained list: an unannotated sibling
            // copy inherits neither that assertion nor its
            // rendered label, or retaining only the emitted
            // children scores the sibling under the selected
            // verdict beside the verdict itself.
            const promotedVerdict =
              result.metadata?.promotedComponentResult === true ||
              result.metadata?.promotedComponentChildContext === true;
            const inheritedRendered =
              !promotedVerdict &&
              !subResult.assertion &&
              result.assertion &&
              typeof result.metadata?.renderedAssertionValue === 'string' &&
              typeof subResult.metadata?.renderedAssertionValue !== 'string'
                ? result.metadata.renderedAssertionValue
                : undefined;
            const copy = {
              ...subResult,
              assertion: subResult.assertion || (promotedVerdict ? undefined : result.assertion),
              ...(inheritedRendered !== undefined && {
                metadata: withInheritedRenderedAssertionValue(subResult, inheritedRendered),
              }),
            };
            flattenedCopyOrigins.set(copy, { parent: result, original: subResult });
            flattenedCopyOriginals.set(copy, {
              ref: new WeakRef(subResult),
              deepRef: new WeakRef(
                flattenedCopyOriginals.get(subResult)?.deepRef.deref() ?? subResult,
              ),
              canonical: entryCanonicalSurrogate(subResult),
            });
            const slotRecorded = recordedSlots.has(slotIndex);
            flattenedCopyOriginParents.set(copy, {
              parent: new WeakRef(result),
              canonical: entryCanonicalSurrogate(result),
              childIndex,
              parentRank,
              slotIndex,
              slotOrigin: flattenedCopyOriginParents.get(subResult),
              slotEntry: new WeakRef(subResult),
              slotCanonical: entryCanonicalSurrogate(subResult),
              ...(slotRecorded
                ? {
                    slotRecorded: true,
                    siblingOriginParents: siblingOrigins
                      ?.get(entryCanonicalSurrogate(subResult))
                      ?.get(occurrenceAssertionKey(subResult, undefined)),
                  }
                : {}),
            });
            return copy;
          }),
        ];
      } else {
        return result;
      }
    });

    if (!scoringFunction) {
      // Rebase a valid external promoted path against
      // flattened positions: flattening inserts emitted
      // children of earlier siblings, shifting the selected
      // occurrence while the recorded path still names its
      // pre-flattening index.
      const flattenedIndexByInput = new Map<GradingResult, number>();
      flattenedComponentResults.forEach((entry, index) => {
        if (!flattenedIndexByInput.has(entry)) {
          flattenedIndexByInput.set(entry, index);
        }
      });
      // Rebuild each direct input occurrence, cloning only
      // the spine to an owner whose path rebases. Inputs are
      // never mutated: reaggregating the same (possibly
      // frozen) objects must read the original path again,
      // and a shared owner at two depths rebases per
      // occurrence. Flattened child copies keep their
      // recorded path exactly as before.
      const rebasedPathFor = (result: GradingResult, depth: number): number[] | undefined => {
        const promotedPath = result.metadata?.promotedComponentPath;
        if (result.metadata?.promotedComponentResult !== true || !Array.isArray(promotedPath)) {
          return undefined;
        }
        let climbs = 0;
        while (climbs < promotedPath.length && promotedPath[climbs] === -1) {
          climbs++;
        }
        // Path climbs to the holder root list: the next
        // segment names a direct input whose flattened
        // position may have shifted.
        if (climbs !== depth + 1 || !Number.isInteger(promotedPath[climbs])) {
          return undefined;
        }
        const terminalInput = this.componentResults[promotedPath[climbs] as number];
        const terminalIndex = terminalInput ? flattenedIndexByInput.get(terminalInput) : undefined;
        if (terminalIndex === undefined || terminalIndex === promotedPath[climbs]) {
          return undefined;
        }
        return [...promotedPath.slice(0, climbs), terminalIndex, ...promotedPath.slice(climbs + 1)];
      };
      const rebuildInput = (root: GradingResult): GradingResult => {
        // One child at a time with a per-depth memo: a shared
        // subtree is rebuilt once, however many lists
        // reference it, and a cycle keeps the recorded node.
        const rebuilt = new Map<GradingResult, Map<number, GradingResult>>();
        const memoGet = (node: GradingResult, depth: number) => rebuilt.get(node)?.get(depth);
        const memoSet = (node: GradingResult, depth: number, value: GradingResult) => {
          const byDepth = rebuilt.get(node) ?? new Map<number, GradingResult>();
          byDepth.set(depth, value);
          rebuilt.set(node, byDepth);
        };
        type Frame = {
          node: GradingResult;
          depth: number;
          slot: number;
          childIndex: number;
          nextChildren: GradingResult[] | undefined;
          childrenChanged: boolean;
        };
        const onPath = new Map<GradingResult, Set<number>>();
        // An ancestor repeated at any depth is a cycle.
        const pathHas = (node: GradingResult) => (onPath.get(node)?.size ?? 0) > 0;
        const pathAdd = (node: GradingResult, depth: number) => {
          const depths = onPath.get(node) ?? new Set<number>();
          depths.add(depth);
          onPath.set(node, depths);
        };
        const makeFrame = (node: GradingResult, depth: number, slot: number): Frame => {
          pathAdd(node, depth);
          return {
            node,
            depth,
            slot,
            childIndex: 0,
            nextChildren: Array.isArray(node.componentResults)
              ? [...node.componentResults]
              : undefined,
            childrenChanged: false,
          };
        };
        const stack: Frame[] = [makeFrame(root, 0, -1)];
        while (stack.length > 0) {
          const frame = stack[stack.length - 1];
          const children = Array.isArray(frame.node.componentResults)
            ? frame.node.componentResults
            : [];
          if (frame.childIndex < children.length) {
            const slot = frame.childIndex++;
            const child = children[slot];
            if (!child || typeof child !== 'object') {
              continue;
            }
            const done = memoGet(child, frame.depth + 1);
            if (done !== undefined) {
              if (done !== child) {
                frame.nextChildren![slot] = done;
                frame.childrenChanged = true;
              }
              continue;
            }
            if (pathHas(child)) {
              continue;
            }
            stack.push(makeFrame(child, frame.depth + 1, slot));
            continue;
          }
          stack.pop();
          onPath.get(frame.node)?.delete(frame.depth);
          const rebased = rebasedPathFor(frame.node, frame.depth);
          const replacement =
            frame.childrenChanged || rebased
              ? {
                  ...frame.node,
                  ...(frame.childrenChanged && { componentResults: frame.nextChildren }),
                  ...(rebased && {
                    metadata: { ...frame.node.metadata, promotedComponentPath: rebased },
                  }),
                }
              : frame.node;
          memoSet(frame.node, frame.depth, replacement);
          const parent = stack[stack.length - 1];
          if (parent && replacement !== frame.node) {
            parent.nextChildren![frame.slot] = replacement;
            parent.childrenChanged = true;
          }
        }
        return memoGet(root, 0) ?? root;
      };
      let flattenedStart = 0;
      for (const result of this.componentResults) {
        // Deferred assertions leave holes flatMap skips.
        if (!result || typeof result !== 'object') {
          continue;
        }
        // Flattening maps children, skipping holes there too.
        let size = 1;
        if (result.componentResults) {
          for (let index = 0; index < result.componentResults.length; index++) {
            if (index in result.componentResults) {
              size++;
            }
          }
        }
        const replacement = rebuildInput(result);
        if (replacement !== result) {
          flattenedComponentResults[flattenedStart] = replacement;
        }
        flattenedStart += size;
      }
    }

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
      // Snapshot the flattened entries before the scorer runs: it
      // receives that list, and entries it adds in place are new ones,
      // not flattened copies.
      const flattenedEntries = new Set<GradingResult>(flattenedComponentResults);
      const nestedSnapshot = snapshotNestedComponentLists(flattenedComponentResults);
      const savedCopyOriginals = snapshotSavedNestedCopyOriginals(flattenedComponentResults);
      // Promoted selections on embedded aggregates, snapshotted
      // before the scorer can reorder their lists and stale the
      // recorded paths.
      const promotedSelections = snapshotPromotedSelections(
        flattenedComponentResults,
        savedCopyOriginals,
      );
      // Stamp serializable provenance on every entry the scorer
      // receives, so a scorer across a serialization boundary (a
      // Python assertScoringFunction returning the received list as
      // JSON) hands back clones that still resolve to the entries
      // they came from instead of reading as a raw list.
      const provenance = stampComponentProvenance(flattenedComponentResults, savedCopyOriginals);
      // Whatever the scorer hands back is kept for cleanup, so a
      // throw while validating or reading the returned tree still
      // strips the stamps from its clones, not only from the
      // retained flattened list.
      let scoringReturn: unknown;
      try {
        scoringReturn = await scoringFunction(normalizedNamedScores, {
          threshold: this.threshold,
          parentAssertionSet: this._parentAssertionSet,
          componentResults: flattenedComponentResults,
          tokensUsed: this.tokensUsed,
        });
        assertionKeyCache.clear();
        const normalized = asGradingResultWithSources(scoringReturn);
        if (!normalized) {
          throw new Error('assertion scoring function must return a GradingResult');
        }
        const scoringResult = normalized.gradingResult;
        // The legacy conversion clones a component that omits a field
        // and its ancestors; resolving each clone to the received
        // entry it came from keeps copy provenance intact through it.
        // A clone from across a serialization boundary carries its
        // provenance stamp through that conversion, so the clone
        // itself is the key its stamp resolved under; the conversion
        // source is the fallback for a clone of an entry the scorer
        // received in process, which resolves by identity.
        // A scorer that returns no component list leaves the received
        // list in place, including clones it spliced into that list
        // in place. That retained list is then the effective list:
        // resolve and strip through it, or those clones read as raw
        // entries and keep their provenance stamps. When the scorer
        // returns a list of its own, only that list resolves, so
        // retained originals cannot claim the provenance allowance
        // ahead of the returned clones.
        const retained: GradingResult = {
          pass: true,
          score: 1,
          reason: '',
          componentResults: flattenedComponentResults,
        };
        const resolveProvenance = provenance.resolverFor(
          'componentResults' in scoringResult ? [scoringResult] : [scoringResult, retained],
          scoringResult,
        );
        const resolveIdentity: ResolveIdentity = (entry) => {
          const direct = resolveProvenance(entry);
          if (direct !== entry) {
            return direct;
          }
          const source = normalized.sources.get(entry) as GradingResult | undefined;
          return source ? resolveProvenance(source) : entry;
        };
        // Stamped lineage without the occurrence allowance,
        // with the same conversion-source fallback: origin
        // support keeps the originating group of a serialized
        // repeat even when the repeat itself is a genuine
        // addition past the allowance.
        const resolveLineage: ResolveIdentity = (entry) => {
          const direct = provenance.resolveLineage(entry);
          if (direct !== entry) {
            return direct;
          }
          const source = normalized.sources.get(entry) as GradingResult | undefined;
          return source ? provenance.resolveLineage(source) : entry;
        };
        // Record the provenance of the list the scorer leaves behind,
        // so summaries that deduplicate flattened copies neither apply
        // copy quotas to a raw list nor consume a genuine sibling.
        const { rawComponentList, rawEntryIndexes, copyEntryIndexes, nestedCopyEntries } =
          scoringComponentProvenance(
            scoringResult,
            flattenedComponentResults,
            flattenedEntries,
            flattenedCopyOrigins,
            nestedSnapshot,
            resolveIdentity,
            savedCopyOriginals,
            resolveLineage,
          );
        // A scorer that selects an existing component as the final
        // verdict promotes that component to the aggregate root: its
        // assertion and classification are copied onto the root
        // while the component itself stays in the retained list, so
        // summaries would score the same classifier execution twice.
        // Record that provenance while the stamps still resolve the
        // returned entry, including a serialized clone of it. A
        // selected component the final list no longer holds is the
        // surviving occurrence and records nothing.
        // The verdict resolves separately from the component-list
        // allowances above: a serialized scorer returning a
        // received component directly hands back a clone, and the
        // retained original claiming the sole list allowance must
        // not leave that clone reading as a fresh entry, or the
        // promotion goes unrecorded and the root scores beside
        // the retained component. The conversion source is the
        // fallback for a clone the legacy conversion made of a
        // serialized entry, and list resolution for an entry
        // received in process.
        const verdictSource = normalized.sources.get(scoringResult) as GradingResult | undefined;
        let resolvedScoringResult = provenance.resolveVerdict(scoringResult);
        if (resolvedScoringResult === scoringResult && verdictSource) {
          resolvedScoringResult = provenance.resolveVerdict(verdictSource);
        }
        if (resolvedScoringResult === scoringResult) {
          resolvedScoringResult = resolveIdentity(scoringResult);
        }
        const finalComponents =
          'componentResults' in scoringResult
            ? scoringResult.componentResults
            : flattenedComponentResults;
        // The retained occurrence can sit beneath a retained group,
        // not only in the root list: selecting a classifier nested
        // inside a grader group promotes it while the group holding
        // it stays in the list, and no immediate root entry resolves
        // to the classifier. The search therefore walks the retained
        // canonical tree, skipping the recorded copy subtrees
        // summaries skip, so a selection surviving only inside a
        // skipped copy records nothing.
        const promotedComponentPath = (() => {
          if (
            !(
              flattenedEntries.has(resolvedScoringResult) ||
              nestedSnapshot.has(resolvedScoringResult)
            ) ||
            !Array.isArray(finalComponents)
          ) {
            return undefined;
          }
          const selectedCanonical = canonicalWithSaved(
            resolvedScoringResult,
            identityResolve,
            savedCopyOriginals,
          );
          // The occurrence must be scored under the selected
          // component's assertion: the same entry beneath groups
          // carrying different expected classes is a different
          // observation under each, and recording the path to the
          // other class's occurrence would suppress the root
          // against an observation it does not duplicate. A
          // selected component with no assertion of its own keeps
          // the canonical match alone.
          const selectedAssertionKey = resolvedScoringResult.assertion
            ? effectiveAssertionKey(
                resolvedScoringResult.assertion,
                resolvedScoringResult.metadata?.renderedAssertionValue,
              )
            : undefined;
          const rootCopies = new Set(copyEntryIndexes ?? []);
          // Paths at or above a recorded nested copy entry: below
          // such a path the skipped indexes depend on the exact
          // occurrence path, so a shared subtree cannot be memoized
          // by identity there. Where no recorded entry sits in the
          // subtree, every occurrence of a shared entry searches the
          // same descendants, and memoizing it keeps a shared chain
          // from being walked once per path through it.
          const pathsWithNestedEntries = new Set<string>();
          for (const nestedPath of Object.keys(nestedCopyEntries)) {
            let prefix = nestedPath;
            while (prefix) {
              pathsWithNestedEntries.add(prefix);
              const dot = prefix.lastIndexOf('.');
              prefix = dot >= 0 ? prefix.slice(0, dot) : '';
            }
          }
          const ancestors = new Set<GradingResult>();
          const searched = new Map<GradingResult, Set<string>>();
          let cyclePrunes = 0;
          const stack: {
            node: GradingResult;
            path: string;
            inheritedContext?: InheritedAssertionContext;
            exit?: boolean;
            prunesAtEntry?: number;
          }[] = [];
          for (let index = finalComponents.length - 1; index >= 0; index--) {
            if (!rootCopies.has(index)) {
              stack.push({
                node: finalComponents[index],
                path: `${index}`,
                inheritedContext: undefined,
              });
            }
          }
          while (stack.length > 0) {
            const { node, path, inheritedContext, exit, prunesAtEntry } = stack.pop()!;
            if (!node || typeof node !== 'object') {
              continue;
            }
            const contextKey = occurrenceStateKey(node, inheritedContext);
            if (exit) {
              ancestors.delete(node);
              // A search that pruned a cycle back to an ancestor
              // may have missed the selection through that edge
              // under a different ancestor set, so only an unpruned
              // search memoizes the entry, and only for the
              // assertion context it searched under.
              if (prunesAtEntry === cyclePrunes && !pathsWithNestedEntries.has(path)) {
                let contexts = searched.get(node);
                if (!contexts) {
                  contexts = new Set();
                  searched.set(node, contexts);
                }
                contexts.add(contextKey);
              }
              continue;
            }
            if (ancestors.has(node)) {
              cyclePrunes++;
              continue;
            }
            if (searched.get(node)?.has(contextKey) && !pathsWithNestedEntries.has(path)) {
              continue;
            }
            if (
              canonicalWithSaved(node, resolveIdentity, savedCopyOriginals) === selectedCanonical &&
              (selectedAssertionKey === undefined ||
                occurrenceAssertionKey(node, inheritedContext) === selectedAssertionKey)
            ) {
              return path.split('.').map(Number);
            }
            ancestors.add(node);
            stack.push({
              node,
              path,
              inheritedContext,
              exit: true,
              prunesAtEntry: cyclePrunes,
            });
            if (Array.isArray(node.componentResults)) {
              const skippedIndexes = new Set(nestedCopyEntries[path] ?? []);
              const childInherited = childAssertionContext(node, inheritedContext);
              for (let index = node.componentResults.length - 1; index >= 0; index--) {
                if (!skippedIndexes.has(index)) {
                  stack.push({
                    node: node.componentResults[index],
                    path: `${path}.${index}`,
                    inheritedContext: childInherited,
                  });
                }
              }
            }
          }
          return undefined;
        })();
        const promotedComponentResult = promotedComponentPath !== undefined;
        // Embedded aggregates keep their promoted record only as
        // refreshed against the final list: a scorer that reordered
        // an embedded list staled its recorded path, and a scorer
        // that removed the selected occurrence left the embedded
        // root as the surviving occurrence. The same refresh
        // settles a supplied aggregate returned as the root, whose
        // selected occurrence gone records neither flag nor path
        // instead of letting a content search suppress the root
        // against an identical twin.
        if (Array.isArray(finalComponents)) {
          refreshPromotedSelections(
            finalComponents,
            copyEntryIndexes,
            nestedCopyEntries,
            promotedSelections,
            resolveIdentity,
            savedCopyOriginals,
            scoringResult,
            resolveLineage,
          );
        }
        const rootPromotedSelections = promotedSelections.get(
          canonicalWithSaved(resolvedScoringResult, identityResolve, savedCopyOriginals),
        );
        const rootPromotedSelection =
          rootPromotedSelections?.find(
            (entry) => entry.ownerAssertionKey === occurrenceStateKey(scoringResult, undefined),
          ) ?? rootPromotedSelections?.[0];
        const rootPromotedRefreshed =
          rootPromotedSelection !== undefined &&
          scoringResult.metadata?.promotedComponentResult === true &&
          Array.isArray(finalComponents);
        const rootPromotedPath = rootPromotedRefreshed
          ? findPromotedOccurrence(
              finalComponents as GradingResult[],
              rootPromotedSelection,
              '',
              // The returned root's retained list inherits the
              // context from above it (none at the root), not
              // the root's own scorer-supplied assertion:
              // starting in that assertion missed a selection
              // snapshotted with no context and cleared the
              // promoted flag, counting the child beside the
              // root.
              childAssertionContext(scoringResult, undefined),
              (listPath) =>
                new Set(
                  listPath === '' ? (copyEntryIndexes ?? []) : (nestedCopyEntries[listPath] ?? []),
                ),
              // Every path at or above a recorded nested entry,
              // as in refreshPromotedSelections: a shared subtree
              // searched under a skipped entry must not be marked
              // searched for its surviving occurrence elsewhere.
              new Set(
                Object.keys(nestedCopyEntries).flatMap((recordedPath) => {
                  const prefixes: string[] = [];
                  let prefix = recordedPath;
                  while (prefix) {
                    prefixes.push(prefix);
                    const dot = prefix.lastIndexOf('.');
                    prefix = dot >= 0 ? prefix.slice(0, dot) : '';
                  }
                  return prefixes;
                }),
              ),
              resolveIdentity,
              savedCopyOriginals,
            )
          : undefined;
        // The stamps have done their work; none reaches the stored
        // result, whether on a returned clone or a retained entry.
        provenance.strip([scoringResult, retained]);
        // The markers are provenance this method records, never values
        // the scoring function supplies.
        const {
          componentResultsFlattened: _suppliedMarker,
          componentResultsRawEntries: _suppliedRawEntries,
          componentResultsCopyEntries: _suppliedCopyEntries,
          componentResultsNestedCopyEntries: _suppliedNestedCopyEntries,
          componentResultCopyProvenance: _suppliedCopyProvenance,
          promotedComponentPath: suppliedPromotedComponentPath,
          promotedComponentResult: suppliedPromotedComponentResult,
          ...mergedMetadata
        } = mergeScoringMetadata(this.result.metadata, scoringResult, this.result.tokensUsed) ?? {};
        // An aggregate that already carries promoted provenance
        // keeps it when a scorer returns that aggregate with its
        // own component list: the root still duplicates a retained
        // child there. Any other supplied value is provenance this
        // method records, never a value the scorer supplies.
        const recordPromotedComponentResult =
          promotedComponentResult ||
          (suppliedPromotedComponentResult === true &&
            'componentResults' in scoringResult &&
            (!rootPromotedRefreshed || rootPromotedPath !== undefined) &&
            // A relative path names an occurrence outside the
            // aggregate it was recorded on. Returned as the root
            // with no retained occurrence inside its own list,
            // that occurrence is not in the final result and the
            // root is the surviving occurrence.
            !(
              Array.isArray(suppliedPromotedComponentPath) &&
              suppliedPromotedComponentPath[0] === -1 &&
              rootPromotedPath === undefined
            ));
        const copyProvenance = Array.isArray(finalComponents)
          ? recordedCopyProvenance(
              finalComponents,
              copyEntryIndexes,
              nestedCopyEntries,
              resolveIdentity,
              savedCopyOriginals,
            )
          : undefined;
        const recordPromotedComponentPath =
          promotedComponentPath ??
          (rootPromotedRefreshed
            ? rootPromotedPath
            : recordPromotedComponentResult &&
                Array.isArray(suppliedPromotedComponentPath) &&
                Array.isArray(finalComponents) &&
                resolveIndexPath(finalComponents, suppliedPromotedComponentPath)
              ? suppliedPromotedComponentPath
              : undefined);
        const hasProvenance =
          rawComponentList || copyEntryIndexes !== undefined || recordPromotedComponentResult;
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
                    ...(copyEntryIndexes !== undefined && {
                      componentResultsCopyEntries: copyEntryIndexes,
                      ...(rawEntryIndexes.length > 0 && {
                        componentResultsRawEntries: rawEntryIndexes,
                      }),
                    }),
                    ...(Object.keys(nestedCopyEntries).length > 0 && {
                      componentResultsNestedCopyEntries: nestedCopyEntries,
                    }),
                    ...(copyProvenance && { componentResultCopyProvenance: copyProvenance }),
                    ...(recordPromotedComponentResult && { promotedComponentResult: true }),
                    ...(recordPromotedComponentPath && {
                      promotedComponentPath: recordPromotedComponentPath,
                    }),
                  }
                : undefined,
          }),
        };
      } catch (err) {
        // The retained flattened list stands, with whatever edits the
        // scorer made in place before it threw. Record its copy roles
        // the same way a successful callback does: an edited copy no
        // longer matches its original by content, so leaving the list
        // to copy quotas scores the copy again beside the group that
        // holds the original. A list that cannot be read here keeps
        // the quota reading rather than masking the scorer error.
        const retained: GradingResult = {
          pass: true,
          score: 1,
          reason: '',
          componentResults: flattenedComponentResults,
        };
        try {
          const resolveRetained = provenance.resolverFor([retained]);
          const { rawComponentList, rawEntryIndexes, copyEntryIndexes, nestedCopyEntries } =
            scoringComponentProvenance(
              retained,
              flattenedComponentResults,
              flattenedEntries,
              flattenedCopyOrigins,
              nestedSnapshot,
              resolveRetained,
              savedCopyOriginals,
              // No conversion source exists on this path: the
              // scorer threw, so the retained list holds the
              // received entries and any clones it spliced in
              // place, which carry their stamps directly.
              (entry) => provenance.resolveLineage(entry),
            );
          refreshPromotedSelections(
            flattenedComponentResults,
            copyEntryIndexes,
            nestedCopyEntries,
            promotedSelections,
            resolveRetained,
            savedCopyOriginals,
          );
          const copyProvenance = recordedCopyProvenance(
            flattenedComponentResults,
            copyEntryIndexes,
            nestedCopyEntries,
            resolveRetained,
            savedCopyOriginals,
          );
          if (rawComponentList || copyEntryIndexes !== undefined) {
            this.result = {
              ...this.result,
              metadata: {
                ...this.result.metadata,
                ...(rawComponentList && { componentResultsFlattened: false }),
                ...(copyEntryIndexes !== undefined && {
                  componentResultsCopyEntries: copyEntryIndexes,
                  ...(rawEntryIndexes.length > 0 && {
                    componentResultsRawEntries: rawEntryIndexes,
                  }),
                }),
                ...(Object.keys(nestedCopyEntries).length > 0 && {
                  componentResultsNestedCopyEntries: nestedCopyEntries,
                }),
                ...(copyProvenance && { componentResultCopyProvenance: copyProvenance }),
              },
            };
          }
        } catch {
          // Copy roles stay unrecorded; cleanup below still runs.
        }
        provenance.strip([
          retained,
          ...(scoringReturn && typeof scoringReturn === 'object'
            ? [scoringReturn as GradingResult]
            : []),
        ]);
        this.result.pass = false;
        this.result.score = 0;
        this.result.reason = `Scoring function error: ${(err as Error).message}`;
      }
    } else if (
      flattenedCopyOrigins.size > 0 ||
      flattenedComponentResults.some(
        (entry) => entry && typeof entry === 'object' && flattenedCopyOriginals.has(entry),
      )
    ) {
      // No scoring function ran, so the flattened list stands as
      // emitted. Record its copy roles anyway: this result can be
      // embedded as a component of an outer aggregation, as when a
      // JS grader returns a runAssertions result containing an
      // assert-set, and without recorded roles summaries cannot
      // tell this already flattened list from a raw list a custom
      // grader returned, so they score both a nested classifier and
      // its flattened sibling. A result that emitted no copies
      // holds no duplicate occurrence and records nothing, keeping
      // its metadata as it was. Nested lists inside the retained
      // entries get the same recording a scorer run would leave.
      const savedCopyOriginals = snapshotSavedNestedCopyOriginals(flattenedComponentResults);
      const receivedSnapshot = snapshotNestedComponentLists(flattenedComponentResults);
      // Incoming copies carry registered lineage from the
      // aggregation that emitted them: count their originating
      // occurrences beside this call's emitted copies, or a
      // multi-group allowance collapses and an emitted copy
      // beside an incoming copy reads genuine.
      const unscoredCopyOrigins = new Map(flattenedCopyOrigins);
      {
        const seenIncoming = new WeakSet<GradingResult>();
        const incomingStack: {
          entry: GradingResult;
          supported?: boolean;
          depth: number;
        }[] = flattenedComponentResults.map((entry) => ({ entry, depth: 0 }));
        while (incomingStack.length > 0) {
          const { entry, supported, depth } = incomingStack.pop()!;
          if (!entry || typeof entry !== 'object' || seenIncoming.has(entry)) {
            continue;
          }
          seenIncoming.add(entry);
          // A lone incoming copy in its holder is the
          // surviving occurrence: counting its origin would
          // make this call's emitted copy genuine beside it.
          const supportedIncoming = supported !== false;
          if (
            depth <= 1 &&
            supportedIncoming &&
            !unscoredCopyOrigins.has(entry) &&
            flattenedCopyOriginals.has(entry)
          ) {
            const origin = flattenedCopyOriginParents.get(entry);
            const parent =
              origin?.parent.deref() ?? origin?.canonical ?? entryCanonicalSurrogate(entry);
            const original = origin?.slotEntry?.deref() ?? flattenedOriginal(entry) ?? entry;
            unscoredCopyOrigins.set(entry, { parent, original });
          }
          if (depth === 0 && Array.isArray(entry.componentResults)) {
            const childSet = new WeakSet<GradingResult>();
            for (const child of entry.componentResults) {
              if (child && typeof child === 'object') {
                childSet.add(child);
              }
            }
            for (const child of entry.componentResults) {
              if (!child || typeof child !== 'object') {
                continue;
              }
              const original =
                flattenedCopyOriginParents.get(child)?.slotEntry?.deref() ??
                flattenedOriginal(child);
              incomingStack.push({
                entry: child,
                supported: original !== undefined && childSet.has(original),
                depth: depth + 1,
              });
            }
          }
        }
      }
      const resolvedRoles = resolveCopyRoles(
        flattenedComponentResults,
        (entry) =>
          flattenedCopyOrigins.has(entry) ||
          flattenedCopyOriginals.has(entry) ||
          isSavedCopyEntry(entry, savedCopyOriginals),
        new Set(),
        identityResolve,
        savedCopyOriginals,
        new Set(receivedSnapshot.keys()),
        receivedSnapshot,
        unscoredCopyOrigins,
      );
      const copyEntryIndexes = [...resolvedRoles.copyEntryIndexes];
      const nestedCopyEntries = resolvedRoles.nestedCopyEntries;
      // A root copy emitted from an incoming copy that is
      // itself skipped inside its holder duplicates that
      // skipped occurrence, not a surviving evaluation:
      // record it beside the nested skip.
      if (unscoredCopyOrigins.size > flattenedCopyOrigins.size) {
        const nestedSkippedEntries = new Set<GradingResult>();
        for (const [path, indexes] of Object.entries(nestedCopyEntries)) {
          let owner: GradingResult | undefined;
          for (const part of path.split('.')) {
            const segment = Number(part);
            owner =
              owner === undefined
                ? flattenedComponentResults[segment]
                : owner.componentResults?.[segment];
            if (!owner) {
              break;
            }
          }
          for (const index of indexes) {
            const entry = owner?.componentResults?.[index];
            if (entry) {
              nestedSkippedEntries.add(entry);
            }
          }
        }
        // Key every bucket by canonical identity plus the
        // effective assertion context: cat- and dog-labelled
        // copies of one shared original are different
        // observations, and a skip resolved for one context
        // must never transfer to the other.
        const contextIdOf = (entry: GradingResult): number =>
          assertionKeyId(occurrenceAssertionKey(entry, undefined));
        const incomingAllowance = new Map<GradingResult, Map<number, Set<GradingResult>>>();
        for (const [copy, origin] of unscoredCopyOrigins) {
          if (flattenedCopyOrigins.has(copy)) {
            continue;
          }
          const canonical = canonicalWithSaved(copy, identityResolve, savedCopyOriginals);
          let byContext = incomingAllowance.get(canonical);
          if (!byContext) {
            byContext = new Map();
            incomingAllowance.set(canonical, byContext);
          }
          const contextId = contextIdOf(copy);
          let parents = byContext.get(contextId);
          if (!parents) {
            parents = new Set();
            byContext.set(contextId, parents);
          }
          parents.add(origin.parent);
        }
        const skippedCanonicals = new Map<GradingResult, Set<number>>();
        for (const entry of [
          ...nestedSkippedEntries,
          ...copyEntryIndexes.map((i) => flattenedComponentResults[i]),
        ]) {
          if (!entry || typeof entry !== 'object') {
            continue;
          }
          const canonical = canonicalWithSaved(entry, identityResolve, savedCopyOriginals);
          let contexts = skippedCanonicals.get(canonical);
          if (!contexts) {
            contexts = new Set();
            skippedCanonicals.set(canonical, contexts);
          }
          contexts.add(contextIdOf(entry));
        }
        const copyEntryIndexSet = new Set(copyEntryIndexes);
        flattenedComponentResults.forEach((entry, index) => {
          if (
            entry &&
            typeof entry === 'object' &&
            !copyEntryIndexSet.has(index) &&
            flattenedCopyOrigins.has(entry)
          ) {
            const canonical = canonicalWithSaved(entry, identityResolve, savedCopyOriginals);
            const contextId = contextIdOf(entry);
            if (
              incomingAllowance.get(canonical)?.get(contextId)?.size === 1 &&
              skippedCanonicals.get(canonical)?.has(contextId)
            ) {
              copyEntryIndexes.push(index);
              copyEntryIndexSet.add(index);
            }
          }
        });
        // Earliest incoming copies are the genuine
        // occurrences, later ones the duplicates, matching
        // the scored reading of the same list.
        const incomingByCanonical = new Map<GradingResult, Map<number, number[]>>();
        flattenedComponentResults.forEach((entry, index) => {
          if (
            entry &&
            typeof entry === 'object' &&
            !flattenedCopyOrigins.has(entry) &&
            flattenedCopyOriginals.has(entry)
          ) {
            const canonical = canonicalWithSaved(entry, identityResolve, savedCopyOriginals);
            let byContext = incomingByCanonical.get(canonical);
            if (!byContext) {
              byContext = new Map();
              incomingByCanonical.set(canonical, byContext);
            }
            const contextId = contextIdOf(entry);
            const indexes = byContext.get(contextId) ?? [];
            indexes.push(index);
            byContext.set(contextId, indexes);
          }
        });
        for (const byContext of incomingByCanonical.values()) {
          for (const indexes of byContext.values()) {
            const skipped = indexes.filter((index) => copyEntryIndexSet.has(index));
            if (skipped.length === 0 || skipped.length === indexes.length) {
              continue;
            }
            const genuineCount = indexes.length - skipped.length;
            for (const index of skipped) {
              copyEntryIndexSet.delete(index);
            }
            for (const index of indexes.slice(genuineCount)) {
              copyEntryIndexSet.add(index);
            }
          }
        }
        copyEntryIndexes.length = 0;
        copyEntryIndexes.push(...[...copyEntryIndexSet].sort((a, b) => a - b));
      }
      // An external promoted path recorded against a previous
      // holder can detach from that holder when only the
      // embedded aggregate is passed to a new aggregation:
      // the path then resolves in the new flattened list to
      // a recorded copy (the independent twin flattening
      // emitted), and calibration would suppress the
      // surviving promoted verdict against the wrong
      // execution. A recorded copy is never the surviving
      // selected occurrence, so clear such a promotion
      // before retaining the new list.
      {
        const rootCopyIndexes = new Set(copyEntryIndexes);
        // Parent-linked frames, with path strings built only
        // for an external promotion actually found: copying
        // the ancestor chain (or its path) for every pending
        // child made deep/wide results quadratic even with
        // no promoted results at all.
        interface WalkFrame {
          node: GradingResult;
          parentList: GradingResult[];
          index: number;
          parent?: WalkFrame;
        }
        const framePath = (frame: WalkFrame): string => {
          const segments: number[] = [];
          for (let current: WalkFrame | undefined = frame; current; current = current.parent) {
            segments.push(current.index);
          }
          return segments.reverse().join('.');
        };
        const walkStack: WalkFrame[] = [];
        for (let index = flattenedComponentResults.length - 1; index >= 0; index--) {
          walkStack.push({
            node: flattenedComponentResults[index],
            parentList: flattenedComponentResults,
            index,
          });
        }
        // Clearing writes a replacement owner into its parent
        // list, but a nested parent list can still belong to
        // the previous result (flattening retains entries by
        // reference): writing there rewrites the original
        // holder and throws on a frozen child array. Clone
        // the holder spine first, sharing one clone per list
        // and holder across owners in the same list.
        const clonedLists = new WeakMap<GradingResult[], GradingResult[]>();
        const clonedHolders = new WeakMap<GradingResult, GradingResult>();
        const replaceOnClonedSpine = (frame: WalkFrame, replacement: GradingResult): void => {
          const clonedChildList = Array.isArray(frame.node.componentResults)
            ? clonedLists.get(frame.node.componentResults)
            : undefined;
          if (clonedChildList) {
            replacement = { ...replacement, componentResults: clonedChildList };
          }
          clonedHolders.set(frame.node, replacement);
          const chain: WalkFrame[] = [];
          for (let current: WalkFrame | undefined = frame; current; current = current.parent) {
            chain.push(current);
          }
          let child = replacement;
          for (const link of chain) {
            if (link.parentList === flattenedComponentResults) {
              flattenedComponentResults[link.index] = child;
              return;
            }
            let list = clonedLists.get(link.parentList);
            if (!list) {
              list = [...link.parentList];
              clonedLists.set(link.parentList, list);
            }
            list[link.index] = child;
            const holder = link.parent!.node;
            let holderClone = clonedHolders.get(holder);
            if (holderClone) {
              holderClone.componentResults = list;
            } else {
              holderClone = { ...holder, componentResults: list };
              clonedHolders.set(holder, holderClone);
            }
            child = holderClone;
          }
        };
        const seenWalk = new Set<GradingResult>();
        while (walkStack.length > 0) {
          const frame = walkStack.pop()!;
          const { node } = frame;
          if (!node || typeof node !== 'object' || seenWalk.has(node)) {
            continue;
          }
          seenWalk.add(node);
          const promotedPath = node.metadata?.promotedComponentPath;
          if (
            node.metadata?.promotedComponentResult === true &&
            Array.isArray(promotedPath) &&
            promotedPath[0] === -1
          ) {
            let holderFrame: WalkFrame | undefined = frame;
            let segmentIndex = 0;
            while (segmentIndex < promotedPath.length && promotedPath[segmentIndex] === -1) {
              holderFrame = holderFrame?.parent;
              segmentIndex++;
            }
            const holder = holderFrame?.node;
            let list: GradingResult[] | undefined =
              segmentIndex > 0 && holder === undefined
                ? flattenedComponentResults
                : holder && Array.isArray(holder.componentResults)
                  ? holder.componentResults
                  : undefined;
            let listPath = holderFrame === undefined ? '' : framePath(holderFrame);
            let terminalIsRecordedCopy = false;
            let resolved = list !== undefined;
            for (; resolved && segmentIndex < promotedPath.length; segmentIndex++) {
              const segment = promotedPath[segmentIndex];
              if (!Number.isInteger(segment) || segment < 0 || !list?.[segment]) {
                resolved = false;
                break;
              }
              // Any skipped segment, not only the terminal:
              // a path crossing a recorded group copy names
              // a subtree traversal skips, so the stale
              // promotion suppresses the surviving verdict
              // against an occurrence that never scores.
              if (
                listPath === ''
                  ? rootCopyIndexes.has(segment)
                  : (nestedCopyEntries[listPath] ?? []).includes(segment)
              ) {
                terminalIsRecordedCopy = true;
              }
              const entry = list[segment];
              listPath = listPath ? `${listPath}.${segment}` : `${segment}`;
              list = Array.isArray(entry.componentResults) ? entry.componentResults : undefined;
            }
            if (resolved && terminalIsRecordedCopy) {
              const metadata = { ...node.metadata };
              delete metadata.promotedComponentResult;
              delete metadata.promotedComponentPath;
              replaceOnClonedSpine(frame, { ...node, metadata });
            }
          }
          if (Array.isArray(node.componentResults)) {
            for (let childIndex = node.componentResults.length - 1; childIndex >= 0; childIndex--) {
              walkStack.push({
                node: node.componentResults[childIndex],
                parentList: node.componentResults,
                index: childIndex,
                parent: frame,
              });
            }
          }
        }
      }
      if (copyEntryIndexes.length > 0 || Object.keys(nestedCopyEntries).length > 0) {
        const copyProvenance = recordedCopyProvenance(
          flattenedComponentResults,
          copyEntryIndexes,
          nestedCopyEntries,
          identityResolve,
          savedCopyOriginals,
        );
        this.result = {
          ...this.result,
          metadata: {
            ...this.result.metadata,
            componentResultsCopyEntries: copyEntryIndexes,
            ...(Object.keys(nestedCopyEntries).length > 0 && {
              componentResultsNestedCopyEntries: nestedCopyEntries,
            }),
            ...(copyProvenance && { componentResultCopyProvenance: copyProvenance }),
          },
        };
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
