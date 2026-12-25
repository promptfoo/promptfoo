import invariant from '../util/invariant';
import { stripTrailingFullStops } from '../util/text';

import type { AssertionParams, GradingResult } from '../types/index';

// Type definitions for natural package (since it's optional)
type Stemmer = {
  stem(token: string): string;
};
type DataRecord = {
  synonyms: string[];
};

// Lazy load natural package to handle optional dependency
let PorterStemmer: Stemmer | undefined;
// biome-ignore lint/suspicious/noExplicitAny: FIXME
let WordNet: (new () => any) | undefined;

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

type WordPair = [number, string];
type MatchPair = [number, number];

interface MeteorAssertion {
  type: string;
  threshold?: number;
  alpha?: number;
  beta?: number;
  gamma?: number;
}

function generateEnums(candidate: string[], reference: string[]): [WordPair[], WordPair[]] {
  if (typeof candidate === 'string') {
    throw new TypeError(`"candidate" expects pre-tokenized candidate (string[]): ${candidate}`);
  }

  if (typeof reference === 'string') {
    throw new TypeError(`"reference" expects pre-tokenized reference (string[]): ${reference}`);
  }

  const enumCandidateList: WordPair[] = candidate.map(
    (word, idx): WordPair => [idx, word.toLowerCase()],
  );
  const enumReferenceList: WordPair[] = reference.map(
    (word, idx): WordPair => [idx, word.toLowerCase()],
  );
  return [enumCandidateList, enumReferenceList];
}

function matchExactEnums(
  enumCandidateList: WordPair[],
  enumReferenceList: WordPair[],
): [MatchPair[], WordPair[], WordPair[]] {
  const wordMatch: MatchPair[] = [];
  let candidateEnd = enumCandidateList.length - 1;
  let referenceEnd = enumReferenceList.length - 1;

  // An aligned suffix already has the rightmost matches; it needs no index.
  while (
    candidateEnd >= 0 &&
    referenceEnd >= 0 &&
    enumCandidateList[candidateEnd][1] === enumReferenceList[referenceEnd][1]
  ) {
    wordMatch.push([enumCandidateList[candidateEnd--][0], enumReferenceList[referenceEnd--][0]]);
  }
  if (candidateEnd < 0 || referenceEnd < 0) {
    return [
      wordMatch,
      enumCandidateList.slice(0, candidateEnd + 1),
      enumReferenceList.slice(0, referenceEnd + 1),
    ];
  }

  const candidateCopy: WordPair[] = [];
  const referencePositions = new Map<string, number[]>();
  const matchedReferences = new Uint8Array(referenceEnd + 1);

  for (let j = 0; j <= referenceEnd; j++) {
    const word = enumReferenceList[j][1];
    const positions = referencePositions.get(word);
    if (positions) {
      positions.push(j);
    } else {
      referencePositions.set(word, [j]);
    }
  }

  // Pop the rightmost remaining reference to preserve the greedy alignment.
  for (let i = candidateEnd; i >= 0; i--) {
    const candidate = enumCandidateList[i];
    const j = referencePositions.get(candidate[1])?.pop();
    if (j === undefined) {
      candidateCopy.push(candidate);
    } else {
      wordMatch.push([candidate[0], enumReferenceList[j][0]]);
      matchedReferences[j] = 1;
    }
  }

  return [
    wordMatch,
    candidateCopy.reverse(),
    enumReferenceList.filter((_, j) => j <= referenceEnd && !matchedReferences[j]),
  ];
}

async function matchStemEnums(
  enumCandidateList: WordPair[],
  enumReferenceList: WordPair[],
): Promise<[MatchPair[], WordPair[], WordPair[]]> {
  await ensureNaturalPackage();
  invariant(PorterStemmer, 'PorterStemmer should be loaded');

  const actualStemmer = PorterStemmer;

  // Create stemmed versions of words
  const candidateStems = enumCandidateList.map(
    ([idx, word]) => [idx, actualStemmer.stem(word)] as [number, string],
  );
  const referenceStems = enumReferenceList.map(
    ([idx, word]) => [idx, actualStemmer.stem(word)] as [number, string],
  );

  return matchExactEnums(candidateStems, referenceStems);
}

