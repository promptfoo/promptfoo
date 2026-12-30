import fs from 'fs';
import path from 'path';

import Ajv from 'ajv';
import { globSync } from 'glob/raw';
import * as yaml from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AssertionSchema,
  GradingConfigSchema,
  isGradingResult,
  OutputConfigSchema,
  TestCaseSchema,
  TestSuiteConfigSchema,
  TestSuiteSchema,
  UnifiedConfigSchema,
  VarsSchema,
} from '../../src/types/index';
import { dereferenceConfig } from '../../src/util/config/load';
import { PromptConfigSchema } from '../../src/validators/prompts';
import { createMockProvider } from '../factories/provider';

import type { GradingResult, TestSuiteConfig } from '../../src/types/index';

describe('AssertionSchema', () => {
  it('preserves the assertion type, comparison options and grading metadata', () => {
    const assertion = {
      type: 'similar',
      value: 'expected',
      threshold: 0.8,
      weight: 2,
      provider: 'openai:gpt-4o-mini',
      rubricPrompt: 'Custom rubric prompt',
      metric: 'similarity_score',
      transform: 'output.toLowerCase()',
    };
    expect(AssertionSchema.parse(assertion)).toEqual(assertion);
  });

  it('keeps a negated assertion and its list of values', () => {
    const assertion = { type: 'not-contains-all', value: ['one', 'two'] };
    expect(AssertionSchema.parse(assertion)).toEqual(assertion);
  });

  it('preserves a callable assertion value', () => {
    const predicate = (output: string) => output === 'expected';
    expect(AssertionSchema.parse({ type: 'javascript', value: predicate }).value).toBe(predicate);
  });
});

describe('VarsSchema', () => {
  it('preserves scalar, array and nested variable values', () => {
    const vars = {
      input: 'hello',
      count: 0,
      enabled: false,
      strings: ['a', 'b'],
      numbers: [1, 2],
      booleans: [true, false],
      messages: [{ text: 'hello' }],
      metadata: { nested: { enabled: true } },
    };
    expect(VarsSchema.parse(vars)).toEqual(vars);
  });

  it.each([null, undefined, Symbol('invalid'), () => 1])('rejects variable value %s', (value) => {
    expect(() => VarsSchema.parse({ input: 'valid', value })).toThrow(z.ZodError);
  });
});

