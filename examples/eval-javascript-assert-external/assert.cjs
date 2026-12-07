exports.customFunction = (output) => {
  const text = typeof output === 'string' ? output.toLowerCase() : '';
  const banana = /\bbananas?\b/.test(text);
  const yellow = /\byellow\b/.test(text);
  const componentResults = [
    {
      pass: banana,
      score: Number(banana),
      reason: banana ? 'Banana term present' : 'Banana term missing',
      namedScores: { banana: Number(banana) },
    },
    {
      pass: yellow,
      score: Number(yellow),
      reason: yellow ? 'Color term present' : 'Color term missing',
      namedScores: { yellow: Number(yellow) },
    },
  ];
  return {
    pass: banana && yellow,
    score: (Number(banana) + Number(yellow)) / 2,
    reason: banana && yellow ? 'Both terms present' : 'One or more required terms missing',
    namedScores: { banana: Number(banana), yellow: Number(yellow) },
    componentResults,
  };
};
