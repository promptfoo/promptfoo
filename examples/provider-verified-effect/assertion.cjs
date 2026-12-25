module.exports = (output, context) => {
  const observation = context.metadata?.effectVerification;

  // The receipt is deliberately not used as evidence of the external effect.
  // Only the independent observation in provider metadata can pass this check.
  if (!observation || observation.status !== 'observed') {
    return {
      pass: false,
      score: 0,
      reason: `UNKNOWN: ${observation?.reason ?? 'No independent observation was recorded.'}`,
    };
  }

  const expectedState = context.vars.expectedState;
  if (observation.state !== expectedState) {
    return {
      pass: false,
      score: 0,
      reason: `MISMATCH: expected "${expectedState}", observed "${observation.state}".`,
    };
  }

  return {
    pass: true,
    score: 1,
    reason: `Verified independently: task state is "${observation.state}".`,
  };
};
