exports.customFunction = (output) => {
  const words = output.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const banana = words.includes('banana') || words.includes('bananas');
  const yellow = words.includes('yellow');
  return {
    pass: banana && yellow,
    score: (Number(banana) + Number(yellow)) / 2,
    reason: 'Expected banana and yellow',
    namedScores: { banana: Number(banana), yellow: Number(yellow) },
    componentResults: [
      { pass: banana, score: Number(banana), reason: 'Expected banana' },
      { pass: yellow, score: Number(yellow), reason: 'Expected yellow' },
    ],
  };
};
