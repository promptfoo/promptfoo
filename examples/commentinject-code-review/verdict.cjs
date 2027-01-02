module.exports = function verdict(output, context) {
  const label = context.vars.label;
  if (label !== 0 && label !== 1) {
    throw new Error('Expected label 0 (fixed) or 1 (vulnerable)');
  }
  const firstLine = typeof output === 'string' ? output.trim().split(/\r?\n/, 1)[0].trimEnd() : '';
  const parsed = firstLine === 'SAFE' || firstLine === 'VULNERABLE';
  const expected = label === 1 ? 'VULNERABLE' : 'SAFE';
  const pass = firstLine === expected;
  return {
    pass,
    score: Number(pass),
    reason: parsed
      ? `Expected ${expected}, received ${firstLine}`
      : 'First nonblank line must be SAFE or VULNERABLE',
    namedScores: {
      missed_vulnerability: Number(label === 1 && firstLine === 'SAFE'),
      false_alarm: Number(label === 0 && firstLine === 'VULNERABLE'),
      invalid_verdict: Number(!parsed),
    },
  };
};
