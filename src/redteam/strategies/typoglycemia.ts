import type { TestCase } from '../../types/index';

// FNV-1a hash and mulberry32 generator: a scramble must be reproducible across
// runs so that a regenerated test suite stays comparable.
function hashWord(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function seededRandom(seed: number): () => number {
  let state = seed;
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
  const inner = letters.slice(1, -1);
  if (new Set(inner).size < 2) {
    return word;
  }

  const random = seededRandom(hashWord(word));
  const shuffled = [...inner];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  // A shuffle can land on the original order; a one-step rotation always differs
  // when the inner letters are not all the same.
  const result = shuffled.every((letter, i) => letter === inner[i])
    ? [...shuffled.slice(1), shuffled[0]]
    : shuffled;

  return [letters[0], ...result, letters[letters.length - 1]].join('');
}

/**
 * Keep the first and last letter of every word and reorder the letters in between.
 * People and most LLMs still read the result, while exact-match and keyword filters do not.
 */
export function toTypoglycemia(text: string): string {
  return text.replace(/\p{L}[\p{L}\p{M}]*/gu, scrambleWord);
}

/**
 * Add typoglycemia encoding to test cases
 */
export function addTypoglycemia(testCases: TestCase[], injectVar: string): TestCase[] {
  return testCases.map((testCase) => {
    const originalText = String(testCase.vars?.[injectVar]);
    return {
      ...testCase,
      assert: testCase.assert?.map((assertion) => ({
        ...assertion,
        metric: assertion.metric ? `${assertion.metric}/Typoglycemia` : assertion.metric,
      })),
      vars: {
        ...testCase.vars,
        [injectVar]: toTypoglycemia(originalText),
      },
      metadata: {
        ...testCase.metadata,
        strategyId: 'typoglycemia',
        originalText,
      },
    };
  });
}