async function matchSynonymEnums(
  enumCandidateList: WordPair[],
  enumReferenceList: WordPair[],
): Promise<MatchPair[]> {
  await ensureNaturalPackage();
  invariant(WordNet, 'WordNet should be loaded');

  const actualWordNet = new WordNet();
  const wordMatch: MatchPair[] = [];
  const referenceCopy = [...enumReferenceList];

  for (let i = enumCandidateList.length - 1; i >= 0; i--) {
    const candidateWord = enumCandidateList[i][1];

    // Get all synsets and their synonyms
    const candidateSynsets = await new Promise<DataRecord[]>((resolve) => {
      actualWordNet.lookup(candidateWord, (results: DataRecord[]) => resolve(results));
    });

    // Create set of synonyms, filtering out ones with underscores
    // and including the original word
    const candidateSynonymSet = new Set([
      candidateWord,
      ...candidateSynsets.flatMap((synset) =>
        synset.synonyms.filter((syn: string) => !syn.includes('_')),
      ),
    ]);

    for (let j = referenceCopy.length - 1; j >= 0; j--) {
      const referenceWord = referenceCopy[j][1];
      if (candidateSynonymSet.has(referenceWord)) {
        wordMatch.push([enumCandidateList[i][0], referenceCopy[j][0]]);
        referenceCopy.splice(j, 1);
        break;
      }
    }
  }

  return wordMatch;
}

function countChunks(matches: MatchPair[]): number {
  if (matches.length === 0) {
    return 0;
  }
  let chunks = 1;
  for (let i = 0; i < matches.length - 1; i++) {
    if (matches[i + 1][0] !== matches[i][0] + 1 || matches[i + 1][1] !== matches[i][1] + 1) {
      chunks++;
    }
  }
  return chunks;
}

async function calculateSingleMeteorScore(
  reference: string[],
  candidate: string[],
  alpha: number = 0.9,
  beta: number = 3.0,
  gamma: number = 0.5,
): Promise<number> {
  const [enumCandidate, enumReference] = generateEnums(candidate, reference);
  const translationLength = enumCandidate.length;
  const referenceLength = enumReference.length;

  // Stage 1: Exact matches
  const [exactMatches, remainingCandidate, remainingReference] = matchExactEnums(
    enumCandidate,
    enumReference,
  );

  // Stage 2: Stem matches
  const [stemMatches, remainingCandidateAfterStem, remainingReferenceAfterStem] =
    await matchStemEnums(remainingCandidate, remainingReference);

  // WordNet indexes original words, while the previous stage compares stems.
  const synonymMatches = await matchSynonymEnums(
    remainingCandidateAfterStem.map(([idx]) => enumCandidate[idx]),
    remainingReferenceAfterStem.map(([idx]) => enumReference[idx]),
  );

  // Combine all matches
  const allMatches = [...exactMatches, ...stemMatches, ...synonymMatches].sort(
    (a, b) => a[0] - b[0],
  );
  const matchesCount = allMatches.length;

  if (translationLength === 0 || referenceLength === 0 || matchesCount === 0) {
    return 0.0;
  }

  const precision = matchesCount / translationLength;
  const recall = matchesCount / referenceLength;
  const denominator = alpha * precision + (1 - alpha) * recall;

  if (denominator === 0) {
    return 0.0;
  }

  const fmean = (precision * recall) / denominator;
  const chunkCount = countChunks(allMatches);
  const fragFrac = chunkCount / matchesCount;
  const penalty = gamma * Math.pow(fragFrac, beta);

  return (1 - penalty) * fmean;
}

// Strip ASCII (.), ideographic (。) and fullwidth (．) full stops from the end of a word, as GLEU
// does, so that a sentence that ends in 。 still matches its reference.
/**
 * Splits text into the words METEOR matches: whitespace-delimited, with trailing full stops
 * stripped. A word that was nothing but full stops is left out, so that two of them cannot match
 * each other and earn a chunk that holds no word.
 */
function splitIntoWords(text: string): string[] {
  return text
    .split(/\s+/)
    .map(stripTrailingFullStops)
    .filter((word) => word.length > 0);
}

async function calculateMeteorScore(
  candidate: string,
  references: string[],
  alpha: number = 0.9,
  beta: number = 3.0,
  gamma: number = 0.5,
): Promise<number> {
  if (!candidate || references.length === 0) {
    throw new Error('Invalid inputs');
  }

  const scores = await Promise.all(
    references.map((reference) =>
      calculateSingleMeteorScore(
        splitIntoWords(reference),
        splitIntoWords(candidate),
        alpha,
        beta,
        gamma,
      ),
    ),
  );

  return Math.max(...scores);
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
      (Array.isArray(renderedValue) && renderedValue.every((v) => typeof v === 'string')),
    '"meteor" assertion must have a string or array of strings value',
  );

  const references = Array.isArray(renderedValue) ? renderedValue : [renderedValue];

  // Get parameters from assertion or use defaults
  const meteorAssertion = assertion as unknown as MeteorAssertion;
  const alpha = meteorAssertion.alpha ?? 0.9;
  const beta = meteorAssertion.beta ?? 3.0;
  const gamma = meteorAssertion.gamma ?? 0.5;
  const threshold = meteorAssertion.threshold ?? 0.5;

  const score = await calculateMeteorScore(outputString, references, alpha, beta, gamma);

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
