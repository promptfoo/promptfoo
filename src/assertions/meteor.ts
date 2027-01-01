import invariant from '../util/invariant';
import { loadOptionalPackage, OptionalPackageError } from '../util/optionalPackage';

import type { AssertionParams, GradingResult } from '../types/index';

type Natural = typeof import('natural');
type DataRecord = { synonyms: string[] };

// Load only the English stemmer and WordNet. Natural's root also initializes database clients.
function loadNatural() {
  const range = '^8.2.6';
  const stemmer = loadOptionalPackage<Natural['PorterStemmer']>(
    'natural',
    range,
    './stemmers/porter_stemmer',
  );
  const { WordNet } = loadOptionalPackage<Pick<Natural, 'WordNet'>>('natural', range, './wordnet');
  return { stemmer, WordNet };
}

type NaturalDependencies = ReturnType<typeof loadNatural>;
let natural: NaturalDependencies | undefined;

interface MeteorAssertion {
  threshold?: number;
  alpha?: number;
  beta?: number;
  gamma?: number;
}

function tokenize(candidate: string): string[] {
  return candidate
    .split(/\s+/)
    .map((word) => {
      // Scan backward to avoid regex backtracking on long runs of non-trailing periods.
      let end = word.length;
      while (end > 0 && word[end - 1] === '.') {
        end--;
      }
      return word.slice(0, end).toLowerCase();
    })
    .filter(Boolean);
}

function referencePositions(words: string[], used: Uint8Array, key: (word: string) => string) {
  const positions = new Map<string, number[]>();
  for (let j = 0; j < words.length; j++) {
    if (used[j]) {
      continue;
    }
    const word = key(words[j]);
    const indices = positions.get(word);
    if (indices) {
      indices.push(j);
    } else {
      positions.set(word, [j]);
    }
  }
  return positions;
}

async function align(
  candidate: string[],
  reference: string[],
  { stemmer, WordNet }: NaturalDependencies,
): Promise<Int32Array> {
  // Each candidate keeps its original index and can claim one reference across all stages.
  const alignment = new Int32Array(candidate.length).fill(-1);
  const used = new Uint8Array(reference.length);
  let remaining = Math.min(candidate.length, reference.length);
  function match(i: number, j: number) {
    alignment[i] = j;
    used[j] = 1;
    remaining--;
  }

  // Even fully aligned inputs must report missing WordNet data.
  const wordNet = new WordNet();
  const exact = (word: string) => word;
  const stem = (word: string) => stemmer.stem(word);
  for (const key of [exact, stem]) {
    const positions = referencePositions(reference, used, key);
    for (let i = candidate.length - 1; i >= 0; i--) {
      if (alignment[i] !== -1) {
        continue;
      }
      const position = positions.get(key(candidate[i]))?.pop();
      if (position !== undefined) {
        match(i, position);
        if (!remaining) {
          return alignment;
        }
      }
    }
  }

  // WordNet indexes original words. Compare positions across all synonyms, since
  // their order in a synset says nothing about their order in the reference.
  const positions = referencePositions(reference, used, exact);
  for (let i = candidate.length - 1; i >= 0 && remaining > 0; i--) {
    if (alignment[i] !== -1) {
      continue;
    }
    const synsets = await new Promise<DataRecord[]>((resolve) => {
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
  reference: string[],
  candidate: string[],
  dependencies: NaturalDependencies,
  { alpha = 0.9, beta = 3, gamma = 0.5 }: MeteorAssertion,
): Promise<number> {
  const alignment = await align(candidate, reference, dependencies);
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
  // Validate inputs
  invariant(
    typeof renderedValue === 'string' ||
      (Array.isArray(renderedValue) &&
        // Unlike every(), findIndex visits missing entries in sparse arrays.
        renderedValue.findIndex((v) => typeof v !== 'string') === -1),
    '"meteor" assertion must have a string or array of strings value',
  );

  const references = Array.isArray(renderedValue) ? renderedValue : [renderedValue];
  if (!outputString || references.length === 0) {
    throw new Error('Invalid inputs');
  }

  try {
    natural ??= loadNatural();
  } catch (error) {
    if (error instanceof OptionalPackageError) {
      return { pass: false, score: 0, reason: error.message, assertion };
    }
    throw error;
  }

  const candidate = tokenize(outputString);
  const options = assertion as MeteorAssertion;
  const threshold = options.threshold ?? 0.5;
  let score = -Infinity;
  for (const reference of references) {
    const next = await calculateSingleMeteorScore(tokenize(reference), candidate, natural, options);
    score = Math.max(score, next);
  }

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
