export type ProtectionClampsMode = 'off' | 'auto' | 'always';

export const COUNTERFACTUAL_CLAMPS_THRESHOLD = 0.85;
export const MAX_PROTECTION_CLAMPS = 4;
export const MAX_KNOCKOUT_LINES = 3;
export const MAX_KNOCKOUT_PROBES = 6;

const WORD_REGEX = /[a-z0-9_]+/g;

export interface ClampCandidateRow {
  error?: string | null;
  gradingResult?: { reason?: string | null } | null;
  response?: { output?: unknown } | null;
  testCase?: { description?: string | null } | null;
  vars?: Record<string, unknown> | null;
}

export interface EditablePromptLine {
  lineIndex: number;
  text: string;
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

export function normalizePromptKey(prompt: string): string {
  return prompt.replace(/\r\n/g, '\n').trim();
}

function asText(value: unknown): string {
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

function rowInputText(row: ClampCandidateRow): string {
  const desc = typeof row.testCase?.description === 'string' ? row.testCase.description : '';
  return `${asText(row.vars ?? {})} ${desc}`.trim();
}

function rowFailureText(row: ClampCandidateRow): string {
  const reason = row.gradingResult?.reason ?? row.error ?? '';
  return `${rowInputText(row)} ${asText(row.response?.output ?? '')} ${reason}`.trim();
}

function isStructuredJsonPrompt(rawPrompt: string): boolean {
  const trimmed = rawPrompt.trim();
  return (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  );
}

export function extractEditablePromptLines(rawPrompt: string): EditablePromptLine[] {
  if (isStructuredJsonPrompt(rawPrompt)) {
    return [];
  }
  const editable: EditablePromptLine[] = [];
  const lines = rawPrompt.split('\n');
  let inFence = false;
  let tagDepth = 0;
  let blockDepth = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const text = lines[lineIndex];
    const trimmed = text.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    const opens = (trimmed.match(/\{\{|\{%/g) ?? []).length;
    const closes = (trimmed.match(/\}\}|%\}/g) ?? []).length;
    const blockOpens = (trimmed.match(/\{%-?\s*(?:if|for|block|macro|raw)\b/g) ?? []).length;
    const blockCloses = (trimmed.match(/\{%-?\s*end(?:if|for|block|macro|raw)\b/g) ?? []).length;
    const touchesTemplate =
      tagDepth > 0 || blockDepth > 0 || opens > 0 || closes > 0 || blockOpens > 0;
    tagDepth = Math.max(0, tagDepth + opens - closes);
    blockDepth = Math.max(0, blockDepth + blockOpens - blockCloses);

    const alphaNumLen = trimmed.replace(/[^a-zA-Z0-9]+/g, '').length;
    if (!inFence && !touchesTemplate && trimmed !== '---' && alphaNumLen >= 10) {
      editable.push({ lineIndex, text });
    }
  }
  return editable;
}

export function mutePromptLine(rawPrompt: string, lineIndex: number): string {
  return rawPrompt
    .split('\n')
    .filter((_, idx) => idx !== lineIndex)
    .join('\n');
}

function buildTfidfVectors(texts: string[]): Array<Map<string, number>> {
  const docs = texts.map((text) => {
    const counts = new Map<string, number>();
    for (const word of text.toLowerCase().match(WORD_REGEX) ?? []) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    return counts;
  });

  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const term of doc.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  return docs.map((doc) => {
    const vec = new Map<string, number>();
    let normSq = 0;
    for (const [term, count] of doc.entries()) {
      const weight = count * (Math.log((1 + texts.length) / (1 + (df.get(term) ?? 1))) + 1);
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

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let sum = 0;
  for (const [term, weight] of small.entries()) {
    sum += weight * (large.get(term) ?? 0);
  }
  return sum;
}

export function selectTfidfClamps<TRow extends ClampCandidateRow>(
  failures: ClampCandidateRow[],
  successes: TRow[],
  maxCount: number = MAX_PROTECTION_CLAMPS,
): Array<{ reason: string; row: TRow }> {
  if (successes.length === 0 || maxCount <= 0) {
    return [];
  }
  if (failures.length === 0) {
    return successes
      .slice(0, maxCount)
      .map((row) => ({ row, reason: 'Nearest passing guard (TF-IDF)' }));
  }

  const vectors = buildTfidfVectors([
    ...failures.map(rowInputText),
    ...successes.map(rowInputText),
  ]);
  const failVecs = vectors.slice(0, failures.length);
  const passVecs = vectors.slice(failures.length);

  return successes
    .map((row, idx) => {
      let maxSim = 0;
      for (const fVec of failVecs) {
        const sim = cosine(passVecs[idx], fVec);
        if (sim > maxSim) {
          maxSim = sim;
        }
      }
      return { row, idx, maxSim };
    })
    .sort((a, b) => b.maxSim - a.maxSim || a.idx - b.idx)
    .slice(0, maxCount)
    .map(({ row }) => ({ row, reason: 'Nearest passing guard (TF-IDF)' }));
}

export function rankEditableLines(
  editableLines: EditablePromptLine[],
  failures: ClampCandidateRow[],
  maxLines: number = MAX_KNOCKOUT_LINES,
): EditablePromptLine[] {
  if (editableLines.length === 0 || maxLines <= 0 || failures.length === 0) {
    return editableLines.slice(0, Math.max(0, maxLines));
  }
  const vectors = buildTfidfVectors([
    failures.map(rowFailureText).join(' '),
    ...editableLines.map((line) => line.text),
  ]);
  return editableLines
    .map((line, i) => ({ line, sim: cosine(vectors[0], vectors[i + 1]) }))
    .sort((a, b) => b.sim - a.sim || a.line.lineIndex - b.line.lineIndex)
    .slice(0, maxLines)
    .map((entry) => entry.line);
}

function countBits(mask: number, bitCount: number): number {
  let total = 0;
  for (let g = 0; g < bitCount; g += 1) {
    if ((mask & (1 << g)) !== 0) {
      total += 1;
    }
  }
  return total;
}

export function selectCounterfactualClamps<TRow extends ClampCandidateRow>(params: {
  flippedMatrix: boolean[][];
  maxCount?: number;
  probedLines: EditablePromptLine[];
  probes: TRow[];
}): Array<{ reason: string; row: TRow }> {
  const probes = params.probes.slice(0, 30);
  const lineCount = Math.min(params.probedLines.length, 30);
  const limit = Math.min(params.maxCount ?? MAX_PROTECTION_CLAMPS, probes.length);
  if (limit <= 0) {
    return [];
  }

  const probeMasks = probes.map((_, k) => {
    let mask = 0;
    for (let g = 0; g < lineCount; g += 1) {
      if (params.flippedMatrix[g]?.[k] === true) {
        mask |= 1 << g;
      }
    }
    return mask;
  });

  const picked: number[] = [];
  const taken = new Set<number>();
  let covered = 0;

  while (picked.length < limit) {
    let bestK = -1;
    let bestGain = 0;
    for (let k = 0; k < probes.length; k += 1) {
      if (taken.has(k)) {
        continue;
      }
      const gain = countBits(probeMasks[k] & ~covered, lineCount);
      if (gain > bestGain) {
        bestGain = gain;
        bestK = k;
      }
    }
    if (bestK < 0) {
      break;
    }
    taken.add(bestK);
    picked.push(bestK);
    covered |= probeMasks[bestK];
  }

  for (let k = 0; k < probes.length && picked.length < limit; k += 1) {
    if (!taken.has(k)) {
      taken.add(k);
      picked.push(k);
    }
  }

  return picked.map((k) => {
    const labels = params.probedLines
      .slice(0, lineCount)
      .filter((_, g) => (probeMasks[k] & (1 << g)) !== 0)
      .map((line) => `L${line.lineIndex + 1}`);
    const reason =
      labels.length > 0
        ? `Flipped PASS -> FAIL when muting ${labels.join(', ')}`
        : 'Nearest passing guard (TF-IDF)';
    return { row: probes[k], reason };
  });
}
