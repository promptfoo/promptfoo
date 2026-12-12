import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { sanitizeResultForJsonlArtifact } from '../../src/evaluator/resultProcessing';

import type { Assertion, AssertionValue } from '../../src/types/index';

const yaml = 'type: object\nproperties:\n  name: { type: string }\nrequired: [name]';
const schema = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };

describe.each([
  ['is-json', '', 'Expected output to not be valid JSON'],
  ['contains-json', 'Answer: ', 'Expected output to not contain valid JSON'],
] as const)('%s', (type, prefix, reason) => {
  const valid = prefix + '{"name":"Ana"}';
  const invalid = prefix + '{"other":1}';

  function grade(output: string, value?: AssertionValue, inverse = false) {
    const assertionType = inverse ? (`not-${type}` as const) : type;
    return runAssertion({
      assertion: { type: assertionType, value },
      test: {},
      providerResponse: { output },
    });
  }

  it('accepts JSON and rejects plain text without a schema', async () => {
    expect((await grade(valid)).pass).toBe(true);
    expect((await grade('plain text')).pass).toBe(false);
    expect(await grade(valid, undefined, true)).toMatchObject({ pass: false, score: 0, reason });
  });

  it('enforces the required property in a literal YAML schema', async () => {
    expect((await grade(valid, yaml)).pass).toBe(true);
    expect(await grade(invalid, yaml)).toMatchObject({
      pass: false,
      reason: expect.stringContaining("required property 'name'"),
    });
  });

  it('applies boolean schemas and validates unsupported values even for non-JSON output', async () => {
    for (const value of [false, 'false']) {
      expect((await grade(valid, value)).pass).toBe(false);
      expect((await grade(valid, value, true)).pass).toBe(true);
    }
    expect((await grade(valid, true)).pass).toBe(true);
    expect((await grade(valid, '')).pass).toBe(true);
    await expect(grade('plain text', 0)).rejects.toThrow('boolean value');
  });

  it('reuses equivalent named schemas but rejects conflicting definitions', async () => {
    const named = { ...schema, $id: 'https://example.test/' + type };
    expect((await grade(valid, named)).pass).toBe(true);
    expect((await grade(valid, structuredClone(named))).pass).toBe(true);
    await expect(grade(valid, { ...named, required: ['other'] })).rejects.toThrow('already exists');
  });

  it('rejects a number in place of a schema', async () => {
    await expect(grade(valid, 42)).rejects.toThrow('must have a string, object, or boolean value');
  });

  it('enforces the schema returned by a file function and reports a missing return', async () => {
    const fromScript = (output: string, reference?: typeof schema | boolean) =>
      cliState.withBasePath(path.resolve(__dirname, '../fixtures/file-script-assertions'), () =>
        runAssertion({
          assertion: { type, value: 'file://rubric-generator.cjs:reference' },
          test: { vars: reference === undefined ? {} : { reference } },
          providerResponse: { output },
        }),
      );
    await expect(fromScript(valid)).rejects.toThrow('does not export a JSON schema');
    expect((await fromScript(valid, false)).pass).toBe(false);
    expect((await fromScript(valid, schema)).pass).toBe(true);
    expect(await fromScript(invalid, schema)).toMatchObject({
      pass: false,
      reason: expect.stringContaining("required property 'name'"),
    });
  });
});

it('rejects an encoded scheme instead of resolving it to the built-in meta-schema', async () => {
  await expect(
    runAssertion({
      assertion: { type: 'is-json', value: '$ref: "%68ttp://json-schema.org/draft-07/schema#"' },
      test: {},
      providerResponse: { output: '{}' },
    }),
  ).rejects.toThrow('URI scheme is malformed');
});

const date = {
  type: 'object',
  required: ['date'],
  properties: { date: { type: 'string', format: 'date' } },
};
const valid = '{"date":"2021-08-29"}';
const invalid = '{"date":"yesterday"}';

function dated(type: Assertion['type'], output: string) {
  return runAssertion({ assertion: { type, value: date }, test: {}, providerResponse: { output } });
}

it('matches a complete document with a valid date before negating', async () => {
  expect((await dated('is-json', valid)).pass).toBe(true);
  expect(await dated('is-json', invalid)).toMatchObject({
    pass: false,
    reason: expect.stringContaining('must match format "date"'),
  });
  expect(await dated('not-is-json', valid)).toMatchObject({
    pass: false,
    score: 0,
    reason: 'Output is JSON that conforms to the provided schema',
  });
  for (const output of [invalid, 'Answer: ' + valid]) {
    expect(await dated('not-is-json', output)).toMatchObject({ pass: true, score: 1 });
  }
});

it('matches a conforming date fragment in either order before negating', async () => {
  expect((await dated('contains-json', `First ${invalid} then ${valid}`)).pass).toBe(true);
  expect(await dated('not-contains-json', `First ${valid} then ${invalid}`)).toMatchObject({
    pass: false,
    score: 0,
    reason: 'Output contains JSON conforming to the provided schema',
  });
  for (const output of ['answer: ' + invalid, 'plain text']) {
    expect(await dated('not-contains-json', output)).toMatchObject({ pass: true, score: 1 });
  }
});

