exports.customFunction = (output) => {
  const words = new Set(
    output
      .normalize()
      .toLowerCase()
      .match(/[\p{L}\p{N}_]+/gu),
  );
  const namedScores = {
    banana: Number(words.has('banana') || words.has('bananas')),
    yellow: Number(words.has('yellow')),
  };
  const score = (namedScores.banana + namedScores.yellow) / 2;
  return {
    pass: score === 1,
    score,
    reason: 'Expected banana and yellow',
    namedScores,
    componentResults: Object.entries(namedScores).map(([word, score]) => ({
      pass: Boolean(score),
      score,
      reason: `Expected ${word}`,
    })),
  };
};
