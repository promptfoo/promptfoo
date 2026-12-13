import invariant from '../util/invariant';

import type { AssertionParams, GradingResult } from '../types/index';

type Natural = typeof import('natural');
let PorterStemmer: Natural['PorterStemmer'] | undefined;
let WordNet: Natural['WordNet'] | undefined;

async function ensureNaturalPackage(): Promise<void> {
  if (PorterStemmer && WordNet) {
    return;
  }

  try {
    // Native ESM imports expose Natural's CommonJS exports under default.
    const naturalModule = await import('natural');
    const natural = 'default' in naturalModule ? naturalModule.default : naturalModule;
    PorterStemmer = natural.PorterStemmer;
    WordNet = natural.WordNet;
  } catch (_err) {
    throw new Error(
      'The "natural" package is required for METEOR assertions. Install it with: npm install natural@^8.2.6',
    );
  }
}

interface MeteorAssertion {
  threshold?: number;
  alpha?: number;
  beta?: number;
  gamma?: number;
}

function tokenize(candidate: string): string[] {
  return candidate.split(/\s+/).map((word) => {
    // Scan backward to avoid regex backtracking on long runs of non-trailing periods.
    let end = word.length;
    while (end > 0 && word[end - 1] === '.') {
      end--;
    }
    return word.slice(0, end).toLowerCase();
  });
}

function referencePositions(words: string[], used: Uint8Array, end = words.length - 1) {
  const positions = new Map<string, number[]>();
  for (let j = 0; j <= end; j++) {
    if (used[j]) {
      continue;
    }
    const indices = positions.get(words[j]);
    if (indices) {
      indices.push(j);
    } else {
      positions.set(words[j], [j]);
    }
  }
  return positions;
}

async function align(candidate: string[], reference: string[]): Promise<Int32Array> {
  // Each candidate keeps its original index and can claim one reference across all stages.
  const alignment = new Int32Array(candidate.length).fill(-1);
  const used = new Uint8Array(reference.length);
  function match(i: number, j: number) {
    alignment[i] = j;
    used[j] = 1;
  }

  function matchWords(words: string[], targets: string[]) {
    let i = words.length - 1;
    let j = targets.length - 1;
    // The aligned suffix already has the rightmost available matches.
    while (i >= 0 && j >= 0) {
      if (alignment[i] !== -1) {
        i--;
      } else if (used[j]) {
        j--;
      } else if (words[i] === targets[j]) {
        match(i--, j--);
      } else {
        break;
      }
    }
    if (i < 0 || j < 0) {
      return;
    }

    const positions = referencePositions(targets, used, j);
    for (; i >= 0; i--) {
      if (alignment[i] !== -1) {
        continue;
      }
      const position = positions.get(words[i])?.pop();
      if (position !== undefined) {
        match(i, position);
      }
    }
  }

  async function matchStems() {
    await ensureNaturalPackage();
    invariant(PorterStemmer, 'PorterStemmer should be loaded');
    const stemmer = PorterStemmer;
    matchWords(
      candidate.map((word, i) => (alignment[i] === -1 ? stemmer.stem(word) : word)),
      reference.map((word, j) => (used[j] ? word : stemmer.stem(word))),
    );
  }

  matchWords(candidate, reference);
  await matchStems();

  // WordNet indexes original words. Compare positions across all synonyms, since
  // their order in a synset says nothing about their order in the reference.
  await ensureNaturalPackage();
  invariant(WordNet, 'WordNet should be loaded');
  // Even fully aligned inputs must report missing WordNet data.
  const wordNet = new WordNet();
  if (!alignment.includes(-1)) {
    return alignment;
  }
  const positions = referencePositions(reference, used);
  for (let i = candidate.length - 1; i >= 0; i--) {
    if (alignment[i] !== -1) {
      continue;
    }
    const synsets = await new Promise<{ synonyms: string[] }[]>((resolve) => {
      wordNet.lookup(candidate[i], resolve);
    });
    const synonyms = synsets.flatMap((synset) =>
      synset.synonyms.filter((word) => !word.includes('_')),
    );
    let best = -1;
    for (const synonym of synonyms) {
      best = Math.max(best, positions.get(synonym)?.at(-1) ?? -1);
    }
    if (best !== -1) {
      positions.get(reference[best])?.pop();
      match(i, best);
    }
  }
  return alignment;
}

async function calculateSingleMeteorScore(
  candidate: string[],
  reference: string[],
  alpha: number,
  beta: number,
  gamma: number,
): Promise<number> {
  const alignment = await align(candidate, reference);
  let matchesCount = 0;
  let chunkCount = 0;
  for (let i = 0; i < alignment.length; i++) {
    if (alignment[i] === -1) {
      continue;
    }
    matchesCount++;
    if (i === 0 || alignment[i - 1] === -1 || alignment[i - 1] + 1 !== alignment[i]) {
      chunkCount++;
    }
  }
  if (matchesCount === 0) {
    return 0;
  }

  const precision = matchesCount / candidate.length;
  const recall = matchesCount / reference.length;
  const denominator = alpha * precision + (1 - alpha) * recall;

  if (denominator === 0) {
    return 0.0;
  }

  const fmean = (precision * recall) / denominator;
  const fragFrac = chunkCount / matchesCount;
  const penalty = gamma * Math.pow(fragFrac, beta);

  return (1 - penalty) * fmean;
}

export async function handleMeteorAssertion({
  assertion,
  inverse,
  outputString,
  renderedValue,
}: AssertionParams): Promise<GradingResult> {
  invariant(
    typeof renderedValue === 'string' ||
      (Array.isArray(renderedValue) && renderedValue.every((v) => typeof v === 'string')),
    '"meteor" assertion must have a string or array of strings value',
  );

  const references = Array.isArray(renderedValue) ? renderedValue : [renderedValue];

  const meteorAssertion = assertion as MeteorAssertion;
  const alpha = meteorAssertion.alpha ?? 0.9;
  const beta = meteorAssertion.beta ?? 3.0;
  const gamma = meteorAssertion.gamma ?? 0.5;
  const threshold = meteorAssertion.threshold ?? 0.5;

  if (!outputString || references.length === 0) {
    throw new Error('Invalid inputs');
  }
  const candidate = tokenize(outputString);
  const scores = await Promise.all(
    references.map((reference) =>
      calculateSingleMeteorScore(candidate, tokenize(reference), alpha, beta, gamma),
    ),
  );
  const score = Math.max(...scores);

  const pass = inverse ? score < threshold : score >= threshold;

  return {
    pass,
    score: inverse ? 1 - score : score,
    reason: pass
      ? 'METEOR assertion passed'
      : `METEOR score ${score.toFixed(4)} ${inverse ? 'is greater than or equal to' : 'did not meet'} threshold ${threshold}`,
    assertion,
  };
}
