import * as fs from 'fs';
import * as path from 'path';

import Ajv from 'ajv';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InputDefinitionObjectSchema } from '../src/contracts/shared';
import { UnifiedConfigSchema } from '../src/types';
import { normalizeConfigDraft, UnifiedConfigDraftSchema } from '../src/types/configDraft';
import { pluginOptions } from '../src/validators/redteam';
import type { SchemaObject } from 'ajv';

const schemaPath = path.join(__dirname, '../site/static/config-schema.json');
const schema: SchemaObject = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

// Follow an editor field path through references and composed schemas. [] selects array items.
function declarations(node: SchemaObject, ...path: string[]): SchemaObject[] {
  if (typeof node.$ref === 'string') {
    const target = node.$ref
      .slice(2)
      .split('/')
      .reduce((value, key) => value[key], schema);
    return declarations(target, ...path);
  }

  const branches: SchemaObject[] = [
    ...(node.allOf ?? []),
    ...(node.anyOf ?? []),
    ...(node.oneOf ?? []),
  ];
  const matches = branches.flatMap((branch) => declarations(branch, ...path));
  const [key, ...rest] = path;
  if (key === undefined) {
    return [node, ...matches];
  }
  const field = key === '[]' ? node.items : node.properties?.[key];
  return field ? [...declarations(field, ...rest), ...matches] : matches;
}

