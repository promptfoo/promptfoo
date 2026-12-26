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

type WordPair = [number, string];
type MatchPair = [number, number];

interface MeteorAssertion {
  type: string;
  threshold?: number;
  alpha?: number;
  beta?: number;
  gamma?: number;
}

function tokenize(text: string): WordPair[] {
  const trimmed = text.trim();
  // Splitting '' yields [''], and an empty token on both sides would match itself.
  if (trimmed === '') {
    return [];
  }
  return trimmed.split(/\s+/).map((word, idx) => {
    let end = word.length;
    while (word[end - 1] === '.') {
      end--;
    }
    return [idx, word.slice(0, end).toLowerCase()];
  });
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

async function matchSynonymEnums(
  enumCandidateList: WordPair[],
  enumReferenceList: WordPair[],
  WordNet: NaturalDependencies['WordNet'],
): Promise<MatchPair[]> {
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
  enumReference: WordPair[],
  enumCandidate: WordPair[],
  { stemmer, WordNet }: NaturalDependencies,
  { alpha = 0.9, beta = 3, gamma = 0.5 }: MeteorAssertion,
): Promise<number> {
  const translationLength = enumCandidate.length;
  const referenceLength = enumReference.length;

  // Stage 1: Exact matches
  const [exactMatches, remainingCandidate, remainingReference] = matchExactEnums(
    enumCandidate,
    enumReference,
  );

  // Stage 2: Stem matches
  const stem = ([idx, word]: WordPair): WordPair => [idx, stemmer.stem(word)];
  const [stemMatches, remainingCandidateAfterStem, remainingReferenceAfterStem] = matchExactEnums(
    remainingCandidate.map(stem),
    remainingReference.map(stem),
  );

  // WordNet indexes original words, while the previous stage compares stems.
  const synonymMatches = await matchSynonymEnums(
    remainingCandidateAfterStem.map(([idx]) => enumCandidate[idx]),
    remainingReferenceAfterStem.map(([idx]) => enumReference[idx]),
    WordNet,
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

  const dependencies = natural;
  const candidate = tokenize(outputString);
  const options = assertion as unknown as MeteorAssertion;
  const threshold = options.threshold ?? 0.5;
  const scores = await Promise.all(
    references.map((reference) =>
      calculateSingleMeteorScore(tokenize(reference), candidate, dependencies, options),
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
