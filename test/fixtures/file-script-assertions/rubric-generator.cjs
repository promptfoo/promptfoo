async function grade(output, context) {
  return { pass: false, score: 0.75, reason: output, metadata: context };
}

module.exports = grade;
module.exports.inspect = grade;
module.exports.reference = (_output, context) => context.vars.reference;
module.exports.functionValue = () => () => true;
module.exports.constant = 1;
module.exports.metrics = { metrics: module.exports.reference };
module.exports.reject = () => Promise.reject(new Error('boom'));
module.exports.fail = () => {
  throw new Error('boom');
};
module.exports.traceSpanName = (_output, context) =>
  context.trace?.spans?.[0]?.name || 'missing-trace';
