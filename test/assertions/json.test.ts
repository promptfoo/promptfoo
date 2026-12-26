import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { getAjv, resetAjv } from '../../src/util/json';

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

  it('reuses compiled literal schemas while keeping rendered constraints distinct', async () => {
    const compile = vi.spyOn(getAjv(), 'compile');
    const value = 'type: object\nproperties:\n  count: { type: number, minimum: {{minimum}} }';
    const gradeCount = (count: number, minimum: number) =>
      runAssertion({
        assertion: { type, value },
        test: { vars: { minimum } },
        providerResponse: { output: prefix + JSON.stringify({ count }) },
      });
    try {
      expect((await gradeCount(3, 2)).pass).toBe(true);
      expect((await gradeCount(1, 2)).pass).toBe(false);
      expect((await gradeCount(3, 4)).pass).toBe(false);
      expect((await gradeCount(3, 2)).pass).toBe(true);

      // Observe the real Ajv validators, rather than replacing compilation.
      const validators = compile.mock.results
        .filter((_result, index) => {
          const [compiled] = compile.mock.calls[index];
          return typeof compiled === 'object' && compiled.properties?.count !== undefined;
        })
        .map((result) => result.value);
      expect(validators.length).toBe(4);
      expect(new Set(validators).size).toBe(2);
      expect(validators[0]).toBe(validators[1]);
      expect(validators[0]).toBe(validators[3]);
    } finally {
      compile.mockRestore();
    }
  });

  it('checks the current meta-schema even after a successful grade', async () => {
    const ajv = getAjv();
    const id = 'https://example.test/meta/' + type;
    const value = JSON.stringify({ $schema: id, type: 'object' });
    ajv.addMetaSchema({ $id: id, type: 'object' });
    try {
      expect((await grade(valid, value)).pass).toBe(true);
      ajv.removeSchema(id);
      await expect(grade(valid, value)).rejects.toThrow('no schema with key or ref');
      ajv.addMetaSchema({ $id: id, type: 'object', required: ['description'] });
      await expect(grade(valid, value)).rejects.toThrow("required property 'description'");
    } finally {
      ajv.removeSchema(id);
    }
  });

  it('checks a replaced keyword in a nested schema', async () => {
    const ajv = getAjv();
    const value = 'type: object\nproperties:\n  name: {checkName: true}';
    ajv.addKeyword({ keyword: 'checkName', validate: () => true });
    try {
      expect((await grade(valid, value)).pass).toBe(true);
      ajv.removeKeyword('checkName');
      ajv.addKeyword({ keyword: 'checkName', validate: () => false });
      expect((await grade(valid, value)).pass).toBe(false);
    } finally {
      ajv.removeKeyword('checkName');
    }
  });

  it('retains scalar schema failures', async () => {
    await expect(grade(valid, 'null')).rejects.toThrow(TypeError);
    await expect(grade(valid, '42')).rejects.toThrow('schema must be object or boolean');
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

it.each(['object', 'text'])(
  'isolates strict keywords in %s schemas across concurrent evaluations',
  async (representation) => {
    const email = { type: 'string', format: 'email' };
    const tagged = { ...email, extraKeyword: true };
    const valid = '"team@example.com"';
    const invalid = '"invalid"';
    const grade = (output: string, value: object) =>
      runAssertion({
        assertion: {
          type: 'is-json',
          value: representation === 'text' ? JSON.stringify(value) : value,
        },
        test: {},
        providerResponse: { output },
      });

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
  },
);

it('recompiles a cached literal schema after the Ajv instance is reset', async () => {
  const value = 'type: string\nminLength: 2';
  const grade = () =>
    runAssertion({
      assertion: { type: 'is-json', value },
      test: {},
      providerResponse: { output: '"ok"' },
    });
  const first = getAjv();
  expect((await grade()).pass).toBe(true);
  resetAjv();
  expect(getAjv()).not.toBe(first);
  const compile = vi.spyOn(getAjv(), 'compile');
  try {
    expect((await grade()).pass).toBe(true);
    expect(compile).toHaveBeenCalledOnce();
  } finally {
    compile.mockRestore();
  }
});

it('resolves a text schema again when its referenced definition changes', async () => {
  const ajv = getAjv();
  const id = 'https://example.test/changing-text-reference';
  const register = (minimum: number) => ajv.addSchema({ $id: id, type: 'number', minimum });
  const grade = () =>
    runAssertion({
      assertion: { type: 'is-json', value: `$ref: ${id}` },
      test: {},
      providerResponse: { output: '3' },
    });
  register(2);
  expect((await grade()).pass).toBe(true);
  ajv.removeSchema(id);
  register(4);
  expect((await grade()).pass).toBe(false);
  ajv.removeSchema(id);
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
