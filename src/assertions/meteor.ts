import semverSatisfies from 'semver/functions/satisfies.js';
import invariant from '../util/invariant';
import {
  isMissingPackageImportError,
  optionalPackageInstallHint,
} from '../util/packageImportErrors';

import type { AssertionParams, GradingResult } from '../types/index';

type Stemmer = {
  stem(token: string): string;
};
type DataRecord = {
  synonyms: string[];
};
type WordNetInstance = {
  lookup(word: string, callback: (results: DataRecord[]) => void): void;
};
type NaturalDependencies = {
  stemmer: Stemmer;
  WordNet: new () => WordNetInstance;
};

const naturalRange = '^8.2.6';
const installHelp = optionalPackageInstallHint(`npm install promptfoo natural@${naturalRange}`);
let naturalDependencies: NaturalDependencies | undefined;

// Native dynamic import resolves from the deployed bundle. Do not embed the
// build directory or load the unrelated database clients in Natural's root.
function loadNatural(
  path: 'package.json' | 'lib/natural/stemmers/index.js' | 'lib/natural/wordnet/index.js',
) {
  const specifier = `natural/${path}`;
  return path === 'package.json'
    ? import(/* webpackIgnore: true */ specifier, { with: { type: 'json' } })
    : import(/* webpackIgnore: true */ specifier);
}

async function loadNaturalDependencies(): Promise<NaturalDependencies | string> {
  if (naturalDependencies) {
    return naturalDependencies;
  }

  let version: string;
  try {
    ({
      default: { version },
    } = await loadNatural('package.json'));
  } catch (error) {
    if (isMissingPackageImportError(error, 'natural')) {
      return `METEOR requires natural@${naturalRange}. ${installHelp}`;
    }
    throw error;
  }
  if (!semverSatisfies(version, naturalRange)) {
    return `METEOR requires natural@${naturalRange}; found ${version}. ${installHelp}`;
  }

  const [stemmers, wordnet] = await Promise.all([
    loadNatural('lib/natural/stemmers/index.js'),
    loadNatural('lib/natural/wordnet/index.js'),
  ]);
  naturalDependencies = {
    stemmer: ('default' in stemmers ? stemmers.default : stemmers).PorterStemmer,
    WordNet: ('default' in wordnet ? wordnet.default : wordnet).WordNet,
  };
  return naturalDependencies;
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

function matchStemEnums(
  enumCandidateList: WordPair[],
  enumReferenceList: WordPair[],
  stemmer: Stemmer,
): [MatchPair[], WordPair[], WordPair[]] {
  // Create stemmed versions of words
  const candidateStems = enumCandidateList.map(
    ([idx, word]) => [idx, stemmer.stem(word)] as [number, string],
  );
  const referenceStems = enumReferenceList.map(
    ([idx, word]) => [idx, stemmer.stem(word)] as [number, string],
  );

  return matchExactEnums(candidateStems, referenceStems);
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
  reference: string[],
  candidate: string[],
  { stemmer, WordNet }: NaturalDependencies,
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
  const [stemMatches, remainingCandidateAfterStem, remainingReferenceAfterStem] = matchStemEnums(
    remainingCandidate,
    remainingReference,
    stemmer,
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

async function calculateMeteorScore(
  candidate: string,
  references: string[],
  natural: NaturalDependencies,
  alpha: number = 0.9,
  beta: number = 3.0,
  gamma: number = 0.5,
): Promise<number> {
  const scores = await Promise.all(
    references.map((reference) =>
      calculateSingleMeteorScore(
        reference.split(/\s+/).map((word) => word.replace(/\.+$/, '')),
        candidate.split(/\s+/).map((word) => word.replace(/\.+$/, '')),
        natural,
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
  if (!outputString || references.length === 0) {
    throw new Error('Invalid inputs');
  }

  const natural = await loadNaturalDependencies();
  if (typeof natural === 'string') {
    return { pass: false, score: 0, reason: natural, assertion };
  }

  // Get parameters from assertion or use defaults
  const meteorAssertion = assertion as unknown as MeteorAssertion;
  const alpha = meteorAssertion.alpha ?? 0.9;
  const beta = meteorAssertion.beta ?? 3.0;
  const gamma = meteorAssertion.gamma ?? 0.5;
  const threshold = meteorAssertion.threshold ?? 0.5;

  const score = await calculateMeteorScore(outputString, references, natural, alpha, beta, gamma);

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
