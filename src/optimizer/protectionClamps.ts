export type ProtectionClampsMode = 'off' | 'auto' | 'always';
export type ProtectionStage = 'off' | 'tfidf' | 'counterfactual';

export const COUNTERFACTUAL_CLAMPS_PASS_RATE_THRESHOLD = 0.85;
export const MAX_PROTECTION_CLAMPS = 4;
export const MAX_KNOCKOUT_CLAUSES = 3;
export const MAX_KNOCKOUT_PROBES = 6;

const WORD_TOKEN_REGEX = /[a-z0-9_]+/g;
const TEMPLATE_TAG_REGEX = /\{\{|\}\}|\{%|%\}/;
const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

export interface ClampCandidateRow {
  error?: string | null;
  gradingResult?: {
    componentResults?: Array<{
      assertion?: { type?: string } | null;
      pass: boolean;
    }> | null;
    reason?: string | null;
  } | null;
  response?: { output?: unknown } | null;
  score: number;
  success: boolean;
  testCase?: { description?: string | null } | null;
  testIdx: number;
  vars?: Record<string, unknown> | null;
}

function safeSerialize(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

export interface PromptClause {
  editable: boolean;
  index: number;
  label: string;
  lineIndex: number;
  text: string;
}

export interface SelectedProtectionClamp<TRow extends ClampCandidateRow = ClampCandidateRow> {
  clampReason: string;
  flippedClauses: string[];
  result: TRow;
}

export interface ProtectionDiagnostics {
  flippedProbeCount: number;
  guidance: string;
  passRate: number;
  probeEvalCount: number;
  probedClauses: Array<{
    failAffinity: number;
    flippedCount: number;
    label: string;
    preview: string;
  }>;
  stage: Exclude<ProtectionStage, 'off'>;
  targetClause?: string;
}

export function normalizeProtectionClampsMode(
  mode: boolean | ProtectionClampsMode | undefined,
): ProtectionClampsMode {
  if (mode === undefined || mode === false || mode === 'off') {
    return 'off';
  }
  if (mode === true || mode === 'auto') {
    return 'auto';
  }
  if (mode === 'always') {
    return 'always';
  }
  throw new Error('protectionClamps must be one of: off, auto, always.');
}

function normalizePromptKey(prompt: string): string {
  return prompt.trim().replace(/\s+/g, ' ');
}

function splitMix64(value: bigint): bigint {
  let x = (value + 0x9e3779b97f4a7c15n) & MASK_64;
  x = ((x ^ (x >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  x = ((x ^ (x >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  return (x ^ (x >> 31n)) & MASK_64;
}

export function hashPrompt64(prompt: string): bigint {
  const normalized = normalizePromptKey(prompt);
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= BigInt(normalized.charCodeAt(i));
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  const mixed = splitMix64(hash);
  return mixed === 0n ? 1n : mixed;
}

export function popcount64(mask: bigint): number {
  let x = mask & MASK_64;
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count += 1;
  }
  return count;
}

/**
 * O(1) cross-round Tabu memory preventing `promptfoo optimize` from re-evaluating
 * candidate rewrites that were already tested and rejected in earlier rounds.
 */
export class PromptTabuSet {
  private readonly hashes = new Set<bigint>();
  private readonly keys = new Set<string>();

  add(prompt: string): boolean {
    const key = normalizePromptKey(prompt);
    if (!key || this.keys.has(key)) {
      return false;
    }
    this.keys.add(key);
    this.hashes.add(hashPrompt64(key));
    return true;
  }

  has(prompt: string): boolean {
    const key = normalizePromptKey(prompt);
    if (!key) {
      return false;
    }
    if (!this.hashes.has(hashPrompt64(key))) {
      return false;
    }
    return this.keys.has(key);
  }

  get size(): number {
    return this.keys.size;
  }
}

export function parsePromptClauses(rawPrompt: string): PromptClause[] {
  const lines = rawPrompt.split('\n');
  const clauses: PromptClause[] = [];
  let editableOrdinal = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const text = lines[lineIndex];
    const trimmed = text.trim();
    const isCodeFence = trimmed.startsWith('```') || trimmed === '---';
    const hasTemplateTag = TEMPLATE_TAG_REGEX.test(trimmed);
    const alphaNumericLength = trimmed.replace(/[^a-zA-Z0-9]+/g, '').length;
    const editable = !isCodeFence && !hasTemplateTag && alphaNumericLength >= 10;

    if (editable) {
      editableOrdinal += 1;
    }
    clauses.push({
      index: clauses.length,
      lineIndex,
      label: editable ? `L${lineIndex + 1} (#${editableOrdinal})` : `L${lineIndex + 1}`,
      text,
      editable,
    });
  }

  return clauses;
}

export function buildMutedClausePrompt(clauses: PromptClause[], clauseIndex: number): string {
  return clauses
    .filter((clause) => clause.index !== clauseIndex)
    .map((clause) => clause.text)
    .join('\n');
}

function extractFeatures(text: string): Map<string, number> {
  const words = text.toLowerCase().match(WORD_TOKEN_REGEX) ?? [];
  const counts = new Map<string, number>();
  for (let i = 0; i < words.length; i += 1) {
    const unigram = `w:${words[i]}`;
    counts.set(unigram, (counts.get(unigram) ?? 0) + 1);
    if (i + 1 < words.length) {
      const bigram = `b:${words[i]}_${words[i + 1]}`;
      counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
    }
  }
  return counts;
}

function buildTfidfVectors(texts: string[]): Array<Map<string, number>> {
  const n = texts.length;
  const rawDocs = texts.map(extractFeatures);
  const docFreq = new Map<string, number>();

  for (const doc of rawDocs) {
    for (const term of doc.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }

  return rawDocs.map((doc) => {
    const vec = new Map<string, number>();
    let normSq = 0;
    for (const [term, count] of doc.entries()) {
      const df = docFreq.get(term) ?? 1;
      const idf = Math.log((1 + n) / (1 + df)) + 1;
      const weight = (1 + Math.log(count)) * idf;
      vec.set(term, weight);
      normSq += weight * weight;
    }
    const norm = normSq > 0 ? Math.sqrt(normSq) : 1;
    for (const [term, weight] of vec.entries()) {
      vec.set(term, weight / norm);
    }
    return vec;
  });
}

function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let sum = 0;
  for (const [term, weight] of smaller.entries()) {
    const other = larger.get(term);
    if (other !== undefined) {
      sum += weight * other;
    }
  }
  return sum;
}

function rowInputText(row: ClampCandidateRow): string {
  const varsText = safeSerialize(row.vars ?? {});
  const descText = typeof row.testCase?.description === 'string' ? row.testCase.description : '';
  return `${varsText} ${descText}`.trim();
}

function rowFailureText(row: ClampCandidateRow): string {
  const input = rowInputText(row);
  const output = safeSerialize(row.response?.output ?? '');
  const reason = row.gradingResult?.reason ?? row.error ?? '';
  return `${input} ${output} ${reason}`.trim();
}

function rowBucketSignature(row: ClampCandidateRow): string {
  if (!row.success) {
    const assertionTypes =
      row.gradingResult?.componentResults
        ?.filter((comp) => !comp.pass)
        .map((comp) => comp.assertion?.type ?? 'assert')
        .join(',') || '';
    const reasonPrefix = (row.gradingResult?.reason ?? row.error ?? 'fail')
      .trim()
      .toLowerCase()
      .slice(0, 48);
    return `${assertionTypes}:${reasonPrefix}`;
  }

  const output = safeSerialize(row.response?.output ?? '')
    .trim()
    .slice(0, 48);
  const desc = typeof row.testCase?.description === 'string' ? row.testCase.description : '';
  return `${output}|${desc}`;
}

export function sampleStratifiedFailures<TRow extends ClampCandidateRow>(
  failures: TRow[],
  maxCount: number,
): TRow[] {
  if (failures.length <= maxCount) {
    return [...failures];
  }

  const buckets = new Map<string, TRow[]>();
  for (const row of failures) {
    const key = rowBucketSignature(row);
    const list = buckets.get(key);
    if (list) {
      list.push(row);
    } else {
      buckets.set(key, [row]);
    }
  }

  const selected: TRow[] = [];
  const queues = Array.from(buckets.values());
  while (selected.length < maxCount) {
    let addedInPass = false;
    for (const queue of queues) {
      const next = queue.shift();
      if (next) {
        selected.push(next);
        addedInPass = true;
        if (selected.length >= maxCount) {
          break;
        }
      }
    }
    if (!addedInPass) {
      break;
    }
  }

  return selected;
}

/**
 * Stage 1 (< 85% pass rate): $0 zero-token TF-IDF nearest passing boundary guards
 * with light output-bucket diversity preference.
 */
export function selectTfidfNearestPassingClamps<TRow extends ClampCandidateRow>(
  failures: ClampCandidateRow[],
  successes: TRow[],
  maxCount: number = MAX_PROTECTION_CLAMPS,
): Array<SelectedProtectionClamp<TRow>> {
  if (successes.length === 0 || maxCount <= 0) {
    return [];
  }
  if (failures.length === 0) {
    return successes.slice(0, maxCount).map((result) => ({
      result,
      flippedClauses: [],
      clampReason: 'Passing regression guard',
    }));
  }

  const texts = [...failures.map(rowInputText), ...successes.map(rowInputText)];
  const vectors = buildTfidfVectors(texts);
  const failVectors = vectors.slice(0, failures.length);
  const passVectors = vectors.slice(failures.length);

  const scored = successes.map((row, idx) => {
    const pVec = passVectors[idx];
    let maxSim = 0;
    let sumSim = 0;
    for (const fVec of failVectors) {
      const sim = cosineSimilarity(pVec, fVec);
      if (sim > maxSim) {
        maxSim = sim;
      }
      sumSim += sim;
    }
    const meanSim = sumSim / failVectors.length;
    return {
      row,
      idx,
      bucket: rowBucketSignature(row),
      score: 0.75 * maxSim + 0.25 * meanSim,
    };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const selected: Array<SelectedProtectionClamp<TRow>> = [];
  const usedBuckets = new Set<string>();
  const remaining = [...scored];

  while (selected.length < maxCount && remaining.length > 0) {
    let bestPos = 0;
    let bestAdjusted = Number.NEGATIVE_INFINITY;
    const windowLen = Math.min(25, remaining.length);
    for (let i = 0; i < windowLen; i += 1) {
      const bonus = usedBuckets.has(remaining[i].bucket) ? 0 : 0.04;
      const adjusted = remaining[i].score + bonus;
      if (adjusted > bestAdjusted) {
        bestAdjusted = adjusted;
        bestPos = i;
      }
    }
    const [chosen] = remaining.splice(bestPos, 1);
    usedBuckets.add(chosen.bucket);
    selected.push({
      result: chosen.row,
      flippedClauses: [],
      clampReason: 'Nearest passing boundary guard (TF-IDF)',
    });
  }

  return selected;
}

export function rankEditableClausesByFailureAffinity(
  clauses: PromptClause[],
  failures: ClampCandidateRow[],
  maxClauses: number = MAX_KNOCKOUT_CLAUSES,
): Array<{ affinity: number; clause: PromptClause }> {
  const editable = clauses.filter((clause) => clause.editable);
  if (editable.length === 0 || maxClauses <= 0) {
    return [];
  }
  if (failures.length === 0) {
    return editable.slice(0, maxClauses).map((clause) => ({ clause, affinity: 0 }));
  }

  const failureBlob = failures.map(rowFailureText).join(' ');
  const vectors = buildTfidfVectors([failureBlob, ...editable.map((clause) => clause.text)]);
  const failVec = vectors[0];

  const ranked = editable.map((clause, pos) => {
    const sim = cosineSimilarity(failVec, vectors[pos + 1]);
    // Scale into integer affinity points (+F_g >= 1 when non-zero) for signed-valence scoring
    const affinity = Math.round(sim * 100);
    return { clause, affinity };
  });

  ranked.sort((a, b) => b.affinity - a.affinity || a.clause.index - b.clause.index);
  return ranked.slice(0, maxClauses);
}

function buildSensitivityBitmasks(
  knockoutPassMatrix: boolean[][],
  clauseCount: number,
  probeCount: number,
): { probeClauseMasks: bigint[]; sensMasks: bigint[]; unionSens: bigint } {
  const sensMasks: bigint[] = Array.from({ length: clauseCount }, () => 0n);
  const probeClauseMasks: bigint[] = Array.from({ length: probeCount }, () => 0n);
  let unionSens = 0n;

  for (let g = 0; g < clauseCount; g += 1) {
    const row = knockoutPassMatrix[g] ?? [];
    for (let k = 0; k < probeCount; k += 1) {
      if ((row[k] ?? true) === false) {
        sensMasks[g] |= 1n << BigInt(k);
        probeClauseMasks[k] |= 1n << BigInt(g);
      }
    }
    unionSens |= sensMasks[g];
  }

  return { sensMasks, probeClauseMasks, unionSens };
}

function greedyMinSetCoverProbes(params: {
  buckets: string[];
  maxCount: number;
  probeClauseMasks: bigint[];
  probeCount: number;
  targetSensMask: bigint;
}): number[] {
  const pickedIndices: number[] = [];
  let coveredClauses = 0n;
  const usedBuckets = new Set<string>();
  const taken = new Set<number>();
  const limit = Math.min(params.maxCount, params.probeCount);

  while (pickedIndices.length < limit) {
    let bestK = -1;
    let bestGain = Number.NEGATIVE_INFINITY;

    for (let k = 0; k < params.probeCount; k += 1) {
      if (taken.has(k)) {
        continue;
      }
      const pBit = 1n << BigInt(k);
      const newlyCovered = popcount64(params.probeClauseMasks[k] & ~coveredClauses);
      const flipsTarget = (params.targetSensMask & pBit) === 0n ? 0 : 1;
      const fragility = popcount64(params.probeClauseMasks[k]);
      const unseenBucket = usedBuckets.has(params.buckets[k]) ? 0 : 1;

      const gain =
        newlyCovered * 100 + flipsTarget * 40 + fragility * 10 + unseenBucket * 5 - k * 0.01;
      if (gain > bestGain) {
        bestGain = gain;
        bestK = k;
      }
    }

    if (bestK < 0) {
      break;
    }
    taken.add(bestK);
    pickedIndices.push(bestK);
    coveredClauses |= params.probeClauseMasks[bestK];
    usedBuckets.add(params.buckets[bestK]);
  }

  return pickedIndices;
}

/**
 * Stage 2 (>= 85% pass rate): 64-bit BigInt sensitivity bitmask + greedy bitwise
 * min-set-cover selector over single-clause knockout probe results.
 */
export function selectCounterfactualClampsBitwise<TRow extends ClampCandidateRow>(params: {
  knockoutPassMatrix: boolean[][];
  maxClauses?: number;
  maxCount?: number;
  probedClauses: Array<{ affinity: number; clause: PromptClause }>;
  probes: TRow[];
}): {
  clamps: Array<SelectedProtectionClamp<TRow>>;
  flippedProbeCount: number;
  probedClauseSummaries: ProtectionDiagnostics['probedClauses'];
  sensMasks: bigint[];
  targetClause?: PromptClause;
} {
  const maxCount = params.maxCount ?? MAX_PROTECTION_CLAMPS;
  const probes = params.probes.slice(0, 64);
  const K = probes.length;
  const G = params.probedClauses.length;

  if (K === 0 || maxCount <= 0) {
    return {
      clamps: [],
      flippedProbeCount: 0,
      probedClauseSummaries: [],
      sensMasks: [],
    };
  }

  const { sensMasks, probeClauseMasks, unionSens } = buildSensitivityBitmasks(
    params.knockoutPassMatrix,
    G,
    K,
  );
  const passClampCounts = sensMasks.map(popcount64);
  let targetPos = 0;
  let bestValence = Number.NEGATIVE_INFINITY;
  for (let g = 0; g < G; g += 1) {
    const valence =
      params.probedClauses[g].affinity -
      0.5 * passClampCounts[g] +
      (passClampCounts[g] > 0 ? 5 : 0);
    if (valence > bestValence) {
      bestValence = valence;
      targetPos = g;
    }
  }

  const targetClause = G > 0 ? params.probedClauses[targetPos].clause : undefined;
  const pickedIndices = greedyMinSetCoverProbes({
    buckets: probes.map(rowBucketSignature),
    maxCount,
    probeClauseMasks,
    probeCount: K,
    targetSensMask: G > 0 ? sensMasks[targetPos] : 0n,
  });

  const clamps: Array<SelectedProtectionClamp<TRow>> = pickedIndices.map((k) => {
    const flippedClauses = params.probedClauses
      .filter((_, g) => (probeClauseMasks[k] & (1n << BigInt(g))) !== 0n)
      .map((entry) => entry.clause.label);
    const clampReason =
      flippedClauses.length > 0
        ? `Flipped PASS -> FAIL when muting ${flippedClauses.join(', ')}`
        : 'Nearest passing boundary guard (TF-IDF)';
    return {
      result: probes[k],
      flippedClauses,
      clampReason,
    };
  });

  const probedClauseSummaries: ProtectionDiagnostics['probedClauses'] = params.probedClauses.map(
    (entry, g) => ({
      label: entry.clause.label,
      preview: entry.clause.text.trim().slice(0, 72),
      failAffinity: entry.affinity,
      flippedCount: passClampCounts[g],
    }),
  );

  return {
    clamps,
    flippedProbeCount: popcount64(unionSens),
    probedClauseSummaries,
    sensMasks,
    targetClause,
  };
}
