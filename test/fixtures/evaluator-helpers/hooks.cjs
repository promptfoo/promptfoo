function legacy(hookName, context) {
  if (hookName === 'beforeEach') {
    return { test: { vars: { value: context.test.vars.value + ' legacy' } } };
  }
  if (hookName === 'beforeAll') {
    return {
      suite: {
        ...context.suite,
        tests: [{ vars: { value: context.suite.tests[0].vars.value + ' legacy' } }],
      },
    };
  }
}
module.exports = legacy;
module.exports.custom = legacy;
module.exports.readProvider = (_hookName, { test }) => ({
  test: { ...test, vars: { id: test.provider.id() } },
});
module.exports.beforeEach = ({ test }, { hookName }) => ({
  test: { vars: { value: test.vars.value + ' ' + hookName } },
});

module.exports.afterEach = () => ({
  result: {
    success: false,
    score: 0,
    namedScores: {
      cost: 2,
      added: 0,
      bad: 'text',
      missing: null,
      invalid: NaN,
      infinite: Infinity,
    },
    metadata: { trace: 'first', owner: 'alice' },
    response: { output: 'rewritten', metadata: { tool: 'search' } },
  },
});

module.exports.finalize = (_hookName, { result }) => ({
  result: {
    namedScores: { cost: result.namedScores.cost + 1 },
    metadata: { trace: result.metadata.trace + ' final', verdict: result.success },
    response: { metadata: { summary: result.response.metadata.tool + ' done' } },
  },
});

module.exports.getVariable = (name, prompt, vars, provider) => {
  if (vars.describe) {
    return {
      output: [name, Buffer.from(prompt).toString('base64'), vars.message, provider.id()].join('/'),
    };
  }
  return vars.result;
};
module.exports.invalidVariable = false;

module.exports.fail = () => {
  throw new Error('extension failed');
};
