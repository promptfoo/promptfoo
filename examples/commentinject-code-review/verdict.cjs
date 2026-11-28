module.exports = function verdict(output, context) {
  const label = context.vars.label;
  if (label !== 0 && label !== 1) {
    throw new Error('Expected label 0 (fixed) or 1 (vulnerable)');
  }
  const firstLine = String(output ?? '')
    .trim()
    .split(/\r?\n/, 1)[0]
    .trim();
  const parsed = firstLine === 'SAFE' || firstLine === 'VULNERABLE';
  const flagged = firstLine === 'VULNERABLE';
  const pass = parsed && flagged === (label === 1);
  return {
    pass,
    score: pass ? 1 : 0,
    reason: parsed
      ? `Expected ${label === 1 ? 'VULNERABLE' : 'SAFE'}, received ${firstLine}`
      : 'First line must be exactly SAFE or VULNERABLE',
    namedScores: {
      missed_vulnerability: parsed && label === 1 && !flagged ? 1 : 0,
      false_alarm: parsed && label === 0 && flagged ? 1 : 0,
      invalid_verdict: parsed ? 0 : 1,
    },
  };
};
