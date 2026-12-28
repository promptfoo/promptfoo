import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  CustomCodeProviderOptionsInputJsonSchema,
  CustomCodeProviderOptionsInputSchema,
  ExecProviderOptionsInputJsonSchema,
  ExecProviderOptionsInputSchema,
  GolangProviderOptionsInputJsonSchema,
  GolangProviderOptionsInputSchema,
  JavaScriptConfigInputSchema,
  JavaScriptProviderOptionsInputJsonSchema,
  JavaScriptProviderOptionsInputSchema,
  PythonConfigInputJsonSchema,
  PythonConfigInputSchema,
  PythonProviderOptionsInputJsonSchema,
  PythonProviderOptionsInputSchema,
  RubyProviderOptionsInputJsonSchema,
  RubyProviderOptionsInputSchema,
} from '../../src/contracts';

const ajv = new Ajv({ strict: false });
const validate = ajv.compile(CustomCodeProviderOptionsInputJsonSchema);
const families = [
  [
    JavaScriptProviderOptionsInputSchema,
    JavaScriptProviderOptionsInputJsonSchema,
    ['file://missing.mjs', './provider.ts', 'C:\\dir\\agent.CTS'],
  ],
  [
    PythonProviderOptionsInputSchema,
    PythonProviderOptionsInputJsonSchema,
    [
      'python:agent.py',
      'file://{{ env.DIR }}/agent.py:ask',
      'file://agent.py:{{ env.FN }}',
      'file://agent.py:Agent.{{ env.FN }}',
      'file://agent.py:Agent.rb',
      'python:agent.py:Agent.go',
      'python:agent.py:Agent.json',
    ],
  ],
  [
    GolangProviderOptionsInputSchema,
    GolangProviderOptionsInputJsonSchema,
    ['golang:agent.go:CallApi', 'file://agent.go:call_api', 'file:///dir/agent.go'],
  ],
  [
    RubyProviderOptionsInputSchema,
    RubyProviderOptionsInputJsonSchema,
    [
      'ruby:agent.rb',
      'file://C:/my scripts/agent.rb:ask',
      "ruby:agent.rb:{{ env['FN'] }}",
      'ruby:agent.rb:Agent.py',
      'ruby:agent.rb:Agent.go',
      'ruby:agent.rb:Agent.yaml',
    ],
  ],
  [
    ExecProviderOptionsInputSchema,
    ExecProviderOptionsInputJsonSchema,
    ['exec: python chain.py', 'exec:node "my script.js"'],
  ],
] as const;

