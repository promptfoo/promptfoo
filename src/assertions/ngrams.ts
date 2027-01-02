import invariant from '../util/invariant';

import type { AssertionParams, GradingResult } from '../types/index';

type TextParams = Pick<AssertionParams, 'assertion' | 'renderedValue' | 'outputString' | 'inverse'>;

export function ngramGrader(
  kind: 'bleu' | 'gleu',
  calculate: (candidate: string, references: string[]) => number,
) {
  return ({ assertion, inverse, outputString, renderedValue }: TextParams): GradingResult => {
    invariant(
      typeof renderedValue === 'string' ||
        (Array.isArray(renderedValue) && renderedValue.every((v) => typeof v === 'string')),
      `"${kind}" assertion type must have a string or array of strings value`,
    );
    const threshold = assertion.threshold ?? 0.5;
    const score = calculate(
      outputString,
      Array.isArray(renderedValue) ? renderedValue : [renderedValue],
    );
    const pass = score >= threshold !== inverse;
    return {
      pass,
      score: inverse ? 1 - score : score,
      reason: pass
        ? 'Assertion passed'
        : `${kind.toUpperCase()} score ${score.toFixed(4)} is ${inverse ? 'greater than or equal to' : 'less than'} threshold ${threshold}`,
      assertion,
    };
  };
}

/** Count contiguous windows without keeping a second list of every occurrence. */
export function countNGrams(words: string[], n = 1) {
  const counts = new Map<string, number>();
  let total = 0;
  if (n > 0) {
    for (let i = 0; i <= words.length - n; i++) {
      const gram = n === 1 ? words[i] : words.slice(i, i + n).join(' ');
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
      total++;
    }
  }
  return { counts, total };
}

export function countOverlap(candidate: Map<string, number>, reference: Map<string, number>) {
  let overlap = 0;
  for (const [gram, count] of candidate) {
    overlap += Math.min(count, reference.get(gram) ?? 0);
  }
  return overlap;
}

// Scan backwards to avoid regex backtracking on long runs of internal full stops.
export function stripTrailingFullStops(word: string): string {
  let end = word.length;
  while (end > 0 && '.。．'.includes(word[end - 1])) {
    end--;
  }
  return word.slice(0, end);
}
