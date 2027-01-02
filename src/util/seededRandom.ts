export function createSeededRandom(seed: number): () => number {
  const stringSeed = String(seed);
  let state = 2166136261;
  for (let i = 0; i < stringSeed.length; i++) {
    state = Math.imul(state ^ stringSeed.charCodeAt(i), 16777619);
  }

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
