import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';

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

  it('keeps the compiled definition independent of a mutable caller', async () => {
    const named = { $id: 'https://example.test/input-' + type, required: ['name'] };
    Object.setPrototypeOf(named, null);
    expect((await grade(valid, named)).pass).toBe(true);
    expect((await grade(valid, named)).pass).toBe(true);
    named.required[0] = 'other';
    await expect(grade(valid, { ...named })).rejects.toThrow('already exists');
    expect((await grade(valid, { ...named, required: ['name'] })).pass).toBe(true);
  });

  it('rejects async validators before registering their ID', async () => {
    const id = 'https://example.test/async-' + type;
    await expect(grade(valid, { $id: id, $async: true })).rejects.toThrow('synchronous');
    expect((await grade(valid, { $id: id, type: 'object' })).pass).toBe(true);
  });

  it('does not invoke an async meta-schema registered by a parent', async () => {
    const id = 'https://example.test/async-child-' + type;
    const child = { $id: id, $async: true, type: 'object', required: ['missing'] };
    const parent = { $id: id + '-parent', definitions: { child } };
    expect((await grade(valid, parent)).pass).toBe(true);
    await expect(grade(valid, { $schema: id, type: 'object' })).rejects.toThrow('synchronous');
  });

  it('does not reuse a meta-schema under an anonymous parent', async () => {
    const child = { $id: 'https://example.test/anonymous-' + type, type: 'object' };
    expect((await grade(valid, { allOf: [child] })).pass).toBe(true);
    await expect(grade(valid, { $schema: child.$id, type: 'object' })).rejects.toThrow(
      'anonymous parent',
    );
  });

  it('resolves an explicit meta-schema pointer under a named parent', async () => {
    const id = 'https://example.test/pointer-' + type;
    const parent = { $id: id, definitions: { meta: { required: ['type'] } } };
    expect((await grade(valid, parent)).pass).toBe(true);
    const $schema = id + '#/definitions/meta';
    expect((await grade(valid, { $schema, type: 'object' })).pass).toBe(true);
    await expect(grade(valid, { $schema })).rejects.toThrow('schema is invalid');
  });

  it('checks a self-describing schema even when a parent registered it', async () => {
    const id = 'https://example.test/embedded-' + type;
    const child = { $id: id, $schema: id, type: 'object', required: ['name'] };
    expect((await grade(valid, { $id: id + '-parent', definitions: { child } })).pass).toBe(true);
    await expect(grade(valid, child)).rejects.toThrow('schema is invalid');
  });

  it('validates a self-describing schema without retaining rejected definitions', async () => {
    const id = 'https://example.test/meta-' + type;
    const self = { $id: id, $schema: id + '#', type: 'object' };
    const child = { $id: id + '-child', required: ['missing'] };
    await expect(grade(valid, { ...self, required: ['type', 'type'] })).rejects.toThrow(
      'schema is invalid',
    );
    await expect(grade(valid, { ...self, allOf: [child] })).rejects.toThrow('schema is invalid');
    expect((await grade(valid, { $id: child.$id, type: 'object' })).pass).toBe(true);
    expect((await grade(valid, self)).pass).toBe(true);
    expect((await grade(valid, { ...self })).pass).toBe(true);
    expect((await grade(valid, { $ref: id })).pass).toBe(true);
  });

  it('preserves a prior nested schema when a self-describing schema fails', async () => {
    const id = 'https://example.test/rejected-' + type;
    const child = { $id: id + '-child', type: 'object', required: ['name'] };
    expect((await grade(valid, { $id: id + '-prior', allOf: [child] })).pass).toBe(true);

    const rejected = { $id: id, $schema: id, allOf: [{ ...child, required: ['other'] }] };
    await expect(grade(valid, rejected)).rejects.toThrow('schema is invalid');
    expect((await grade(valid, { $ref: child.$id })).pass).toBe(true);
    expect((await grade(invalid, { $ref: child.$id })).pass).toBe(false);
  });

  it('keeps a rejected definition out of the named schema registry', async () => {
    const named = { ...schema, $id: 'https://example.test/invalid-' + type };
    const malformed = { ...named, minProperties: -1 };
    await expect(grade(valid, malformed)).rejects.toThrow('schema is invalid');
    await expect(grade(valid, structuredClone(malformed))).rejects.toThrow('schema is invalid');
    expect((await grade(valid, named)).pass).toBe(true);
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
