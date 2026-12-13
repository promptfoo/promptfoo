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