describe('isGradingResult', () => {
  const grade = { pass: true, score: 1, reason: '' };
  const branch = (...componentResults: GradingResult[]) => ({ ...grade, componentResults });

  it('accepts optional diagnostics on a failing grade', () => {
    expect(
      isGradingResult({
        pass: false,
        score: 0,
        reason: 'Partial',
        namedScores: { accuracy: 0 },
        componentResults: [],
        tokensUsed: { total: 100 },
        assertion: { type: 'equals', value: 'expected' },
        comment: 'Needs improvement',
      }),
    ).toBe(true);
  });

  it('accepts a null metric map or child list at the root and on a child', () => {
    const nullable: GradingResult[] = [
      { ...grade, namedScores: null },
      { ...grade, namedScoreWeights: null },
      { ...grade, componentResults: null },
    ];
    for (const result of nullable) {
      expect(isGradingResult(result)).toBe(true);
    }
    expect(isGradingResult(branch(...nullable))).toBe(true);
  });

  it('requires a verdict, numeric score, and reason on an object', () => {
    for (const result of [
      null,
      undefined,
      123,
      'text',
      {},
      { pass: true, score: 1 },
      { pass: true, reason: 'test' },
      { score: 1, reason: 'test' },
    ]) {
      expect(isGradingResult(result), JSON.stringify(result)).toBe(false);
    }
  });

  it('rejects incorrectly typed fields on a complete grade', () => {
    for (const [field, value] of Object.entries({
      pass: 'true',
      score: '1',
      reason: 42,
      namedScores: 'high',
      namedScoreWeights: 'high',
      tokensUsed: '10',
      componentResults: 'invalid',
      assertion: 'equals',
      comment: 42,
    })) {
      expect(isGradingResult({ ...grade, [field]: value }), field).toBe(false);
    }
  });

  it.each([-2, 0, 2])('accepts a finite score of %s in a result and its metrics', (score) => {
    const result = {
      ...grade,
      pass: false,
      score,
      namedScores: { quality: score },
      namedScoreWeights: { quality: 0 },
    };
    expect(isGradingResult({ ...result, componentResults: [{ ...grade, score }] })).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity])(
    'rejects %s in a score, metric, weight or grandchild',
    (value) => {
      const result = { ...grade, score: value };
      expect(isGradingResult(result)).toBe(false);
      expect(isGradingResult(branch(branch(result)))).toBe(false);
      expect(isGradingResult({ ...grade, namedScores: { quality: value } })).toBe(false);
      expect(isGradingResult({ ...grade, namedScoreWeights: { quality: value } })).toBe(false);
    },
  );

  it.each(['score', 'namedScores', 'namedScoreWeights'])(
    'accepts a readable %s and rejects a failed read',
    (field) => {
      const read = vi.fn(() => 0.75);
      const result = { ...grade };
      if (field === 'score') {
        Object.defineProperty(result, field, { get: read });
      } else {
        Object.assign(result, {
          [field]: {
            get quality() {
              return read();
            },
          },
        });
      }
      expect(isGradingResult(result)).toBe(true);
      expect(read).toHaveBeenCalledOnce();
      expect(isGradingResult(branch(result))).toBe(true);
      read.mockImplementation(() => {
        throw new Error('Unavailable');
      });
      expect(isGradingResult(result)).toBe(false);
      expect(isGradingResult(branch(result))).toBe(false);
    },
  );

  it.each(['namedScores', 'namedScoreWeights'])(
    'accepts numeric records in %s without coercion',
    (field) => {
      class Metrics {
        quality = 0.8;
      }
      for (const record of [
        { quality: 2 },
        Object.setPrototypeOf({ quality: -2 }, null),
        new Metrics(),
      ]) {
        expect(isGradingResult({ ...grade, [field]: record })).toBe(true);
      }
      for (const quality of ['1', true, null, undefined]) {
        expect(isGradingResult({ ...grade, [field]: { quality } }), String(quality)).toBe(false);
      }
    },
  );

  it.each(['namedScores', 'namedScoreWeights'])(
    'rejects containers even when disguised as %s records',
    (field) => {
      const hasValidMetrics = (record: unknown) => isGradingResult({ ...grade, [field]: record });
      for (const record of [[], new Date(0), new Map([['quality', 1]]), new Set([1])]) {
        expect(hasValidMetrics(record)).toBe(false);
        Object.defineProperty(record, Symbol.toStringTag, { value: 'Object' });
        expect(hasValidMetrics(record)).toBe(false);
      }
      const inherited = Object.assign(Object.create({ [Symbol.toStringTag]: 'Object' }), {
        quality: 1,
      });
      expect(hasValidMetrics(inherited)).toBe(false);
    },
  );

  it.each([0, 1])('requires an own component at index %s even on a custom prototype', (index) => {
    const children = index ? [grade] : [];
    children.length++;
    const result = { ...grade, componentResults: children };
    expect(isGradingResult(result)).toBe(false);
    expect(isGradingResult(branch(result))).toBe(false);
    const prototype = Object.assign(Object.create(Array.prototype), { [index]: grade });
    Object.setPrototypeOf(children, prototype);
    expect(isGradingResult(result)).toBe(false);
    expect(isGradingResult(branch(result))).toBe(false);

    prototype[index] = { ...grade, score: Infinity };
    children[index] = grade;
    expect(isGradingResult(result)).toBe(true);
    expect(isGradingResult(branch(result))).toBe(true);
  });

  it('reads an own indexed getter once and rejects an unreadable child', () => {
    const children = [grade];
    const read = vi.fn(() => grade);
    Object.setPrototypeOf(
      children,
      Object.assign(Object.create(Array.prototype), { 0: { ...grade, score: Infinity } }),
    );
    Object.defineProperty(children, 0, { get: read });
    const result = { ...grade, componentResults: children };
    expect(isGradingResult(result)).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    expect(isGradingResult(branch(result))).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockImplementation(() => {
      throw new Error('Child unavailable');
    });
    expect(isGradingResult(result)).toBe(false);
  });

  it('validates the indexed contents regardless of a custom iterator', () => {
    const children = new Array<GradingResult>(1);
    const result = { ...grade, componentResults: children };
    children[Symbol.iterator] = () => [grade].values();
    expect(isGradingResult(result)).toBe(false);
    children[0] = { ...grade, score: Infinity };
    expect(isGradingResult(result)).toBe(false);
    children[0] = grade;
    children[Symbol.iterator] = () => {
      throw new Error('Unexpected iteration');
    };
    expect(isGradingResult(result)).toBe(true);
  });

  it('rejects a component that points back to itself or its parent', () => {
    const result = branch();
    result.componentResults.push(result);
    expect(isGradingResult(result)).toBe(false);
    result.componentResults = [branch(result)];
    expect(isGradingResult(result)).toBe(false);
  });

  it('validates a deep tree through its last leaf', () => {
    const leaf = { ...grade };
    let result: GradingResult = leaf;
    for (let depth = 0; depth < 20_000; depth++) {
      result = branch(result);
    }
    expect(isGradingResult(result)).toBe(true);
    leaf.score = Infinity;
    expect(isGradingResult(result)).toBe(false);
  });

  it('validates a shared child once per call and notices a later edit', () => {
    const read = vi.fn(() => true);
    const leaf = Object.defineProperty({ ...grade }, 'pass', { get: read });
    let result = branch(leaf, branch(leaf));
    for (let depth = 0; depth < 8; depth++) {
      result = branch(result, result);
    }
    expect(isGradingResult(result)).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    leaf.score = Infinity;
    expect(isGradingResult(result)).toBe(false);
  });
});

