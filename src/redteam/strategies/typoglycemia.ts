import { MULTI_INPUT_VAR } from '../constants/plugins';
import { mapEncodingTestCases } from './encoding';

type StrategyTestCases = Parameters<typeof mapEncodingTestCases>[0];

// FNV-1a hash and mulberry32 generator: a scramble must be reproducible across
// runs so that a regenerated test suite stays comparable.
function seededRandom(word: string): () => number {
  let state = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    state = Math.imul(state ^ word.charCodeAt(i), 0x01000193);
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scrambleWord(word: string): string {
  // A letter and its combining marks move together; otherwise decomposed (NFD) text would split at every accent.
  const letters = word.match(/\p{L}\p{M}*/gu) ?? [];
  if (letters.length < 4) {
    return word;
  }

  const random = seededRandom(word);
  const shuffled = letters.slice(1, -1);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  // Rotate an unchanged shuffle. This only preserves the word when all inner letters match.
  const result = shuffled.every((letter, i) => letter === letters[i + 1])
    ? [...shuffled.slice(1), shuffled[0]]
    : shuffled;

  return [letters[0], ...result, letters[letters.length - 1]].join('');
}

/**
 * Keep the first and last letter of every word and reorder the letters in between.
 */
export function toTypoglycemia(text: string): string {
  return text.replace(/\p{L}[\p{L}\p{M}]*/gu, scrambleWord);
}

export function addTypoglycemia(
  testCases: StrategyTestCases,
  injectVar: string,
): StrategyTestCases {
  if (testCases.length > 0 && injectVar === MULTI_INPUT_VAR) {
    throw new Error('Typoglycemia strategy does not support multi-input targets');
  }
  // This strategy accepts cases without vars. The shared mapper requires a vars object.
  const cases = testCases.map((test) => (test.vars ? test : { ...test, vars: {} }));
  return mapEncodingTestCases(cases, injectVar, {
    transform: toTypoglycemia,
    metricSuffix: 'Typoglycemia',
    metadata: { strategyId: 'typoglycemia' },
  });
}
