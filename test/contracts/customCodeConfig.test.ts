import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  CustomCodeProviderOptionsInputJsonSchema,
  CustomCodeProviderOptionsInputSchema,
  ExecProviderOptionsInputJsonSchema,
  ExecProviderOptionsInputSchema,
  GolangProviderOptionsInputJsonSchema,
  GolangProviderOptionsInputSchema,
  JavaScriptProviderOptionsInputJsonSchema,
  JavaScriptProviderOptionsInputSchema,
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
    ['python:agent.py', 'file://{{ env.DIR }}/agent.py:ask'],
  ],
  [
    GolangProviderOptionsInputSchema,
    GolangProviderOptionsInputJsonSchema,
    ['golang:agent.go:CallApi', 'file://agent.go:call_api', 'file:///dir/agent.go'],
  ],
  [
    RubyProviderOptionsInputSchema,
    RubyProviderOptionsInputJsonSchema,
    ['ruby:agent.rb', 'file://C:/my scripts/agent.rb:ask'],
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
    { id: 'file://app.js:ask' },
    { id: 'file://provider.yaml' },
    { id: 'https://example.com/app.js' },
    { id: 'openai:chat:app.ts' },
    { id: 'file://app.jsx' },
    { id: 'python:agent.py', config: { workers: 0 } },
    { id: 'file://agent.py', config: { workers: 1.5 } },
    { id: 'file://agent.py:ask', config: { timeout: 'slow' } },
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

  it('rejects non-JSON script options', () => {
    expect(
      CustomCodeProviderOptionsInputSchema.safeParse({
        id: 'agent.ts',
        config: { nested: [{ callback() {} }] },
      }).success,
    ).toBe(false);
  });
});