describe('TestCaseSchema', () => {
  it.each([
    'file://./score.js:scoreFunc',
    'file:///absolute/my.score.ts:namespace.scoreFunc',
    'file://score.py:score_func',
  ])('keeps scoring function reference %s for the loader', (assertScoringFunction) => {
    expect(TestCaseSchema.parse({ assertScoringFunction }).assertScoringFunction).toBe(
      assertScoringFunction,
    );
  });

  it('preserves a programmatic scoring function', () => {
    const score = () => ({ pass: true, score: 1, reason: 'passed' });
    expect(TestCaseSchema.parse({ assertScoringFunction: score }).assertScoringFunction).toBe(
      score,
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'should reject invalid per-test repeat %s',
    (repeat) => {
      expect(TestCaseSchema.safeParse({ options: { repeat } }).success).toBe(false);
    },
  );

  // Spreading duplicate keys would silently discard one schema's validation.
  it('composes option schemas without shadowing fields', () => {
    const fields = [
      ...Object.keys(PromptConfigSchema.shape),
      ...Object.keys(OutputConfigSchema.shape),
      ...Object.keys(GradingConfigSchema.shape),
      'disableVarExpansion',
      'disableConversationVar',
      'disableDefaultAsserts',
      'runSerially',
      'repeat',
    ];
    expect(fields).toEqual([...new Set(fields)]);
  });
});

const config = { providers: ['echo'], prompts: ['{{input}}'] };
const suite = {
  providers: [createMockProvider()],
  prompts: [{ raw: '{{input}}', label: 'prompt' }],
};

describe('JSON Schema validation (AJV)', () => {
  it('should validate assertionTemplates and $ref entries in assertion arrays', () => {
    const schemaPath = path.join(__dirname, '../../site/static/config-schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));

    const ajv = new Ajv({ strict: false, allErrors: true });
    const validate = ajv.compile(schema);

    const config = {
      prompts: ['test prompt'],
      providers: ['echo'],
      assertionTemplates: {
        containsPirate: {
          type: 'icontains',
          value: 'arrr',
        },
        groupedChecks: {
          type: 'assert-set',
          assert: [{ $ref: '#/assertionTemplates/containsPirate' }],
        },
      },
      tests: [
        {
          vars: { input: 'test' },
          assert: [
            { $ref: '#/assertionTemplates/containsPirate' },
            { $ref: '#/assertionTemplates/groupedChecks' },
            {
              type: 'assert-set',
              assert: [{ $ref: '#/assertionTemplates/containsPirate' }],
            },
          ],
        },
      ],
    };

    expect(validate(config)).toBe(true);
  });

  it('should only add JSON reference alternatives to assertion arrays', () => {
    const schemaPath = path.join(__dirname, '../../site/static/config-schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
    const refAlternativePaths: string[] = [];

    function walk(node: unknown, pathParts: string[]) {
      if (!node || typeof node !== 'object') {
        return;
      }

      if (
        Array.isArray((node as { anyOf?: unknown }).anyOf) &&
        ((node as { anyOf: unknown[] }).anyOf as unknown[]).some(
          (option) =>
            option &&
            typeof option === 'object' &&
            Array.isArray((option as { required?: unknown }).required) &&
            ((option as { required: unknown[] }).required as unknown[]).includes('$ref'),
        )
      ) {
        refAlternativePaths.push(pathParts.join('.'));
      }

      for (const [key, value] of Object.entries(node)) {
        walk(value, [...pathParts, key]);
      }
    }

    walk(schema, []);

    expect(refAlternativePaths).toHaveLength(2);

    const definitions = schema.definitions as Record<string, { required?: unknown[] }>;
    const getRequired = (option: unknown): unknown[] => {
      if (!option || typeof option !== 'object') {
        return [];
      }
      if (Array.isArray((option as { required?: unknown }).required)) {
        return (option as { required: unknown[] }).required;
      }
      const ref = (option as { $ref?: unknown }).$ref;
      if (typeof ref === 'string') {
        return definitions[ref.split('/').pop()!]?.required ?? [];
      }
      return [];
    };
    const refAlternativeNodes = refAlternativePaths.map((refPath) =>
      refPath
        .split('.')
        .reduce<unknown>(
          (node, key) =>
            node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined,
          schema,
        ),
    );
    const assertionArrayItems = refAlternativeNodes.find((node) =>
      (node as { anyOf?: unknown[] }).anyOf?.some((option) =>
        getRequired(option).includes('assert'),
      ),
    );
    const anyOf = (assertionArrayItems as { anyOf?: unknown[] } | undefined)?.anyOf;
    const acceptsAssertion = anyOf?.some((option) => {
      const required = getRequired(option);
      return required.includes('type') && !required.includes('assert');
    });
    const acceptsAssertionSet = anyOf?.some((option) => getRequired(option).includes('assert'));

    expect(acceptsAssertion).toBe(true);
    expect(acceptsAssertionSet).toBe(true);
  });
});

describe('TestSuiteConfigSchema', () => {
  describe('assertionTemplates field', () => {
    it('should accept referenced assert-set templates after dereferencing', async () => {
      const config = {
        providers: ['echo'],
        prompts: ['hello'],
        assertionTemplates: {
          containsHello: {
            type: 'contains',
            value: 'hello',
          },
          groupedChecks: {
            type: 'assert-set',
            assert: [{ $ref: '#/assertionTemplates/containsHello' }],
          },
        },
        tests: [{ assert: [{ $ref: '#/assertionTemplates/groupedChecks' }] }],
      };

      const dereferencedConfig = await dereferenceConfig(config as unknown as TestSuiteConfig);
      const result = TestSuiteConfigSchema.safeParse(dereferencedConfig);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toMatchObject({
          tests: [
            {
              assert: [
                {
                  type: 'assert-set',
                  assert: [{ type: 'contains', value: 'hello' }],
                },
              ],
            },
          ],
        });
      }
    });
  });

  it('coerces numeric and boolean env overrides to strings', () => {
    const env = {
      OPENAI_API_KEY: 'example',
      PROMPTFOO_MAX_CONCURRENCY: 2,
      CUSTOM_DEBUG: true,
      CUSTOM_VERBOSE: false,
    };
    expect(TestSuiteConfigSchema.parse({ ...config, env }).env).toEqual({
      OPENAI_API_KEY: 'example',
      PROMPTFOO_MAX_CONCURRENCY: '2',
      CUSTOM_DEBUG: 'true',
      CUSTOM_VERBOSE: 'false',
    });
  });

  it('defaults the OTLP HTTP receiver to loopback', () => {
    const result = TestSuiteConfigSchema.parse({
      ...config,
      tracing: { enabled: true, otlp: { http: {} } },
    });
    expect(result.tracing?.otlp?.http?.host).toBe('127.0.0.1');
  });
});

describe('example configurations', () => {
  const rootDir = path.join(__dirname, '../..');
  const configFiles = globSync(`${rootDir}/examples/**/promptfooconfig.{yaml,yml,json}`, {
    windowsPathsNoEscape: true,
  });

  it('discovers example configs', () => {
    expect(configFiles.length).toBeGreaterThan(0);
  });

  for (const file of configFiles) {
    it(`should validate ${path.relative(rootDir, file)}`, async () => {
      const configContent = fs.readFileSync(file, 'utf8');
      const config = yaml.load(configContent) as Record<string, unknown>;
      const dereferencedConfig = await dereferenceConfig(config as TestSuiteConfig);
      // Red team configs may omit prompts. Supply the same default as readConfig.
      const defaults = dereferencedConfig.redteam === undefined ? {} : { prompts: ['{{prompt}}'] };
      UnifiedConfigSchema.parse({ ...defaults, ...dereferencedConfig });
    });
  }
});

describe('UnifiedConfigSchema', () => {
  it('removes absent or empty extensions', () => {
    for (const extensions of [null, undefined, []]) {
      expect(UnifiedConfigSchema.parse({ ...config, extensions }).extensions).toBeUndefined();
    }
  });

  it('keeps a configured list of extensions', () => {
    const extensions = ['file://extension.js:run', 'ext2'];
    expect(UnifiedConfigSchema.parse({ ...config, extensions }).extensions).toEqual(extensions);
  });
});

describe('TestSuiteSchema extensions', () => {
  it('allows null and empty lists after resolving the config', () => {
    expect(TestSuiteSchema.safeParse({ ...suite, extensions: null }).success).toBe(true);
    expect(TestSuiteSchema.safeParse({ ...suite, extensions: [] }).success).toBe(true);
  });

  it('keeps Python and JavaScript hooks with their entrypoints', () => {
    const extensions = [
      'file://./relative.py:run',
      'file:///absolute.py:run',
      'file://hooks.js:run',
      'file://./relative.ts:run',
      'file:///absolute.mjs:run',
      'file://hooks.cjs:run',
    ];
    expect(TestSuiteSchema.parse({ ...suite, extensions }).extensions).toEqual(extensions);
  });

  it.each([
    ['path/to/file.py:function_name', 'Missing file:// prefix'],
    ['file://path/to/file.txt:function_name', 'Invalid file extension'],
    ['file://path/to/file.py', 'Missing function name'],
    ['file://path/to/file.py:', 'Empty function name'],
    ['file://:function_name', 'Missing file path'],
    ['file://path/to/file.py:function_name:extra_arg', 'Extra argument'],
  ])('should reject invalid extension path: %s (%s)', (extension, _reason) => {
    const result = TestSuiteSchema.safeParse({ ...suite, extensions: [extension] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toMatch(/Extension must/);
  });
});

describe.each([
  { stage: 'authored config', base: config, schema: TestSuiteConfigSchema },
  { stage: 'resolved suite', base: suite, schema: TestSuiteSchema },
])('defaultTest in the $stage', ({ base, schema }) => {
  it('accepts omitted defaults and file references with the required prefix', () => {
    expect(schema.parse(base).defaultTest).toBeUndefined();
    const defaultTest = 'file://defaults.yaml';
    expect(schema.parse({ ...base, defaultTest }).defaultTest).toBe(defaultTest);
    expect(() => schema.parse({ ...base, defaultTest: 'defaults.yaml' })).toThrow(
      'defaultTest string must start with file://',
    );
  });

  it('preserves inline defaults while omitting the description', () => {
    const defaults = {
      assert: [{ type: 'contains', value: 'test' }],
      vars: { enabled: true },
      options: { provider: 'echo' },
      threshold: 0.8,
    };
    expect(
      schema.parse({
        ...base,
        defaultTest: { ...defaults, description: 'Example' },
      }).defaultTest,
    ).toEqual(defaults);
  });
});
