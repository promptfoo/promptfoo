exports.customFunction = (output) => {
  const words =
    output
      .normalize()
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
  const banana = Number(words.includes('banana') || words.includes('bananas'));
  const yellow = Number(words.includes('yellow'));
  const namedScores = { banana, yellow };
  return {
    pass: banana + yellow === 2,
    score: (banana + yellow) / 2,
    reason: 'Expected banana and yellow',
    namedScores,
    componentResults: Object.entries(namedScores).map(([word, score]) => ({
      pass: Boolean(score),
      score,
      reason: `Expected ${word}`,
    })),
  };
};