it('isolates strict keywords across concurrent evaluations and enforces email formats in both', async () => {
  const email = { type: 'string', format: 'email' };
  const tagged = { ...email, extraKeyword: true };
  const valid = '"team@example.com"';
  const invalid = '"invalid"';
  const grade = (output: string, value: object) =>
    runAssertion({ assertion: { type: 'is-json', value }, test: {}, providerResponse: { output } });

  await expect(grade(valid, tagged)).rejects.toThrow('unknown keyword');
  await Promise.all([
    cliState.withEnv({ PROMPTFOO_DISABLE_AJV_STRICT_MODE: 'true' }, async () => {
      expect((await grade(valid, tagged)).pass).toBe(true);
      expect((await grade(invalid, tagged)).pass).toBe(false);
    }),
    cliState.withEnv({ PROMPTFOO_DISABLE_AJV_STRICT_MODE: 'false' }, async () => {
      expect((await grade(valid, email)).pass).toBe(true);
      expect((await grade(invalid, email)).pass).toBe(false);
      await expect(grade(valid, tagged)).rejects.toThrow('unknown keyword');
    }),
  ]);
  await expect(grade(valid, tagged)).rejects.toThrow('unknown keyword');
});

it('reuses the inline schema when a later JSON object matches', async () => {
  const assertion = {
    type: 'contains-json' as const,
    value: JSON.stringify({ $id: 'https://example.test/contains-json-fixture', ...schema }),
  };
  const result = await runAssertion({
    assertion,
    test: {},
    providerResponse: { output: 'First {"name":1}, then {"name":"fixture"}' },
  });
  expect(result.pass).toBe(true);
});

describe('schema diagnostics', () => {
  it.each(['is-json', 'contains-json'] as const)(
    'protects validation and YAML errors in %s',
    async (type) => {
      const check = (value: AssertionValue, output: string) =>
        runAssertion({
          assertion: { type, value },
          test: {},
          providerResponse: { output },
        });
      const value = {
        type: 'object',
        properties: { password: { type: 'string', pattern: '^opaque$' } },
      };
      const grade = await check(value, '{"password":"wrong"}');
      expect(grade.pass).toBe(false);
      expect(grade.reason).toContain('must match pattern');
      expect(grade.reason).not.toContain('opaque');
      expect((await check(value, '{"password":"opaque"}')).pass).toBe(true);
      await expect(check('properties:\n  password: {const: "opaque"', '{}')).rejects.toThrow(
        /^Invalid inline assertion schema at line 2, column \d+$/,
      );
    },
  );

  it.each([
    'properties:\n  password:\n    type: string\n    pattern: "^{{password}}$"',
    '{"properties":{"password":{"type":"string","pattern":"^{{password}}$"}}}',
  ])(
    'projects rendered inline schemas in grading metadata without changing the live result',
    async (value) => {
      const assertion = { type: 'is-json' as const, value };
      const testCase = { vars: { password: 'opaque' }, assert: [assertion] };
      const response = { output: '{"password":"wrong"}' };
      const gradingResult = await runAssertion({
        prompt: 'test',
        assertion,
        test: testCase,
        providerResponse: response,
      });
      const artifact = sanitizeResultForJsonlArtifact({ testCase, gradingResult, response });
      expect(gradingResult.metadata?.renderedAssertionValue).toContain('opaque');
      expect(JSON.stringify(artifact)).not.toContain('opaque');
      expect(artifact.gradingResult.score).toBe(0);
      expect(artifact.response).toEqual(response);
    },
  );
});

describe('contains-json counts only JSON', () => {
  function grade(output: string, value?: AssertionValue, inverse = false) {
    return runAssertion({
      assertion: { type: inverse ? 'not-contains-json' : 'contains-json', value },
      test: {},
      providerResponse: { output },
    });
  }

  it.each([
    'Dear {name}, your order has shipped.',
    'function add(a, b) { return a + b; }',
    'The probability is \\frac{3}{8}.',
    'body { color: red; }',
  ])('finds no JSON in %j', async (output) => {
    expect(await grade(output)).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected output to contain valid JSON',
    });
    expect(await grade(output, undefined, true)).toMatchObject({ pass: true, score: 1 });
  });

  it('finds the JSON after a template placeholder', async () => {
    const output = 'Hi {name}, here it is: {"name": "Ana"}';
    expect((await grade(output, schema)).pass).toBe(true);
    expect((await grade(output, undefined, true)).pass).toBe(false);
  });

  it('does not read a JavaScript object literal as JSON for the schema', async () => {
    expect(await grade("const user = { name: 'Ana' };", schema)).toMatchObject({
      pass: false,
      reason: 'Expected output to contain valid JSON',
    });
  });
});
