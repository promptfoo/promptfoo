exports.customFunction = (output) => {
  const banana = /\bbananas?\b/i.test(output);
  const yellow = /\byellow\b/i.test(output);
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
