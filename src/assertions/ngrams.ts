/** Count contiguous n-grams without materializing an array of every occurrence. */
export function countNGrams(tokens: string[], n = 1) {
  const counts = new Map<string, number>();
  const total = n > 0 && n <= tokens.length ? Math.floor(tokens.length - n) + 1 : 0;
  for (let i = 0; i < total; i++) {
    const gram = n === 1 ? tokens[i] : tokens.slice(i, i + n).join(' ');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return { counts, total };
}

/** Clip repetitions to the smaller count on either side. */
export function countMatches(candidate: Map<string, number>, reference: Map<string, number>) {
  let matches = 0;
  for (const [gram, count] of candidate) {
    matches += Math.min(count, reference.get(gram) ?? 0);
  }
  return matches;
}
