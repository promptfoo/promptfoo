import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { AssertionSchema, type TestCase } from '../../src/types';
import { loadYaml } from '../../src/util/yamlLoad';

const examples = path.resolve(__dirname, '../../examples');
const file = (name: string) => `file://${path.join(examples, name)}`;

describe.each([
  ['javascript', 'eval-javascript-assert-external/assert.cjs:customFunction'],
  ['python', 'eval-python-assert/assert.py:get_assert'],
] as const)('%s composite assertion', (type, script) => {
  it.each([
    ['Yellow bananas', 1, 1],
    ['banana', 1, 0],
    ['yellow', 0, 1],
    ['yellow banana\u0301', 0, 1],
    ['yellowish', 0, 0],
    ['yellow bananébanana', 0, 1],
  ] as const)('grades both components of %s', async (output, banana, yellow) => {
    const result = await runAssertion({
      providerResponse: { output },
      assertion: { type, value: file(script) },
      test: {},
    });
    expect(result).toMatchObject({
      pass: Boolean(banana && yellow),
      score: (banana + yellow) / 2,
      namedScores: { banana, yellow },
      componentResults: [
        { pass: Boolean(banana), score: banana },
        { pass: Boolean(yellow), score: yellow },
      ],
    });
  });
});

it.each([
  ['ahoy', 'Ahoy!', true],
  ['bonjour', 'Ahoy!', false],
  ['hoy', 'Ahoy!', false],
  ['', 'Ahoy!', false],
  ['café', 'Café!', true],
  ['caf', 'Café!', false],
] as const)(
  'checks the whole keyword %s from the current CSV row',
  async (keyword, output, pass) => {
    const result = await runAssertion({
      providerResponse: { output },
      assertion: { type: 'javascript', value: file('eval-custom-grader-csv/customAssertion.ts') },
      test: { vars: { keyword } },
    });
    expect(result.pass).toBe(pass);
  },
);

it.each([
  ['APPLE', true],
  ['pineapple', false],
] as const)('checks %s against the configured fruits', async (output, pass) => {
  const result = await runAssertion({
    providerResponse: { output },
    assertion: {
      type: 'python',
      value: file('eval-python-assert/assert_with_config.py'),
      config: { fruitList: ['apple'] },
    },
    test: {},
  });
  expect(result.pass).toBe(pass);
});

function exampleTests(name: string) {
  return loadYaml(readFileSync(path.join(examples, name), 'utf8')) as {
    tests: TestCase[];
    defaultTest?: TestCase;
  };
}

const databricks = exampleTests('provider-databricks/promptfooconfig.yaml');
const vision = exampleTests('provider-databricks/promptfooconfig.vision.yaml');
const tls = exampleTests('provider-http/tls/promptfooconfig.yaml');

it.each([
  [
    'Databricks haiku',
    databricks.tests[1],
    'one\n\ntwo\nthree',
    ['one\ntwo', 'one\ntwo\nthree\nfour'],
  ],
  ['Databricks text', databricks.tests[2], 'x'.repeat(200), ['x'.repeat(201)]],
  ['Databricks vision', vision.tests[0], 'x'.repeat(500), ['x'.repeat(501)]],
  ['TLS nonempty', tls.defaultTest, ' x ', ['', ' \t\n']],
  ['TLS quantum computing', tls.tests[0], 'x'.repeat(50), ['x'.repeat(49)]],
  ['TLS blockchain', tls.tests[1], 'x'.repeat(50), ['x'.repeat(49)]],
] as const)('checks the %s YAML assertion', async (_, row, accepted, rejected) => {
  // Select only the local check. Never invoke a model grader from the example.
  const assertion = AssertionSchema.parse(row?.assert?.find(({ type }) => type === 'javascript'));
  for (const output of [accepted, ...rejected]) {
    const result = await runAssertion({ assertion, providerResponse: { output }, test: {} });
    expect(result.pass).toBe(output === accepted);
  }
});

const secondLook = exampleTests('eval-second-look/promptfooconfig.yaml');

it.each([
  ['yes|no', 'no', 1, { firstCorrect: 0, finalCorrect: 1, recovered: 1, regressed: 0 }],
  ['yes|yes', 'yes', 1, { firstCorrect: 1, finalCorrect: 1, recovered: 0, regressed: 0 }],
  ['unknown|yes', 'unknown', 0, { firstCorrect: 1, finalCorrect: 0, recovered: 0, regressed: 1 }],
  ['yes|no', 'unknown', 0, { firstCorrect: 0, finalCorrect: 0, recovered: 0, regressed: 0 }],
  ['yes|no|yes', 'no', 0, undefined],
  ['maybe|no', 'no', 0, undefined],
  ['no|maybe', 'no', 0, undefined],
  ['yes|no', 'maybe', 0, undefined],
] as const)('scores second look %s against %s', async (output, expected, score, namedScores) => {
  const result = await runAssertion({
    assertion: AssertionSchema.parse(secondLook.defaultTest?.assert?.[0]),
    providerResponse: { output },
    test: { vars: { expected } },
  });
  expect(result).toMatchObject({ pass: Boolean(score), score });
  expect(result.namedScores).toEqual(namedScores);
});