describe('config-schema.json', () => {
  const baseConfig = { prompts: ['hello'], providers: ['echo'] };
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  const validate = (config: unknown) => ajv.validate(schema, config);

  function expectAccepted(config: unknown) {
    expect(validate(config), ajv.errorsText()).toBe(true);
  }

  it.each([undefined, 'text', 'image', 'docx', 'pdf'])(
    'validates templates for %s inputs',
    (type) => {
      const inputSchema = z.toJSONSchema(InputDefinitionObjectSchema, { target: 'draft-07' });
      for (const [template, valid] of [
        [undefined, true],
        [{ source: 'file' }, false],
        [{ source: 'file', path: './invoice.pdf' }, type === 'pdf'],
        [{ source: 'generated', description: 'An invoice' }, type === 'pdf'],
      ] as const) {
        const input = { description: 'Invoice', type, config: { template } };
        const provider = { id: 'echo', inputs: { document: input } };
        expect(InputDefinitionObjectSchema.safeParse(input).success).toBe(valid);
        expect(ajv.validate(inputSchema, input), ajv.errorsText()).toBe(valid);
        expect(validate({ ...baseConfig, redteam: { provider } }), ajv.errorsText()).toBe(valid);
      }
    },
  );

  it('accepts combined default options and mixed internal and user metadata (#7096)', () => {
    const fixture = path.join(__dirname, 'smoke/fixtures/configs/schema-validation-7096.yaml');
    expectAccepted(load(fs.readFileSync(fixture, 'utf8')));
  });

  it('preserves combined options and custom metadata in both default and row schemas (#7097)', () => {
    const options = {
      prefix: 'Question:',
      suffix: 'Answer:',
      transform: 'output.trim()',
      storeOutputAs: 'answer',
      provider: { id: 'openai:gpt-4o-mini', config: { temperature: 0 } },
      rubricPrompt: 'Check the answer',
      disableVarExpansion: false,
      disableConversationVar: true,
      runSerially: true,
      repeat: 3,
      response_format: { type: 'json_object' },
      custom_option: 'custom_value',
    };
    const metadata = {
      pluginConfig: { option: true },
      strategyConfig: { option: 'abc' },
      tag: 'math',
      experimentId: 123,
      context: { nested: { question: 'How much?' } },
    };
    const row = { options, metadata };
    const defaultTest = {
      options: { ...options, provider: 'openai:gpt-4o-mini', runSerially: false },
      metadata,
    };
    const config = { ...baseConfig, defaultTest, tests: [row] };
    expectAccepted(config);
    const parsed = UnifiedConfigSchema.parse(config);
    expect(parsed.defaultTest).toEqual(defaultTest);
    expect(parsed.tests).toEqual([row]);
  });

  describe('editor completion', () => {
    it('declares evaluation fields and redteam settings', () => {
      for (const key of ['prompts', 'providers', 'tests', 'scenarios', 'defaultTest']) {
        expect(declarations(schema, key), key).not.toHaveLength(0);
      }
      expect(declarations(schema, 'redteam', 'strategies')).not.toHaveLength(0);
    });

    it('suggests the Vertex project in suite and provider env overrides', () => {
      const env = { GOOGLE_CLOUD_PROJECT: 'my-project' };
      expectAccepted({
        prompts: ['Embed this'],
        providers: [{ id: 'vertex:embedding:gemini-embedding-001', env }],
      });

      for (const scope of [[], ['providers', '[]']]) {
        expect(declarations(schema, ...scope, 'env', 'GOOGLE_CLOUD_PROJECT')).toContainEqual(
          expect.objectContaining({ type: 'string' }),
        );
      }
    });

    it('suggests each built-in plugin once for shorthand and configured plugins (#4773)', () => {
      const expected = [...new Set(pluginOptions)].sort();
      expect(expected).toEqual(
        expect.arrayContaining([
          'bias',
          'bias:age',
          'bias:disability',
          'bias:gender',
          'bias:race',
          'default',
          'harmful',
          'pii',
        ]),
      );
      for (const field of [[], ['id']]) {
        const choices = declarations(schema, 'redteam', 'plugins', '[]', ...field);
        const values = choices.flatMap((choice) => choice.enum ?? []);
        expect(values.sort()).toEqual(expected);
      }
    });
  });

  describe('external trace providers', () => {
    const endpoint = 'https://trace.example.com';
    const tempo = { id: 'tempo', endpoint, timeout: 1 };
    const braintrust = {
      id: 'braintrust',
      endpoint,
      projectId: '60bf8280-2df9-4ab8-8967-dfc69172d60c',
      auth: { token: 'secret' },
    };
    const langfuse = { id: 'langfuse', endpoint, auth: { username: 'public', password: 'secret' } };
    const withTracing = (provider: object, queryDelay = 0) => ({
      ...baseConfig,
      tracing: { provider, queryDelay },
    });

    it.each([tempo, braintrust, langfuse])('requires the id and endpoint for $id', (provider) => {
      expectAccepted(withTracing(provider));
      expect(validate(withTracing({ ...provider, endpoint: undefined }))).toBe(false);
      expect(validate(withTracing({ ...provider, id: undefined }))).toBe(false);
    });

    it.each([
      { id: 'jaeger', endpoint },
      { ...tempo, timeout: 0 },
      { ...braintrust, projectId: undefined },
      { ...braintrust, auth: undefined },
      { ...braintrust, auth: {} },
      { ...langfuse, auth: undefined },
      { ...langfuse, auth: { username: 'public' } },
      { ...langfuse, auth: { password: 'secret' } },
    ])('rejects unsupported or incomplete trace provider %j', (provider) => {
      expect(validate(withTracing(provider))).toBe(false);
    });

    it('rejects a negative query delay', () => {
      expect(validate(withTracing(tempo, -1))).toBe(false);
    });
  });

  describe('runtime input parity', () => {
    it.each(['scenarios', 'defaultTest', 'redteam'] as const)(
      'rejects malformed %s in the published schema and at runtime',
      (field) => {
        const config = { ...baseConfig, [field]: 42 };

        expect(UnifiedConfigSchema.safeParse(config).success).toBe(false);
        expect(validate(config)).toBe(false);
      },
    );

    it.each([
      ['providers', { providers: ['echo'] }, true],
      ['targets', { targets: ['echo'] }, true],
      ['both spellings', { providers: ['echo'], targets: ['echo'] }, false],
    ] as const)('agrees on %s for provider selection', (_name, selection, expected) => {
      const config = { prompts: ['hello'], ...selection };

      expect(UnifiedConfigSchema.safeParse(config).success).toBe(expected);
      expect(validate(config), ajv.errorsText()).toBe(expected);
    });

    it('leaves provider selection optional for authoring but required for a complete evaluation', () => {
      const config = { prompts: ['hello'] };

      expectAccepted(config);
      expect(UnifiedConfigSchema.safeParse(config).success).toBe(false);
    });

    it.each([
      ['defaulted nested lists may be omitted', {}, true],
      ['boolean tracing settings', { tracing: { enabled: true, maxDepth: 2 } }, true],
      [
        'recursive tracing settings',
        {
          tracing: {
            enabled: false,
            strategies: {
              fixture: { enabled: true, strategies: { nested: { enabled: false, maxDepth: 2 } } },
            },
          },
        },
        true,
      ],
      ['string tracing settings', { tracing: { enabled: 'yes' } }, false],
      [
        'string tracing settings in a recursive override',
        { tracing: { strategies: { fixture: { enabled: 'yes' } } } },
        false,
      ],
      [
        'invalid constraints in a recursive override',
        { tracing: { strategies: { fixture: { maxDepth: 0 } } } },
        false,
      ],
    ] as const)('agrees on %s', (name, redteam, expected) => {
      const config = {
        ...baseConfig,
        redteam:
          name === 'defaulted nested lists may be omitted'
            ? redteam
            : { plugins: [], strategies: [], ...redteam },
      };

      expect(UnifiedConfigSchema.safeParse(config).success).toBe(expected);
      expect(validate(config), ajv.errorsText()).toBe(expected);
    });

    it.each([
      ['defaulted top-level tracing settings', { tracing: { otlp: { http: {} } } }],
      ['scalar environment inputs before normalization', { env: { CUSTOM_RETRIES: 2 } }],
      ['nullable extensions before normalization', { extensions: null }],
    ] as const)('accepts %s in both validators', (_name, partialConfig) => {
      const config = { ...baseConfig, ...partialConfig };

      expect(UnifiedConfigSchema.safeParse(config).success).toBe(true);
      expectAccepted(config);
    });
  });

  describe('runtime field contract for incomplete drafts', () => {
    it('allows missing top-level evaluation inputs while preserving nested field validation', () => {
      const draft = { description: 'Unfinished evaluation' };
      expect(UnifiedConfigDraftSchema.safeParse(draft).success).toBe(true);
      expect(UnifiedConfigDraftSchema.safeParse({}).success).toBe(true);
      expect(UnifiedConfigSchema.safeParse(draft).success).toBe(false);
      expect(UnifiedConfigDraftSchema.safeParse({ tracing: { otlp: { http: {} } } }).success).toBe(
        true,
      );

      const invalid = UnifiedConfigDraftSchema.safeParse({ tracing: { enabled: 'yes' } });
      expect(invalid.success).toBe(false);
      if (!invalid.success) {
        expect(invalid.error.issues[0].path).toEqual(['tracing', 'enabled']);
      }
    });

    it('rejects basePath only in web drafts while retaining it in the file and runtime contracts', () => {
      const config = { prompts: ['hello'], providers: ['echo'], basePath: '/work/config' };
      expect(UnifiedConfigSchema.safeParse(config).success).toBe(true);
      expectAccepted(config);

      const webDraft = UnifiedConfigDraftSchema.safeParse(config);
      expect(webDraft.success).toBe(false);
      if (!webDraft.success) {
        expect(webDraft.error.issues).toEqual([
          expect.objectContaining({ path: ['basePath'], message: expect.stringContaining('CLI') }),
        ]);
      }
    });

    it('resolves either provider alias for evaluation and rejects conflicting inputs', () => {
      const providers = ['first', 'second'];
      for (const selection of [{ providers }, { targets: providers }]) {
        expect(UnifiedConfigDraftSchema.parse(selection)).toEqual(selection);
        const config = UnifiedConfigSchema.parse({ prompts: ['hello'], ...selection });
        expect(config.providers).toEqual(providers);
        expect(config.targets).toBeUndefined();
      }
      expect(() => UnifiedConfigSchema.parse({ ...baseConfig, targets: providers })).toThrow(
        "Exactly one of 'targets' or 'providers' must be provided, but not both",
      );
      const invalid = UnifiedConfigDraftSchema.safeParse({
        providers: ['echo'],
        targets: ['echo'],
      });
      expect(invalid.success).toBe(false);
      if (!invalid.success) {
        expect(invalid.error.issues).toEqual([
          expect.objectContaining({
            path: ['providers'],
            message: expect.stringContaining('both'),
          }),
        ]);
      }
    });

    it('normalizes targets for consumers without mutating the authored draft or adding defaults', () => {
      const draft = {
        description: 'Authoring draft',
        targets: ['echo'],
        customEditorSetting: { retained: true },
      };
      const normalized = normalizeConfigDraft(draft);

      expect(normalized).toEqual({
        description: 'Authoring draft',
        providers: ['echo'],
        customEditorSetting: { retained: true },
      });
      expect(draft).toHaveProperty('targets', ['echo']);
      expect(draft).not.toHaveProperty('providers');

      const canonical = { providers: ['echo'] };
      expect(normalizeConfigDraft(canonical)).toBe(canonical);
      const partial = { description: 'No provider yet' };
      expect(normalizeConfigDraft(partial)).toBe(partial);
    });
  });

  describe('transforms in configuration files', () => {
    it('accepts transform expressions in provider, test and assertion options', () => {
      const transform = 'output.trim()';
      expectAccepted({
        ...baseConfig,
        redteam: { provider: { id: 'echo', transform } },
        tests: [
          {
            options: { transform, transformVars: 'vars', postprocess: 'output' },
            assert: [
              { type: 'equals', value: 'hello', transform, contextTransform: 'output.context' },
            ],
          },
        ],
      });
    });

    it.each(['transform', 'transformVars', 'postprocess'])(
      'rejects an object for test option %s',
      (key) => {
        expect(validate({ ...baseConfig, tests: [{ options: { [key]: {} } }] })).toBe(false);
      },
    );

    it.each(['transform', 'contextTransform'])('rejects an object for assertion %s', (key) => {
      const assert = [{ type: 'equals', value: 'hello', [key]: {} }];
      expect(validate({ ...baseConfig, tests: [{ assert }] })).toBe(false);
    });

    it('rejects an object for a redteam provider transform', () => {
      // callApi makes the second provider schema eligible during file validation.
      const provider = { id: 'echo', callApi: 'custom', transform: {} };
      expect(validate({ ...baseConfig, redteam: { provider } })).toBe(false);
    });
  });

  describe('per-test repeat schema', () => {
    it('accepts positive integers and rejects invalid repeat counts', () => {
      const config = {
        prompts: ['hello'],
        providers: ['echo'],
        tests: [{ options: { repeat: 3 } }],
      };

      expect(validate(config)).toBe(true);

      for (const repeat of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        config.tests[0].options.repeat = repeat;
        expect(validate(config), `repeat ${repeat} should be invalid`).toBe(false);
      }
    });
  });
});