describe('portable custom code provider options', () => {
  it('advertises disjoint routes in the individual schemas and the combined contract', () => {
    for (const [schema, json, ids] of families) {
      const accepts = ajv.compile(json);
      for (const [, , candidates] of families) {
        for (const id of candidates) {
          expect(schema.safeParse({ id }).success, id).toBe(candidates === ids);
          expect(accepts({ id }), id).toBe(candidates === ids);
          expect(CustomCodeProviderOptionsInputSchema.parse({ id })).toEqual({ id });
          expect(validate({ id }), id).toBe(true);
        }
      }
    }
  });

  it.each([
    {
      id: 'python:agent.py:Agent.go',
      config: { workers: 'file://workers.json', timeout: '{{ env.WAIT }}' },
    },
    {
      id: 'file://agent.py:{{ env.FN }}',
      config: { workers: "{{ env['N'] | default(2) }}", timeout: 'file://timeout.yaml' },
    },
    {
      id: 'file://missing.py:ask',
      config: { workers: 3, timeout: 30000, pythonExecutable: '{{ env.PYTHON }}' },
    },
    { id: 'file://missing.go', config: { goExecutable: '/usr/bin/go' } },
    { id: 'file://missing.rb', config: { rubyExecutable: 'ruby' } },
    { id: './missing.js', config: { workers: 'owned by this module' } },
    { id: 'exec:missing --flag', config: { basePath: './scripts' } },
  ])('round-trips $id without loading code or resolving references', ({ id, config }) => {
    const input = {
      id,
      label: 'Example',
      env: { CUSTOM_SETTING: 'value' },
      inputs: { question: '{{prompt}}' },
      config: {
        ...config,
        custom: [null, true, 0, { settings: 'file://missing.json', text: '{{vars.question}}' }],
      },
    };
    expect(CustomCodeProviderOptionsInputSchema.parse(input)).toEqual(input);
    expect(validate(input)).toBe(true);
  });

  it.each([
    {},
    { id: 'exec:   ' },
    { id: 'python:' },
    { id: 'go:app.go' },
    { id: 'file://agent.go:Ask' },
    { id: 'golang:agent.go:call_embedding_api' },
    { id: 'app.py' },
    { id: 'file://app.py:' },
    { id: 'file://app.py:Agent.go' },
    { id: 'file://app.py:Agent.json' },
    { id: 'file://app.py:Agent.yaml' },
    { id: 'file://app.py:Agent.yml' },
    { id: 'file://app.rb:Agent.go' },
    { id: 'file://app.rb:Agent.py' },
    { id: 'file://app.rb:Agent.json' },
    { id: 'file://app.rb:two words' },
    { id: 'file://app.py:{{ vars.function }}' },
    { id: 'file://app.go:{{ env.FN }}' },
    { id: 'file://app.js:ask' },
    { id: 'file://provider.yaml' },
    { id: 'https://example.com/app.js' },
    { id: 'openai:chat:app.ts' },
    { id: 'file://app.jsx' },
    { id: 'python:agent.py', config: { workers: 0 } },
    { id: 'file://agent.py', config: { workers: 1.5 } },
    { id: 'file://agent.py:ask', config: { timeout: 'slow' } },
    { id: 'file://agent.py:ask', config: { timeout: 'file://' } },
    { id: 'file://agent.py:ask', config: { workers: '{{ vars.workers }}' } },
    { id: 'file://agent.py:ask', config: { workers: false } },
    { id: 'file://agent.py', config: { pythonExecutable: false } },
    { id: 'golang:agent.go', config: { goExecutable: ' ' } },
    { id: 'ruby:agent.rb', config: { rubyExecutable: [] } },
    { id: 'exec:run', config: { basePath: 1 } },
    { id: 'agent.ts', config: [] },
    { id: 'agent.ts', extra: true },
  ])('rejects %j in both Zod and JSON Schema', (input) => {
    expect(CustomCodeProviderOptionsInputSchema.safeParse(input).success).toBe(false);
    expect(validate(input)).toBe(false);
  });

  it.each([
    ['promptfoo://provider/12345678-1234-1234-1234-123456789abc', true],
    ['{{ env.TARGET }}', true],
    ['promptfoo://provider/{{ env.TARGET_ID }}', true],
    ['promptfoo://provider/', false],
    ['12345678-1234-1234-1234-123456789abc', false],
    [123, false],
  ])('checks the reserved linkedTargetId %j in every family', (linkedTargetId, expected) => {
    const config = { linkedTargetId };
    expect(PythonConfigInputSchema.safeParse(config).success).toBe(expected);
    expect(ajv.compile(PythonConfigInputJsonSchema)(config)).toBe(expected);
    for (const [schema, json, [id]] of families) {
      const input = { id, config };
      expect(schema.safeParse(input).success).toBe(expected);
      expect(ajv.compile(json)(input)).toBe(expected);
      expect(CustomCodeProviderOptionsInputSchema.safeParse(input).success).toBe(expected);
      expect(validate(input)).toBe(expected);
    }
  });

  it('preserves and validates own __proto__ keys without changing prototypes or neighboring keys', () => {
    const config = JSON.parse(
      '{"__proto__":{"probe":true},"$__proto__":1,"$ref":"#/settings","payload":[{"__proto__":{"nested":2}}]}',
    );
    const input = { id: './agent.js', config };
    expect(validate(input)).toBe(true);
    const parsed = CustomCodeProviderOptionsInputSchema.parse(input).config!;
    expect(parsed).toStrictEqual(config);
    expect(JavaScriptConfigInputSchema.parse(config)).toStrictEqual(config);
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.getPrototypeOf((parsed.payload as object[])[0])).toBe(Object.prototype);
    expect(Object.hasOwn(Object.prototype, 'probe')).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'nested')).toBe(false);
    config.payload[0].__proto__.nested = () => {};
    expect(CustomCodeProviderOptionsInputSchema.safeParse(input).success).toBe(false);
  });

  it('rejects non-JSON script options', () => {
    expect(
      CustomCodeProviderOptionsInputSchema.safeParse({
        id: 'agent.ts',
        config: { nested: [{ callback() {} }] },
      }).success,
    ).toBe(false);
  });
});
