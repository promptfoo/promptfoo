const { createLoggerModule } = await vi.hoisted(async () => import('../../factories/logger'));

import * as fs from 'fs';
import * as path from 'path';

import * as nunjucks from 'nunjucks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatMessage } from '../../factories/literalFixtures';

const createTextParts = (
  text: string = 'Hello world!\n\n  This is indented text.\n\nAnd this has multiple\n\n\nEmpty lines.',
) => ({
  role: 'user',
  parts: [
    {
      text,
    },
  ],
});

const createFunctionCallOutput = () => ({
  name: 'testFunction',
  args: '{"param1": "test"}',
});

vi.mock('../../../src/logger', () => createLoggerModule());

import logger from '../../../src/logger';
import { GOOGLE_MODELS, getVertexModelDefaultRegion } from '../../../src/providers/google/shared';
import {
  calculateGoogleCost,
  calculateGoogleCostFromUsage,
  clearCachedAuth,
  collectGroundingMetadata,
  collectThoughtSignatures,
  formatCandidateContents,
  geminiFormatAndSystemInstructions,
  getGoogleApiBaseUrl,
  getGoogleResponseServiceTier,
  loadFile,
  loadGoogleTools,
  maybeCoerceToGeminiFormat,
  mergeGoogleCompletionOptions,
  mergeGoogleRequestTools,
  mergeParts,
  normalizeGoogleServiceTier,
  normalizeSafetySettings,
  normalizeTools,
  parseConfigResponseSchema,
  parseConfigSystemInstruction,
  parseStringObject,
  removeDeprecatedGeminiGenerationParams,
  removeGoogleFunctionDeclarations,
  resolveGoogleConfigFileReference,
  resolveGoogleToolConfig,
  resolveProjectId,
  sanitizeSchemaForGemini,
  stripExecutableToolFileReferences,
  validateFunctionCall,
} from '../../../src/providers/google/util';
import { setLoadedFileMimeTypes } from '../../../src/util/file';

import type { Schema, Tool } from '../../../src/providers/google/types';

const { createEmptyGlobFactory } = await vi.hoisted(() => import('../../factories/moduleMocks'));
const { readFileSync: readFixture } = await vi.importActual<typeof import('node:fs')>('node:fs');

// Create a comprehensive mock for Google Auth Library
// This prevents the real library from reading ~/.config/gcloud/ or environment
const googleAuthMock = vi.hoisted(() => {
  const mockAuthInstance = {
    getClient: vi.fn().mockResolvedValue({ name: 'mockClient' }),
    fromJSON: vi.fn().mockImplementation((credentials: any) => {
      return Promise.resolve({ name: 'mockCredentialClient', credentials });
    }),
    getProjectId: vi.fn().mockResolvedValue('google-auth-project'),
  };

  return {
    GoogleAuth: vi.fn().mockImplementation(function (this: any) {
      // Return the mock instance
      Object.assign(this, mockAuthInstance);
      return this;
    }),
    mockAuthInstance, // Export for test access
  };
});

function resetGoogleAuthMock() {
  const { GoogleAuth, mockAuthInstance } = googleAuthMock;

  mockAuthInstance.getClient.mockReset();
  mockAuthInstance.fromJSON.mockReset();
  mockAuthInstance.getProjectId.mockReset();
  GoogleAuth.mockReset();

  mockAuthInstance.getClient.mockResolvedValue({ name: 'mockClient' });
  mockAuthInstance.fromJSON.mockImplementation((credentials: any) => {
    return Promise.resolve({ name: 'mockCredentialClient', credentials });
  });
  mockAuthInstance.getProjectId.mockResolvedValue('google-auth-project');
  GoogleAuth.mockImplementation(function (this: any) {
    Object.assign(this, mockAuthInstance);
    return this;
  });
}

// Mock both the module and dynamic imports
vi.mock('google-auth-library', () => googleAuthMock);

vi.mock('glob/raw', createEmptyGlobFactory());

vi.mock('fs', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    existsSync: vi.fn().mockImplementation(function (path) {
      // Block gcloud config directory access
      if (
        typeof path === 'string' &&
        (path.includes('.config/gcloud') || path.includes('gcloud/configurations'))
      ) {
        return false;
      }
      if (path === 'file://system_instruction.json') {
        return true;
      }
      return false;
    }),

    readFileSync: vi.fn().mockImplementation(function (path) {
      // Block gcloud config file reads
      if (
        typeof path === 'string' &&
        (path.includes('.config/gcloud') || path.includes('gcloud/configurations'))
      ) {
        throw new Error('ENOENT: no such file or directory');
      }
      if (path === 'file://system_instruction.json') {
        return 'system instruction';
      }
      throw new Error(`Mock file not found: ${path}`);
    }),

    writeFileSync: vi.fn(),
    statSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

describe('util', () => {
  it.each([
    'gemini-4-argon',
    'gemini-4-argon-cyber-permissive',
    'gemini-4-hydrogen',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
  ])('uses the global Vertex endpoint by default for %s', (modelId) => {
    expect(getVertexModelDefaultRegion(modelId)).toBe('global');
  });

  it.each(['llama-4-scout-17b-16e-instruct-maas', 'llama-4-maverick-17b-128e-instruct-maas'])(
    'uses the us-east5 Vertex endpoint by default for %s',
    (modelId) => {
      expect(getVertexModelDefaultRegion(modelId)).toBe('us-east5');
    },
  );

  beforeEach(() => {
    vi.clearAllMocks();
    resetGoogleAuthMock();
  });

  describe('parseStringObject', () => {
    it('should parse string input to object', () => {
      const input = '{"key": "value"}';
      expect(parseStringObject(input)).toEqual({ key: 'value' });
    });

    it('should return object input as-is', () => {
      const input = { key: 'value' };
      expect(parseStringObject(input)).toBe(input);
    });

    it('should return undefined as-is', () => {
      expect(parseStringObject(undefined)).toBeUndefined();
    });
  });

  describe('Google service tiers', () => {
    it.each([
      ['standard', 'standard'],
      ['priority', 'priority'],
      ['flex', 'flex'],
      ['SERVICE_TIER_STANDARD', 'standard'],
      ['SERVICE_TIER_PRIORITY', 'priority'],
      ['SERVICE_TIER_FLEX', 'flex'],
    ])('normalizes %s without manufacturing a wire enum', (tier, expected) => {
      expect(normalizeGoogleServiceTier(tier)).toBe(expected);
    });

    it('preserves an unknown tier input', () => {
      expect(normalizeGoogleServiceTier('custom')).toBe('custom');
    });

    it('prefers the actual tier reported in response headers', () => {
      expect(
        getGoogleResponseServiceTier(
          { 'X-Gemini-Service-Tier': 'standard' },
          { serviceTier: 'SERVICE_TIER_PRIORITY' },
        ),
      ).toBe('standard');
    });

    it('falls back to the actual tier reported in usage metadata', () => {
      expect(getGoogleResponseServiceTier(undefined, { service_tier: 'SERVICE_TIER_FLEX' })).toBe(
        'flex',
      );
    });
  });

  describe('Vertex tier protocol regression', () => {
    it.each([
      ['ON_DEMAND_PRIORITY', 'priority'],
      ['ON_DEMAND_FLEX', 'flex'],
      ['ON_DEMAND', 'standard'],
      ['TRAFFIC_TYPE_UNSPECIFIED', undefined],
      ['PROVISIONED_THROUGHPUT', undefined],
      ['FUTURE_TRAFFIC_CLASS', undefined],
      [undefined, undefined],
    ])('recognizes only documented on-demand traffic %s', (trafficType, expected) => {
      expect(getGoogleResponseServiceTier(undefined, { trafficType }, true)).toBe(expected);
    });

    it('keeps explicit response headers ahead of traffic and legacy metadata', () => {
      expect(
        getGoogleResponseServiceTier(
          new Headers({ 'X-Gemini-Service-Tier': 'standard' }),
          { trafficType: 'ON_DEMAND_FLEX', serviceTier: 'priority' },
          true,
        ),
      ).toBe('standard');
    });

    it('uses traffic before legacy aliases while leaving native parsing unchanged', () => {
      const usage = { trafficType: 'ON_DEMAND_FLEX', serviceTier: 'priority' };
      expect(getGoogleResponseServiceTier(undefined, usage, true)).toBe('flex');
      expect(getGoogleResponseServiceTier(undefined, usage)).toBe('priority');
      expect(getGoogleResponseServiceTier(undefined, { service_tier: 'priority' }, true)).toBe(
        'priority',
      );
    });

    it.each(['TRAFFIC_TYPE_UNSPECIFIED', 'PROVISIONED_THROUGHPUT', 'FUTURE_TRAFFIC_CLASS'])(
      'does not reinterpret explicit %s as a legacy PayGo tier',
      (trafficType) => {
        expect(
          getGoogleResponseServiceTier(
            undefined,
            { trafficType, serviceTier: 'priority', service_tier: 'flex' },
            true,
          ),
        ).toBeUndefined();
      },
    );

    it.each([
      ['ON_DEMAND_PRIORITY', 0.00099],
      ['ON_DEMAND_FLEX', 0.000275],
      ['ON_DEMAND', 0.00055],
      ['PROVISIONED_THROUGHPUT', 0.00099],
      ['FUTURE_TRAFFIC_CLASS', 0.00099],
      [undefined, 0.00099],
    ] as const)(
      'prices recognized %s before falling back to the requested-tier estimate',
      (trafficType, expected) => {
        expect(
          calculateGoogleCostFromUsage(
            'gemini-3.5-flash-lite',
            { region: 'global', service_tier: 'priority' },
            1_000,
            100,
            true,
            { trafficType },
          ),
        ).toBeCloseTo(expected, 12);
      },
    );

    it('preserves zero and partial directional overrides after an actual downgrade', () => {
      const usage = { trafficType: 'ON_DEMAND', cachedContentTokenCount: 100 };
      expect(
        calculateGoogleCostFromUsage(
          'gemini-3.5-flash-lite',
          { region: 'global', service_tier: 'priority', cost: 0 },
          1_000,
          100,
          true,
          usage,
        ),
      ).toBe(0);
      expect(
        calculateGoogleCostFromUsage(
          'gemini-3.5-flash-lite',
          { region: 'global', service_tier: 'priority', inputCost: 0 },
          1_000,
          100,
          true,
          usage,
        ),
      ).toBeCloseTo(0.00025, 12);
    });

    it('keeps directional and modality rates absolute with actual Flex traffic', () => {
      expect(
        calculateGoogleCostFromUsage(
          'gemini-3.6-flash',
          {
            region: 'global',
            service_tier: 'priority',
            inputCost: 0.02,
            outputCost: 0.03,
            audioInputCost: 0.04,
            audioOutputCost: 0.05,
            imageInputCost: 0.06,
            videoOutputCost: 0.07,
          },
          300,
          300,
          true,
          {
            trafficType: 'ON_DEMAND_FLEX',
            promptTokensDetails: [
              { modality: 'AUDIO', tokenCount: 100 },
              { modality: 'IMAGE', tokenCount: 100 },
            ],
            candidatesTokensDetails: [
              { modality: 'AUDIO', tokenCount: 100 },
              { modality: 'VIDEO', tokenCount: 100 },
            ],
            cachedContentTokenCount: 150,
            cacheTokensDetails: [
              { modality: 'AUDIO', tokenCount: 50 },
              { modality: 'IMAGE', tokenCount: 50 },
            ],
          },
        ),
      ).toBeCloseTo(27, 10);
    });
  });

  describe('mergeGoogleRequestTools', () => {
    it('omits tools when no configured or passthrough tools exist', () => {
      expect(mergeGoogleRequestTools([], undefined)).toBeUndefined();
    });

    it('merges configured tools with a single passthrough tool', () => {
      expect(mergeGoogleRequestTools([{ googleSearch: {} }], { codeExecution: {} })).toEqual([
        { googleSearch: {} },
        { codeExecution: {} },
      ]);
    });

    it('preserves explicitly empty passthrough tools', () => {
      expect(mergeGoogleRequestTools([], [])).toEqual([]);
    });
  });

  describe('config file references', () => {
    it.each(['rules.txt', 'schema.json'])(
      'preserves absolute Windows %s file URLs when basePath is set',
      (fileName) => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

        try {
          expect(resolveGoogleConfigFileReference(`file:///C:/${fileName}`, 'D:\\project')).toBe(
            `file://C:/${fileName}`,
          );
        } finally {
          Object.defineProperty(process, 'platform', {
            value: originalPlatform,
            configurable: true,
          });
        }
      },
    );

    it('renders an absolute system instruction file path before basePath resolution', () => {
      const instructionPath = path.resolve('/absolute', 'system-instruction.txt');
      vi.mocked(fs.readFileSync).mockReturnValueOnce('Instruction from the rendered path.');

      const result = parseConfigSystemInstruction(
        'file://{{ instructionPath }}',
        { instructionPath },
        path.resolve('/provider', 'base'),
      );

      expect(fs.readFileSync).toHaveBeenCalledWith(instructionPath, 'utf8');
      expect(result).toEqual({ parts: [{ text: 'Instruction from the rendered path.' }] });
    });
  });

  describe('config template rendering', () => {
    const vars = { label: '{{name}}' };
    const expectedSchema = { type: 'string', enum: ['{{name}}'] };

    it.each([
      { source: 'object', schema: { type: 'string', enum: ['{{label}}'] } },
      { source: 'JSON', schema: '{"type":"string","enum":["{{label}}"]}' },
    ])('renders inline $source response schema variables once', ({ schema }) => {
      expect(parseConfigResponseSchema(schema, vars)).toEqual(expectedSchema);
    });

    it('does not render template syntax introduced by a whole inline JSON variable', () => {
      expect(
        parseConfigResponseSchema('{{schema}}', {
          schema: JSON.stringify(expectedSchema),
          name: 'must stay literal',
        }),
      ).toEqual(expectedSchema);
    });

    it.each([
      { extension: 'json', contents: '{"type":"string","enum":["{{label}}"]}' },
      { extension: 'yaml', contents: 'type: string\nenum:\n  - "{{label}}"' },
      { extension: 'txt', contents: '{"type":"string","enum":["{{label}}"]}' },
    ])(
      'renders external $extension schema contents after resolving the path',
      ({ extension, contents }) => {
        const basePath = path.resolve('/provider', 'base');
        const schemaFile = `schema.${extension}`;
        vi.mocked(fs.readFileSync).mockReturnValueOnce(contents);

        expect(
          parseConfigResponseSchema('file://{{schemaFile}}', { ...vars, schemaFile }, basePath),
        ).toEqual(expectedSchema);
        expect(fs.readFileSync).toHaveBeenCalledWith(path.join(basePath, schemaFile), 'utf8');
      },
    );

    it('loads a response schema when the complete file reference comes from a variable', () => {
      const schemaPath = `file://${path.resolve('/provider', 'schema.json')}`;
      vi.mocked(fs.readFileSync).mockReturnValueOnce('{"type":"string","enum":["{{label}}"]}');

      expect(parseConfigResponseSchema('{{schemaPath}}', { ...vars, schemaPath })).toEqual(
        expectedSchema,
      );
    });

    it('renders inline system instruction substitutions once', () => {
      expect(
        parseConfigSystemInstruction('Keep {{label}}.', {
          label: '{{name}}',
          name: '{{token}}',
          token: 'end',
        }),
      ).toEqual({ parts: [{ text: 'Keep {{name}}.' }] });
    });

    it.each(
      ['inline', 'Content', 'text file', 'JSON file'].flatMap((source) =>
        [
          '{{name}}',
          '{{ env.QA_SYSTEM_TEMPLATE_CANARY }}',
          '{% if true %}CONTROL_FLOW{% endif %}',
          '{{ range.constructor("return 6 * 7")() }}',
          '{{ unfinished',
        ].map((value) => ({ source, value })),
      ),
    )('keeps runtime $value literal in a trusted $source instruction', ({ source, value }) => {
      const template = 'Trusted {{ 6 * 7 }}: {{value}}';
      const content = { parts: [{ text: template }] };
      const instruction =
        source === 'inline'
          ? template
          : source === 'Content'
            ? content
            : `file://instruction.${source === 'JSON file' ? 'json' : 'txt'}`;
      if (source.endsWith('file')) {
        vi.mocked(fs.readFileSync).mockReturnValueOnce(
          source === 'JSON file' ? JSON.stringify(content) : template,
        );
      }
      const original = structuredClone(instruction);
      expect(
        parseConfigSystemInstruction(instruction, {
          value,
          name: 'must stay literal',
          env: { QA_SYSTEM_TEMPLATE_CANARY: 'SYNTHETIC_CANARY' },
        }),
      ).toEqual({ parts: [{ text: `Trusted 42: ${value}` }] });
      expect(instruction).toEqual(original);
    });

    it('keeps text from a whole inline JSON instruction variable literal', () => {
      const instruction = { parts: [{ text: '{{name}}' }] };
      expect(
        parseConfigSystemInstruction('{{instruction}}', {
          instruction: JSON.stringify(instruction),
          name: 'must stay literal',
        }),
      ).toEqual(instruction);
    });

    it('renders file contents after resolving a whole instruction reference variable', () => {
      const instructionFile = `file://${path.resolve('/provider', 'instruction.txt')}`;
      vi.mocked(fs.readFileSync).mockReturnValueOnce('Trusted {{ 6 * 7 }}: {{value}}');
      expect(
        parseConfigSystemInstruction('{{instructionFile}}', {
          instructionFile,
          value: '{{name}}',
          name: 'must stay literal',
        }),
      ).toEqual({ parts: [{ text: 'Trusted 42: {{name}}' }] });
    });

    it('rejects invalid inline response schema JSON', () => {
      expect(() => parseConfigResponseSchema('{invalid}', vars)).toThrow(
        'Invalid JSON in responseSchema',
      );
    });
  });

  describe('validateFunctionCall', () => {
    const mockFunctions: Tool[] = [
      {
        functionDeclarations: [
          {
            name: 'testFunction',
            parameters: {
              type: 'OBJECT',
              properties: {
                param1: { type: 'STRING' },
              },
              required: ['param1'],
            },
          },
          {
            name: 'emptyFunction',
          },
          {
            name: 'invalidSchemaFunction',
            parameters: {
              type: 'OBJECT',
              properties: {
                param1: { type: 'STRING' },
                param2: { type: 'STRING', enum: ['test'] },
              },
            },
          },
          {
            name: 'propertyOrderingFunction',
            parameters: {
              type: 'OBJECT',
              properties: {
                param1: { type: 'STRING' },
              },
              propertyOrdering: ['param1'],
            },
          },
          {
            name: 'uncompilableFunction',
            parameters: {
              type: 'OBJECT',
              properties: {
                param1: { type: 'TYPE_UNSPECIFIED' },
              },
            },
          },
        ],
      },
    ];

    it('validates inserted schemas without reinterpreting their literal values', () => {
      const schema = {
        type: 'object',
        properties: { value: { type: 'string', enum: ['{{literal}}'] } },
        required: ['value'],
      };
      const tools: Tool[] = [
        {
          functionDeclarations: [
            { name: 'example', parameters: '{{ schema }}' as unknown as Schema },
          ],
        },
      ];
      const vars = { schema, literal: 'replacement' };
      expect(() =>
        validateFunctionCall(
          [{ functionCall: { name: 'example', args: { value: '{{literal}}' } } }],
          tools,
          vars,
        ),
      ).not.toThrow();
      expect(() =>
        validateFunctionCall(
          [{ functionCall: { name: 'example', args: { value: 'replacement' } } }],
          tools,
          vars,
        ),
      ).toThrow('does not match schema');
    });

    it('validates shared tool lists alongside inline declarations', () => {
      const sharedTools = [
        {
          functionDeclarations: [
            {
              name: 'shared',
              parameters: { type: 'object', properties: { value: { type: 'string' } } },
            },
          ],
        },
      ];
      const tools = [
        '{{ sharedTools }}',
        { functionDeclarations: [{ name: 'inline' }] },
      ] as unknown as Tool[];
      expect(() =>
        validateFunctionCall(
          [
            { functionCall: { name: 'shared', args: { value: 'fixture' } } },
            { functionCall: { name: 'inline', args: {} } },
          ],
          tools,
          { sharedTools },
        ),
      ).not.toThrow();
    });

    it.each(['file://literal.json', '{{ literal }}', null, false])(
      'rejects non-object substituted tools without loading them: %s',
      (entry) => {
        expect(() =>
          validateFunctionCall([{ functionCall: { name: 'example', args: {} } }], '{{ tools }}', {
            tools: [entry],
          } as Record<string, any>),
        ).toThrow('Google tools must be an array of tool objects');
        expect(fs.readFileSync).not.toHaveBeenCalled();
      },
    );

    it('validates JSON tool text without a second rendering pass', () => {
      const tools = [{ functionDeclarations: [{ name: '{{ literal }}' }] }];
      expect(() =>
        validateFunctionCall(
          [{ functionCall: { name: '{{ literal }}', args: {} } }],
          '{{ tools }}',
          { tools: JSON.stringify(tools), literal: 'replacement' },
        ),
      ).not.toThrow();
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });

    it('should validate Vertex/AIS format function call', () => {
      const output = [
        {
          functionCall: createFunctionCallOutput(),
        },
      ];
      expect(() => validateFunctionCall(output, mockFunctions)).not.toThrow();
    });

    it('should validate Live format function call', () => {
      const output = {
        toolCall: {
          functionCalls: [createFunctionCallOutput()],
        },
      };
      expect(() => validateFunctionCall(output, mockFunctions)).not.toThrow();
    });

    it.each([true, false])(
      'validates against the canonical schema across tool entries (canonical first: %s)',
      (canonicalFirst) => {
        const camelTool: Tool = {
          functionDeclarations: [
            {
              name: 'lookup',
              parameters: {
                type: 'OBJECT',
                properties: { code: { type: 'STRING' } },
                required: ['code'],
              },
            },
          ],
        };
        const snakeTool: Tool = {
          function_declarations: [
            { name: 'otherFunction' },
            {
              name: 'lookup',
              parameters: {
                type: 'OBJECT',
                properties: { id: { type: 'NUMBER' } },
                required: ['id'],
              },
            },
          ],
        };
        const tools = canonicalFirst ? [camelTool, snakeTool] : [snakeTool, camelTool];

        expect(() =>
          validateFunctionCall([{ functionCall: { name: 'lookup', args: { code: 'A' } } }], tools),
        ).not.toThrow();
        expect(() =>
          validateFunctionCall([{ functionCall: { name: 'lookup', args: { id: 1 } } }], tools),
        ).toThrow(/does not match schema/);
        expect(() =>
          validateFunctionCall([{ functionCall: { name: 'otherFunction', args: {} } }], tools),
        ).not.toThrow();
      },
    );

    it.each(['should validate empty function args', 'should validate function with no parameters'])(
      '%s',
      () => {
        const output = [
          {
            functionCall: {
              name: 'emptyFunction',
              args: '{}',
            },
          },
        ];
        expect(() => validateFunctionCall(output, mockFunctions)).not.toThrow();
      },
    );

    it('should throw error for invalid function call format', () => {
      const output = {
        invalidFormat: true,
      };
      expect(() => validateFunctionCall(output, mockFunctions)).toThrow(
        'Google did not return a valid-looking function call',
      );
    });

    it('should throw error for non-existent function', () => {
      const output = [
        {
          functionCall: {
            name: 'nonExistentFunction',
            args: '{}',
          },
        },
      ];
      expect(() => validateFunctionCall(output, mockFunctions)).toThrow(
        'Called "nonExistentFunction", but there is no function with that name',
      );
    });

    it('should throw error for invalid args', () => {
      const output = [
        {
          functionCall: {
            name: 'testFunction',
            args: '{}',
          },
        },
      ];
      expect(() => validateFunctionCall(output, mockFunctions)).toThrow(/does not match schema/);
    });

    it('should throw error when schema compilation fails', () => {
      const output = [
        {
          functionCall: {
            name: 'uncompilableFunction',
            args: '{"param1": "test"}',
          },
        },
      ];
      expect(() => validateFunctionCall(output, mockFunctions)).toThrow(
        /Tool schema doesn't compile with ajv:.*If this is a valid tool schema you may need to reformulate your assertion without is-valid-function-call/,
      );
    });

    it('accepts propertyOrdering as an annotation while validating argument types', () => {
      const output = [
        {
          functionCall: {
            name: 'propertyOrderingFunction',
            args: '{"param1": "test"}',
          },
        },
      ];
      expect(() => validateFunctionCall(output, mockFunctions)).not.toThrow();
      output[0].functionCall.args = '{"param1": 123}';
      expect(() => validateFunctionCall(output, mockFunctions)).toThrow(/does not match schema/);
    });
  });

  describe('maybeCoerceToGeminiFormat', () => {
    it('should handle string input', () => {
      const input = 'test message';
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [{ parts: [{ text: 'test message' }] }],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should handle OpenAI chat format', () => {
      const input = [
        { role: 'user', content: 'Hello' },
        { role: 'model', content: 'Hi there' },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          { role: 'user', parts: [{ text: 'Hello' }] },
          { role: 'model', parts: [{ text: 'Hi there' }] },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should map assistant role to model role by default', () => {
      const input = [
        { role: 'user', content: 'What is the capital of France?' },
        { role: 'assistant', content: 'The capital of France is Paris.' },
        { role: 'user', content: 'What is its population?' },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          { role: 'user', parts: [{ text: 'What is the capital of France?' }] },
          { role: 'model', parts: [{ text: 'The capital of France is Paris.' }] }, // assistant mapped to model
          { role: 'user', parts: [{ text: 'What is its population?' }] },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should preserve assistant role when useAssistantRole is true', () => {
      const input = [
        { role: 'user', content: 'What is the capital of France?' },
        { role: 'assistant', content: 'The capital of France is Paris.' },
        { role: 'user', content: 'What is its population?' },
      ];
      const result = maybeCoerceToGeminiFormat(input, { useAssistantRole: true });
      expect(result).toEqual({
        contents: [
          { role: 'user', parts: [{ text: 'What is the capital of France?' }] },
          { role: 'assistant', parts: [{ text: 'The capital of France is Paris.' }] }, // assistant preserved
          { role: 'user', parts: [{ text: 'What is its population?' }] },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should map assistant to model when useAssistantRole is false', () => {
      const input = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
      ];
      const result = maybeCoerceToGeminiFormat(input, { useAssistantRole: false });
      expect(result).toEqual({
        contents: [
          { role: 'user', parts: [{ text: 'Hello' }] },
          { role: 'model', parts: [{ text: 'Hi there' }] },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should handle OpenAI chat format with array content', () => {
      const input = [
        {
          role: 'user',
          content: ['Hello', { type: 'text', text: 'World' }],
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Hello' }, { text: 'World' }],
          },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should respect useAssistantRole flag with array content', () => {
      const input = [
        { role: 'user', content: [{ type: 'text', text: 'Question' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
      ];

      // Test with useAssistantRole: true
      const resultWithAssistant = maybeCoerceToGeminiFormat(input, { useAssistantRole: true });
      expect(resultWithAssistant.contents[1].role).toBe('assistant');

      // Test with useAssistantRole: false (default)
      const resultWithModel = maybeCoerceToGeminiFormat(input, { useAssistantRole: false });
      expect(resultWithModel.contents[1].role).toBe('model');
    });

    it('should handle OpenAI chat format with object content', () => {
      const input = [
        {
          role: 'user',
          content: { text: 'Hello' },
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Hello' }],
          },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should handle single content object', () => {
      const input = {
        parts: [{ text: 'test' }],
      };
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [{ parts: [{ text: 'test' }] }],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should extract system instructions', () => {
      const input = [
        { role: 'system', content: 'System instruction' },
        { role: 'user', content: 'User message' },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'User message' }] }],
        coerced: true,
        systemInstruction: {
          parts: [{ text: 'System instruction' }],
        },
      });
    });

    it('should handle unknown format and return empty array for non-array input', () => {
      const input = { unknown: 'format' };
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        `Unknown format for Gemini: ${JSON.stringify(input)}`,
      );
    });

    it('should handle null input and return empty array', () => {
      const input = null;
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(logger.warn).toHaveBeenCalledWith(`Unknown format for Gemini: null`);
    });

    it('should handle undefined input and return empty array', () => {
      const input = undefined;
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(logger.warn).toHaveBeenCalledWith(`Unknown format for Gemini: undefined`);
    });

    it('should handle number input and return empty array', () => {
      const input = 42;
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(logger.warn).toHaveBeenCalledWith(`Unknown format for Gemini: 42`);
    });

    it('should handle boolean input and return empty array', () => {
      const input = true;
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(logger.warn).toHaveBeenCalledWith(`Unknown format for Gemini: true`);
    });

    it('should handle array input in unknown format path and return array as-is', () => {
      // Arrays that don't match known formats are still arrays, so they're returned as-is
      // This is safe because arrays won't cause .map() errors downstream
      const input = [1, 2, 3];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [1, 2, 3],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(logger.warn).toHaveBeenCalledWith(`Unknown format for Gemini: [1,2,3]`);
    });

    it('should handle OpenAI chat format with mixed content types', () => {
      const input = [
        {
          role: 'user',
          content: [
            'Text message',
            { type: 'text', text: 'Formatted text' },
            { type: 'image', url: 'http://example.com/image.jpg' },
          ],
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Text message' },
              { text: 'Formatted text' },
              { type: 'image', url: 'http://example.com/image.jpg' },
            ],
          },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should handle content with MAX_TOKENS finish reason', () => {
      const input = [
        {
          role: 'model',
          content: { text: 'Truncated response' },
          finishReason: 'MAX_TOKENS',
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result.contents[0]).toEqual({
        role: 'model',
        parts: [{ text: 'Truncated response' }],
      });
    });

    it('should handle content with RECITATION finish reason', () => {
      const input = [
        {
          role: 'model',
          content: { text: 'Recited content' },
          finishReason: 'RECITATION',
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result.contents[0]).toEqual({
        role: 'model',
        parts: [{ text: 'Recited content' }],
      });
    });

    it('should handle content with BLOCKLIST finish reason', () => {
      const input = [
        {
          role: 'model',
          content: { text: 'Blocked content' },
          finishReason: 'BLOCKLIST',
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result.contents[0]).toEqual({
        role: 'model',
        parts: [{ text: 'Blocked content' }],
      });
    });

    it('should handle content with PROHIBITED_CONTENT finish reason', () => {
      const input = [
        {
          role: 'model',
          content: { text: 'Prohibited content' },
          finishReason: 'PROHIBITED_CONTENT',
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result.contents[0]).toEqual({
        role: 'model',
        parts: [{ text: 'Prohibited content' }],
      });
    });

    it('should handle content with SPII finish reason', () => {
      const input = [
        {
          role: 'model',
          content: { text: 'Sensitive information' },
          finishReason: 'SPII',
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result.contents[0]).toEqual({
        role: 'model',
        parts: [{ text: 'Sensitive information' }],
      });
    });

    it('should return unmodified content if it matches GeminiFormat', () => {
      const input = [createTextParts('Hello, Gemini!')];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: input,
        coerced: false,
        systemInstruction: undefined,
      });
    });

    it('should preserve native Gemini tool history and thought signatures', () => {
      const input = [
        { role: 'user', parts: [{ text: 'What is the weather in Boston?' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'get_weather',
                args: { location: 'Boston' },
              },
              thoughtSignature: 'signed-thought',
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'get_weather',
                response: { result: 'Sunny' },
                parts: [
                  {
                    fileData: {
                      mimeType: 'image/jpeg',
                      fileUri: 'gs://test-bucket/weather.jpg',
                      displayName: 'weather.jpg',
                    },
                  },
                ],
              },
            },
          ],
        },
      ];

      expect(maybeCoerceToGeminiFormat(input)).toEqual({
        contents: input,
        coerced: false,
        systemInstruction: undefined,
      });
    });

    it('should coerce OpenAI chat format to GeminiFormat', () => {
      const input = [
        { role: 'user', content: 'Hello' },
        { role: 'user', content: ', ' },
        { role: 'user', content: 'Gemini!' },
      ];
      const expected = [
        {
          role: 'user',
          parts: [{ text: 'Hello' }],
        },
        {
          role: 'user',
          parts: [{ text: ', ' }],
        },
        {
          role: 'user',
          parts: [{ text: 'Gemini!' }],
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: expected,
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should coerce string input to GeminiFormat', () => {
      const input = 'Hello, Gemini!';
      const expected = [
        {
          parts: [{ text: 'Hello, Gemini!' }],
        },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: expected,
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should handle system messages and create systemInstruction', () => {
      const input = [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello!' },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Hello!' }],
          },
        ],
        coerced: true,
        systemInstruction: {
          parts: [{ text: 'You are a helpful assistant.' }],
        },
      });
    });

    it('should convert system-only prompts to user messages', () => {
      const input = [{ role: 'system', content: 'You are a helpful assistant.' }];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'You are a helpful assistant.' }] }],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should convert multiple system-only messages to single user message', () => {
      const input = [
        { role: 'system', content: 'First instruction.' },
        { role: 'system', content: 'Second instruction.' },
      ];
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'First instruction.' }, { text: 'Second instruction.' }],
          },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should log a warning and return empty array for unknown non-array formats', () => {
      const loggerSpy = vi.spyOn(logger, 'warn');
      const input = { unknownFormat: 'test' };
      const result = maybeCoerceToGeminiFormat(input);
      expect(result).toEqual({
        contents: [],
        coerced: false,
        systemInstruction: undefined,
      });
      expect(loggerSpy).toHaveBeenCalledWith(`Unknown format for Gemini: ${JSON.stringify(input)}`);
    });

    it('should handle OpenAI chat format with content as an array of objects', () => {
      const input = [
        createChatMessage('system', 'You are a helpful AI assistant.'),
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'What is {{thing}}?',
            },
          ],
        },
      ];

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: 'What is {{thing}}?',
              },
            ],
          },
        ],
        coerced: true,
        systemInstruction: {
          parts: [{ text: 'You are a helpful AI assistant.' }],
        },
      });
    });

    it('should handle string content', () => {
      const input = [
        createChatMessage('system', 'You are a helpful AI assistant.'),
        {
          role: 'user',
          content: 'What is {{thing}}?',
        },
      ];

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'What is {{thing}}?' }],
          },
        ],
        coerced: true,
        systemInstruction: {
          parts: [{ text: 'You are a helpful AI assistant.' }],
        },
      });
    });

    it('should handle mixed content types', () => {
      const input = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'First part' },
            'Second part as string',
            { type: 'image', url: 'https://example.com/image.jpg' },
          ],
        },
      ];

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'First part' },
              { text: 'Second part as string' },
              { type: 'image', url: 'https://example.com/image.jpg' },
            ],
          },
        ],
        coerced: true,
        systemInstruction: undefined,
      });
    });

    it('should handle native Gemini format with system_instruction field', () => {
      const input = {
        system_instruction: { parts: [{ text: 'You are a helpful assistant' }] },
        contents: [
          {
            parts: [{ text: 'Hello' }],
          },
        ],
      };

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [
          {
            parts: [{ text: 'Hello' }],
          },
        ],
        coerced: true,
        systemInstruction: { parts: [{ text: 'You are a helpful assistant' }] },
      });
    });

    it('should handle native Gemini format with system_instruction but no contents field', () => {
      const input = {
        system_instruction: { parts: [{ text: 'You are a helpful assistant' }] },
      };

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [],
        coerced: true,
        systemInstruction: { parts: [{ text: 'You are a helpful assistant' }] },
      });
    });

    it('should handle native Gemini format with system_instruction and empty contents array', () => {
      const input = {
        system_instruction: { parts: [{ text: 'You are a helpful assistant' }] },
        contents: [],
      };

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [],
        coerced: true,
        systemInstruction: { parts: [{ text: 'You are a helpful assistant' }] },
      });
    });

    it('should handle valid GeminiFormat array with system_instruction field', () => {
      const input = {
        system_instruction: { parts: [{ text: 'You are a helpful assistant' }] },
        contents: [createTextParts('Hello, Gemini!')],
      };

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Hello, Gemini!' }],
          },
        ],
        coerced: true,
        systemInstruction: { parts: [{ text: 'You are a helpful assistant' }] },
      });
    });

    it('should handle system_instruction with different formats', () => {
      const input = {
        system_instruction: {
          parts: [{ text: 'You are a helpful assistant' }, { text: 'Be concise and accurate' }],
        },
        contents: [
          {
            parts: [{ text: 'Hello' }],
          },
        ],
      };

      const result = maybeCoerceToGeminiFormat(input);

      expect(result).toEqual({
        contents: [
          {
            parts: [{ text: 'Hello' }],
          },
        ],
        coerced: true,
        systemInstruction: {
          parts: [{ text: 'You are a helpful assistant' }, { text: 'Be concise and accurate' }],
        },
      });
    });
  });

  describe('getGoogleClient', () => {
    beforeEach(() => {
      // Just reset mock state, don't use vi.resetModules() as it breaks dynamic import mocks
      vi.clearAllMocks();

      // Reset mock to default state
      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getClient.mockClear();
      mockAuthInstance.getProjectId.mockClear();
      mockAuthInstance.getClient.mockResolvedValue({ name: 'mockClient' });
      mockAuthInstance.getProjectId.mockResolvedValue('test-project');
    });

    it('should create and return Google client', async () => {
      const mockClient = { name: 'mockClient' };
      const mockProjectId = 'test-project';

      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getClient.mockResolvedValue(mockClient);
      mockAuthInstance.getProjectId.mockResolvedValue(mockProjectId);

      const { getGoogleClient } = await import('../../../src/providers/google/util');

      const result = await getGoogleClient();
      expect(result).toEqual({
        client: mockClient,
        projectId: mockProjectId,
      });
    });

    it('should create new auth client per call (SDK aligned, no global cache)', async () => {
      const mockClient = { name: 'mockClient' };
      const mockProjectId = 'test-project';

      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getClient.mockResolvedValue(mockClient);
      mockAuthInstance.getProjectId.mockResolvedValue(mockProjectId);

      const { getGoogleClient } = await import('../../../src/providers/google/util');

      // Clear call count to start fresh
      googleAuthMock.GoogleAuth.mockClear();

      await getGoogleClient();
      const googleAuthCalls = googleAuthMock.GoogleAuth.mock.calls.length;

      await getGoogleClient();
      // Per SDK alignment, we no longer cache auth globally - each call creates new instance
      // This matches @google/genai SDK behavior where auth is per-instance, not global
      expect(googleAuthMock.GoogleAuth.mock.calls).toHaveLength(googleAuthCalls + 1);
    });
  });

  describe('hasGoogleDefaultCredentials', () => {
    beforeEach(() => {
      // Just reset mock state, don't use vi.resetModules() as it breaks dynamic import mocks
      vi.clearAllMocks();

      // Reset mock to default state
      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getClient.mockClear();
      mockAuthInstance.getProjectId.mockClear();
      mockAuthInstance.getClient.mockResolvedValue({});
      mockAuthInstance.getProjectId.mockResolvedValue('test-project');
    });

    it('should return true when credentials are available', async () => {
      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getClient.mockResolvedValue({});
      mockAuthInstance.getProjectId.mockResolvedValue('test-project');

      const { hasGoogleDefaultCredentials } = await import('../../../src/providers/google/util');

      const result = await hasGoogleDefaultCredentials();
      expect(result).toBe(true);
    });
  });

  describe('loadFile', () => {
    it('should load from variable', async () => {
      nunjucks.configure({ autoescape: false });

      const config_var = '{{tool_file}}';
      const context_vars = {
        tool_file:
          '[\n' +
          '  {\n' +
          '    "functionDeclarations": [\n' +
          '      {\n' +
          '        "name": "fakeTool",\n' +
          '        "description": "fake tool description"\n' +
          '      }\n' +
          '    ]\n' +
          '  }\n' +
          ']',
      };
      const result = loadFile(config_var, context_vars);
      expect(result).toEqual(JSON.parse(context_vars.tool_file));
    });

    it('should load directly from provider', async () => {
      const config_var = 'file://fp.json';
      const tools =
        '[\n' +
        '  {\n' +
        '    "functionDeclarations": [\n' +
        '      {\n' +
        '        "name": "fakeTool",\n' +
        '        "description": "fake tool description"\n' +
        '      }\n' +
        '    ]\n' +
        '  }\n' +
        ']';
      const context_vars = {};

      // existsSync no longer called due to TOCTOU fix
      vi.spyOn(fs, 'readFileSync').mockReturnValue(tools);
      const result = loadFile(config_var, context_vars);
      expect(result).toEqual(JSON.parse(tools));
      expect(fs.readFileSync).toHaveBeenCalledWith(expect.stringContaining('fp.json'), 'utf8');
    });
  });

  describe('geminiFormatSystemInstructions', () => {
    it('should handle system messages in prompt', async () => {
      const prompt = [
        { role: 'system', content: [{ text: 'system instruction' }] },
        { role: 'user', content: [{ text: 'user message' }] },
      ];

      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        undefined,
      );

      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({ parts: [{ text: 'system instruction' }] });
    });

    it('should handle system messages in config', async () => {
      const prompt = [{ role: 'user', parts: [{ text: 'user message' }] }];

      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        { parts: [{ text: 'system instruction' }] },
      );

      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({ parts: [{ text: 'system instruction' }] });
    });

    it('should handle system messages in variables', async () => {
      const prompt = [{ role: 'user', parts: [{ text: 'user message' }] }];

      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        { system_instruction: 'system instruction' },
        { parts: [{ text: '{{system_instruction}}' }] },
      );

      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({ parts: [{ text: 'system instruction' }] });
    });

    it('should handle string system messages in config', async () => {
      const prompt = [{ role: 'user', parts: [{ text: 'user message' }] }];

      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        'system instruction',
      );

      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({ parts: [{ text: 'system instruction' }] });
    });

    it('should handle filepath system messages in variables', async () => {
      const prompt = [{ role: 'user', parts: [{ text: 'user message' }] }];
      const system_instruction = JSON.stringify({ parts: [{ text: 'system instruction' }] });
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(system_instruction);

      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        { system_instruction: 'file://system_instruction.json' },
        '{{system_instruction}}',
      );

      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({ parts: [{ text: 'system instruction' }] });
    });

    it('should merge system messages from both prompt and config with string config', () => {
      const prompt = [
        { role: 'system', content: 'prompt system instruction' },
        { role: 'user', content: 'user message' },
      ];
      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        'config system instruction',
      );
      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({
        parts: [{ text: 'config system instruction' }, { text: 'prompt system instruction' }],
      });
    });

    it('should merge system messages from both prompt and config with object config', () => {
      const prompt = [
        { role: 'system', content: 'prompt system instruction' },
        { role: 'user', content: 'user message' },
      ];
      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        { parts: [{ text: 'config system instruction' }] },
      );
      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({
        parts: [{ text: 'config system instruction' }, { text: 'prompt system instruction' }],
      });
    });

    it('should merge multiple parts from config systemInstruction', () => {
      const prompt = [
        { role: 'system', content: 'prompt system instruction' },
        { role: 'user', content: 'user message' },
      ];
      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        {
          parts: [{ text: 'config system instruction 1' }, { text: 'config system instruction 2' }],
        },
      );
      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({
        parts: [
          { text: 'config system instruction 1' },
          { text: 'config system instruction 2' },
          { text: 'prompt system instruction' },
        ],
      });
    });

    it('should merge multiple system messages from prompt', () => {
      const prompt = [
        { role: 'system', content: 'prompt system instruction 1' },
        { role: 'system', content: 'prompt system instruction 2' },
        { role: 'user', content: 'user message' },
      ];
      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        'config system instruction',
      );
      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({
        parts: [
          { text: 'config system instruction' },
          { text: 'prompt system instruction 1' },
          { text: 'prompt system instruction 2' },
        ],
      });
    });

    it('should render Nunjucks templates in config systemInstruction', () => {
      const prompt = [{ role: 'user', content: 'user message' }];
      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        { role: 'a helpful assistant', language: 'Japanese' },
        'You are {{role}}. Respond in {{language}}.',
      );
      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      expect(systemInstruction).toEqual({
        parts: [{ text: 'You are a helpful assistant. Respond in Japanese.' }],
      });
    });

    it('should skip empty string config systemInstruction', () => {
      const prompt = [
        { role: 'system', content: 'prompt system instruction' },
        { role: 'user', content: 'user message' },
      ];
      const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
        JSON.stringify(prompt),
        {},
        '',
      );
      expect(contents).toEqual([{ parts: [{ text: 'user message' }], role: 'user' }]);
      // Empty string is falsy, so config systemInstruction is not processed
      expect(systemInstruction).toEqual({
        parts: [{ text: 'prompt system instruction' }],
      });
    });

    describe('support for images in contents', () => {
      const validBase64Image =
        '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAv/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwA/8A/9k=';

      it('should preserve text formatting when no images are present', () => {
        const prompt = JSON.stringify([createTextParts()]);

        const contextVars = {
          someVar: 'not an image',
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Hello world!\n\n  This is indented text.\n\nAnd this has multiple\n\n\nEmpty lines.',
              },
            ],
          },
        ]);
      });

      it('should preserve text formatting when no context variables are provided', () => {
        const prompt = JSON.stringify([createTextParts()]);

        const { contents } = geminiFormatAndSystemInstructions(prompt);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Hello world!\n\n  This is indented text.\n\nAnd this has multiple\n\n\nEmpty lines.',
              },
            ],
          },
        ]);
      });

      it('should convert base64 images from context variables while preserving other text', () => {
        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: `Here is some text before the image:\n\n${validBase64Image}\n\nAnd here is some text after the image.`,
              },
            ],
          },
        ]);

        const contextVars = {
          image1: validBase64Image,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Here is some text before the image:\n',
              },
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: validBase64Image,
                },
              },
              {
                text: 'And here is some text after the image.',
              },
            ],
          },
        ]);
      });

      it('should handle multiple images mixed with text', () => {
        const image1 = validBase64Image;
        const image2 =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAGA5w5EQwA7BHigu/QKBgAAAABJRU5ErkJggg==';

        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: `First line of text.\n${image1}\nMiddle text line.\n${image2}\nLast line of text.`,
              },
            ],
          },
        ]);

        const contextVars = {
          image1: image1,
          image2: image2,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'First line of text.',
              },
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: image1,
                },
              },
              {
                text: 'Middle text line.',
              },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: image2,
                },
              },
              {
                text: 'Last line of text.',
              },
            ],
          },
        ]);
      });

      it('should preserve complex formatting with whitespace and empty lines', () => {
        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: 'Title\n\n    Indented paragraph with spaces\n\n\n    Another indented paragraph\n        with more indentation\n\n',
              },
            ],
          },
        ]);

        const contextVars = {
          notAnImage: 'just text',
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Title\n\n    Indented paragraph with spaces\n\n\n    Another indented paragraph\n        with more indentation\n\n',
              },
            ],
          },
        ]);
      });

      it('should handle edge case with image at the beginning', () => {
        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: `${validBase64Image}\nText after image`,
              },
            ],
          },
        ]);

        const contextVars = {
          image1: validBase64Image,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: validBase64Image,
                },
              },
              {
                text: 'Text after image',
              },
            ],
          },
        ]);
      });

      it('should handle edge case with image at the end', () => {
        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: `Text before image\n${validBase64Image}`,
              },
            ],
          },
        ]);

        const contextVars = {
          image1: validBase64Image,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Text before image',
              },
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: validBase64Image,
                },
              },
            ],
          },
        ]);
      });

      it('should handle non-text parts without modification', () => {
        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: 'Some text',
              },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: 'existing-image-data',
                },
              },
            ],
          },
        ]);

        const contextVars = {
          image1: validBase64Image,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Some text',
              },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: 'existing-image-data',
                },
              },
            ],
          },
        ]);
      });

      it('should handle empty text parts', () => {
        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: '',
              },
            ],
          },
        ]);

        const contextVars = {
          image1: validBase64Image,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: '',
              },
            ],
          },
        ]);
      });

      it('should correctly detect and process WebP images', () => {
        // WebP file starts with "RIFF" (UklGR in base64) followed by file size
        // This is a longer base64 string to meet the 100 character minimum requirement
        const webpBase64 =
          'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

        const prompt = JSON.stringify([
          {
            role: 'user',
            parts: [
              {
                text: `Here is a WebP image:\n${webpBase64}\nEnd of image.`,
              },
            ],
          },
        ]);

        const contextVars = {
          webpImage: webpBase64,
        };

        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {
                text: 'Here is a WebP image:',
              },
              {
                inlineData: {
                  mimeType: 'image/webp',
                  data: webpBase64,
                },
              },
              {
                text: 'End of image.',
              },
            ],
          },
        ]);
      });

      it('should correctly detect WebP images with variable file sizes', () => {
        // Different valid WebP base64 strings that start with UklGR (not UklGRg)
        // These represent "RIFF" followed by different file size bytes
        // Each is padded to be over 100 characters to meet the minimum requirement
        const webpVariants = [
          'UklGRjAAAABXRUJQVlA4IBQAAAAwAQCdASoBAAEAAQAcJaACdLoB/AAAA0AA/v359OAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
          'UklGRkAAAABXRUJQVlA4IEQAAAAwAgCdASoCAAIAAQAcJaACdLoD/AAAA8AAAAj17Zs+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          'UklGRlAAAABXRUJQVlA4IEQAAAAwAgCdASoCAAIAAQAcJaACdLoD/AAAA8AAAAj17Zs+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        ];

        webpVariants.forEach((webpData, index) => {
          const prompt = JSON.stringify([
            {
              role: 'user',
              parts: [
                {
                  text: webpData,
                },
              ],
            },
          ]);

          const contextVars = {
            [`webpImage${index}`]: webpData,
          };

          const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

          expect(contents[0].parts).toEqual([
            {
              inlineData: {
                mimeType: 'image/webp',
                data: webpData,
              },
            },
          ]);
        });
      });

      describe('data URL support', () => {
        const asfHeader = Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex');
        const asfStreamProperties = Buffer.from('9107dcb7b7a9cf118ee600c00c205365', 'hex');
        const asfVideoStream = Buffer.from('c0ef19bc4d5bcf11a8fd00805f5c442b', 'hex');
        const asfAudioStream = Buffer.from('409e69f84d5bcf11a8fd00805f5c442b', 'hex');
        const wmvBase64 = Buffer.concat([
          asfHeader,
          asfStreamProperties,
          Buffer.alloc(8),
          asfVideoStream,
        ]).toString('base64');
        const wmaBase64 = Buffer.concat([
          asfHeader,
          asfStreamProperties,
          Buffer.alloc(8),
          asfAudioStream,
        ]).toString('base64');
        const webmBase64 = Buffer.from('1a45dfa3a34282847765626d00000000', 'hex').toString(
          'base64',
        );
        const matroskaBase64 = Buffer.from(
          '1a45dfa3a34282886d6174726f736b6100000000',
          'hex',
        ).toString('base64');

        it.each([
          ['application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n').toString('base64')],
          ['IMAGE/PNG', Buffer.from('89504e470d0a1a0a0000000000000000', 'hex').toString('base64')],
          ['audio/wav', Buffer.from('RIFF....WAVEfmt ........').toString('base64')],
          ['audio/aiff', Buffer.from('FORM....AIFFCOMM........').toString('base64')],
          ['audio/mpeg', Buffer.from('ID3.................').toString('base64')],
          ['audio/aac', Buffer.from('fff15080000000000000000000000000', 'hex').toString('base64')],
          ['audio/mp4', Buffer.from('....ftypM4A ........').toString('base64')],
          [
            'audio/ogg',
            readFixture(
              path.join(__dirname, '../../fixtures/google-media/vorbis-ordinary.ogg'),
            ).toString('base64'),
          ],
          ['audio/flac', Buffer.from('fLaC................').toString('base64')],
          ['image/heic', Buffer.from('....ftypheic........').toString('base64')],
          ['image/heif', Buffer.from('....ftypmif1........').toString('base64')],
          ['video/mp4', Buffer.from('....ftypisom........').toString('base64')],
          ['video/quicktime', Buffer.from('....ftypqt  ........').toString('base64')],
          ['video/3gpp', Buffer.from('....ftyp3gp5........').toString('base64')],
          ['video/mpeg', Buffer.from('000001ba000000000000000000000000', 'hex').toString('base64')],
          ['video/x-flv', Buffer.from('FLV\u0001................').toString('base64')],
          ['video/wmv', wmvBase64],
          ['video/webm', webmBase64],
        ])('should convert %s data URLs to Gemini inline data', (mimeType, base64Data) => {
          const dataUrl = `data:${mimeType};base64,${base64Data}`;
          const prompt = JSON.stringify([{ role: 'user', parts: [{ text: dataUrl }] }]);

          const { contents } = geminiFormatAndSystemInstructions(prompt, { media: dataUrl });

          expect(contents[0].parts).toEqual([
            { inlineData: { mimeType: mimeType.toLowerCase(), data: base64Data } },
          ]);
        });

        it.each([
          ['IMAGE/PNG', 'image/png'],
          ['Audio/MP4', 'audio/mp4'],
          ['Application/PDF', 'application/pdf'],
          ['audio/mp3', 'audio/mpeg'],
          ['audio/m4a', 'audio/mp4'],
          ['video/mpg', 'video/mpeg'],
          ['video/mov', 'video/quicktime'],
        ])(
          'should normalize the supported MIME type %s in data URLs',
          (mimeType, normalizedMimeType) => {
            const base64Data = Buffer.from('media-content-for-test').toString('base64');
            const media = `data:${mimeType};base64,${base64Data}`;

            const { contents } = geminiFormatAndSystemInstructions(media, { media });

            expect(contents[0].parts).toEqual([
              { inlineData: { mimeType: normalizedMimeType, data: base64Data } },
            ]);
          },
        );

        it.each(['isom', 'mp42'])(
          'should use value-bound M4A provenance for the generic %s brand',
          (brand) => {
            const media = Buffer.from(`....ftyp${brand}........`).toString('base64');
            const vars = { media };
            // The real renderer supplies this same value-bound Symbol carrier.
            setLoadedFileMimeTypes(vars, new Map([[media, 'audio/mp4']]));

            const { contents } = geminiFormatAndSystemInstructions(media, vars);

            expect(contents[0].parts).toEqual([
              { inlineData: { mimeType: 'audio/mp4', data: media } },
            ]);
            expect(vars.media).toBe(media);
            expect(JSON.parse(JSON.stringify(vars))).toEqual({ media });
          },
        );

        it('should preserve M4A aliases when only the alias appears in the prompt', () => {
          const audio = Buffer.from('....ftypisom........').toString('base64');
          const vars = { audio, alias: audio };
          setLoadedFileMimeTypes(vars, new Map([[audio, 'audio/mp4']]));

          const { contents } = geminiFormatAndSystemInstructions(vars.alias, vars);

          expect(contents[0].parts[0].inlineData?.mimeType).toBe('audio/mp4');
          expect(contents[0].parts).toEqual([
            { inlineData: { mimeType: 'audio/mp4', data: audio } },
          ]);
          expect(Object.keys(vars)).toEqual(['audio', 'alias']);
          expect(JSON.parse(JSON.stringify(vars))).toEqual({ audio, alias: audio });
        });

        it('should preserve explicit video MIME types despite M4A file provenance', () => {
          const base64Data = Buffer.from('....ftypisom........').toString('base64');
          const media = `data:video/mp4;base64,${base64Data}`;
          const vars = { media };
          setLoadedFileMimeTypes(vars, new Map([[media, 'audio/mp4']]));

          const { contents } = geminiFormatAndSystemInstructions(media, vars);

          expect(contents[0].parts).toEqual([
            { inlineData: { mimeType: 'video/mp4', data: base64Data } },
          ]);
        });

        it('should leave unrecognized file content as text despite M4A file provenance', () => {
          const media = 'Unrecognized audio content';
          const vars = { media };
          setLoadedFileMimeTypes(vars, new Map([[media, 'audio/mp4']]));

          const { contents } = geminiFormatAndSystemInstructions(media, vars);

          expect(contents[0].parts).toEqual([{ text: media }]);
        });

        it.each([
          ['application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n').toString('base64')],
          ['audio/wav', Buffer.from('RIFF....WAVEfmt ........').toString('base64')],
          ['audio/aiff', Buffer.from('FORM....AIFCCOMM........').toString('base64')],
          ['audio/mpeg', Buffer.from('ID3.................').toString('base64')],
          ['audio/aac', Buffer.from('fff15080000000000000000000000000', 'hex').toString('base64')],
          ['audio/aac', Buffer.from('fff05080000000000000000000000000', 'hex').toString('base64')],
          ['audio/aac', Buffer.from('fff85080000000000000000000000000', 'hex').toString('base64')],
          ['audio/aac', Buffer.from('fff95080000000000000000000000000', 'hex').toString('base64')],
          ['audio/mpeg', Buffer.from('fffb5000000000000000000000000000', 'hex').toString('base64')],
          ['audio/mp4', Buffer.from('....ftypM4A ........').toString('base64')],
          [
            'audio/ogg',
            readFixture(
              path.join(__dirname, '../../fixtures/google-media/vorbis-ordinary.ogg'),
            ).toString('base64'),
          ],
          ['audio/flac', Buffer.from('fLaC................').toString('base64')],
          ['image/heic', Buffer.from('....ftypheic........').toString('base64')],
          ['image/heif', Buffer.from('....ftypmif1........').toString('base64')],
          ['video/mp4', Buffer.from('....ftypisom........').toString('base64')],
          ['video/quicktime', Buffer.from('....ftypqt  ........').toString('base64')],
          ['video/quicktime', Buffer.from('....moov............').toString('base64')],
          ['video/quicktime', Buffer.from('....mdat............').toString('base64')],
          ['video/quicktime', Buffer.from('....wide............').toString('base64')],
          ['video/3gpp', Buffer.from('....ftyp3gp5........').toString('base64')],
          ['video/mpeg', Buffer.from('000001b3000000000000000000000000', 'hex').toString('base64')],
          ['video/x-flv', Buffer.from('FLV\u0001................').toString('base64')],
          ['video/wmv', wmvBase64],
          ['video/webm', webmBase64],
        ])('should infer %s for raw base64 media loaded from a file', (mimeType, base64Data) => {
          const prompt = JSON.stringify([{ role: 'user', parts: [{ text: base64Data }] }]);

          const { contents } = geminiFormatAndSystemInstructions(prompt, { media: base64Data });

          expect(contents[0].parts).toEqual([{ inlineData: { mimeType, data: base64Data } }]);
        });

        it.each([
          ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
          ['image/gif', Buffer.from('GIF89a..............')],
          ['image/bmp', Buffer.from('BM..................')],
          ['image/tiff', Buffer.from('II*.................')],
          ['image/x-icon', Buffer.from('00000100010000000000000000000000', 'hex')],
          ['image/avif', Buffer.from('....ftypavif........')],
          ['image/x-canon-cr3', Buffer.from('....ftypcrx ........')],
          ['audio/x-ms-wma', Buffer.from(wmaBase64, 'base64')],
          [
            'video/ogg',
            readFixture(path.join(__dirname, '../../fixtures/google-media/theora.ogg')),
          ],
          ['video/x-matroska', Buffer.from(matroskaBase64, 'base64')],
          ['audio/unsupported', Buffer.from('unsupported audio...')],
          ['video/unsupported', Buffer.from('unsupported video...')],
        ])('leaves unsupported %s data URLs as text', (mimeType, bytes) => {
          const dataUrl = `data:${mimeType};base64,${bytes.toString('base64')}`;
          const prompt = JSON.stringify([{ role: 'user', parts: [{ text: dataUrl }] }]);

          const { contents } = geminiFormatAndSystemInstructions(prompt, { media: dataUrl });

          expect(contents[0].parts).toEqual([{ text: dataUrl }]);
        });

        it.each([
          ['GIF image', Buffer.from('GIF89a..............').toString('base64')],
          ['WMA audio', wmaBase64],
          [
            'Ogg/Theora video',
            Buffer.from('4f6767530000000000000000807468656f72610000000000', 'hex').toString(
              'base64',
            ),
          ],
        ])('leaves unsupported raw %s as text', (_media, base64Data) => {
          const prompt = JSON.stringify([{ role: 'user', parts: [{ text: base64Data }] }]);

          const { contents } = geminiFormatAndSystemInstructions(prompt, { media: base64Data });

          expect(contents[0].parts).toEqual([{ text: base64Data }]);
        });

        it.each(['avif', 'avis', 'crx '])(
          'leaves the unsupported BMFF brand %s as text',
          (brand) => {
            // Synthetic sniffing-prefix fixture, not a complete or decodable media file.
            const media = Buffer.from(`....ftyp${brand}........`).toString('base64');
            const { contents } = geminiFormatAndSystemInstructions(media, { media });

            expect(contents[0].parts).toEqual([{ text: media }]);
          },
        );

        it('does not misclassify Matroska containers as WebM', () => {
          const prompt = JSON.stringify([{ role: 'user', parts: [{ text: matroskaBase64 }] }]);

          const { contents } = geminiFormatAndSystemInstructions(prompt, { media: matroskaBase64 });

          expect(contents[0].parts).toEqual([{ text: matroskaBase64 }]);
        });

        it('sniffs only the beginning of large base64 media', () => {
          const bytes = Buffer.concat([Buffer.from('RIFF....WAVEfmt ........'), Buffer.alloc(1e6)]);
          const base64Data = bytes.toString('base64');
          const fromSpy = vi.spyOn(Buffer, 'from');

          try {
            const prompt = JSON.stringify([{ role: 'user', parts: [{ text: base64Data }] }]);
            const { contents } = geminiFormatAndSystemInstructions(prompt, { media: base64Data });

            expect(contents[0].parts).toEqual([
              { inlineData: { mimeType: 'audio/wav', data: base64Data } },
            ]);
            expect(fromSpy.mock.calls.some(([value]) => value === base64Data)).toBe(false);
          } finally {
            fromSpy.mockRestore();
          }
        });

        it('should handle JPEG data URLs and extract base64', () => {
          const base64Data = validBase64Image;
          const dataUrl = `data:image/jpeg;base64,${base64Data}`;

          const prompt = JSON.stringify([
            {
              role: 'user',
              parts: [
                {
                  text: `Here is an image:\n${dataUrl}\nEnd of image.`,
                },
              ],
            },
          ]);

          const contextVars = {
            image1: dataUrl,
          };

          const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

          expect(contents).toEqual([
            {
              role: 'user',
              parts: [
                {
                  text: 'Here is an image:',
                },
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: base64Data, // Should extract raw base64
                  },
                },
                {
                  text: 'End of image.',
                },
              ],
            },
          ]);
        });

        it('should handle PNG data URLs', () => {
          const base64Data =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAGA5w5EQwA7BHigu/QKBgAAAABJRU5ErkJggg==';
          const dataUrl = `data:image/png;base64,${base64Data}`;

          const prompt = JSON.stringify([
            {
              role: 'user',
              parts: [
                {
                  text: dataUrl,
                },
              ],
            },
          ]);

          const contextVars = {
            image1: dataUrl,
          };

          const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

          expect(contents[0].parts).toEqual([
            {
              inlineData: {
                mimeType: 'image/png',
                data: base64Data,
              },
            },
          ]);
        });

        it('should handle WebP data URLs', () => {
          const base64Data =
            'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
          const dataUrl = `data:image/webp;base64,${base64Data}`;

          const prompt = JSON.stringify([
            {
              role: 'user',
              parts: [
                {
                  text: dataUrl,
                },
              ],
            },
          ]);

          const contextVars = {
            image1: dataUrl,
          };

          const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

          expect(contents[0].parts).toEqual([
            {
              inlineData: {
                mimeType: 'image/webp',
                data: base64Data,
              },
            },
          ]);
        });

        it('should handle mixed data URLs and raw base64', () => {
          const rawBase64 = validBase64Image;
          const dataUrlBase64 =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChAGA5w5EQwA7BHigu/QKBgAAAABJRU5ErkJggg==';
          const dataUrl = `data:image/png;base64,${dataUrlBase64}`;

          const prompt = JSON.stringify([
            {
              role: 'user',
              parts: [
                {
                  text: `Raw image:\n${rawBase64}\nData URL image:\n${dataUrl}\nEnd.`,
                },
              ],
            },
          ]);

          const contextVars = {
            rawImage: rawBase64,
            dataUrlImage: dataUrl,
          };

          const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

          expect(contents).toEqual([
            {
              role: 'user',
              parts: [
                {
                  text: 'Raw image:',
                },
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: rawBase64,
                  },
                },
                {
                  text: 'Data URL image:',
                },
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: dataUrlBase64, // Should extract raw base64 from data URL
                  },
                },
                {
                  text: 'End.',
                },
              ],
            },
          ]);
        });

        it('should preserve MIME type from data URL when available', () => {
          // Test that MIME type from data URL takes precedence over magic number detection
          const base64Data = validBase64Image;
          // Use a different MIME type in data URL (though this would be unusual in practice)
          const dataUrl = `data:image/jpeg;base64,${base64Data}`;

          const prompt = JSON.stringify([
            {
              role: 'user',
              parts: [
                {
                  text: dataUrl,
                },
              ],
            },
          ]);

          const contextVars = {
            image1: dataUrl,
          };

          const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);

          expect(contents[0].parts[0]).toMatchObject({
            inlineData: {
              mimeType: 'image/jpeg',
              data: base64Data,
            },
          });
        });
      });
    });

    describe('edge cases for contents array handling', () => {
      it('should handle empty contents array', () => {
        const prompt = JSON.stringify([]);
        const { contents } = geminiFormatAndSystemInstructions(prompt);
        expect(Array.isArray(contents)).toBe(true);
        expect(contents).toEqual([]);
      });

      it('should handle malformed prompt that results in empty array gracefully', () => {
        // This tests the defensive guard in processImagesInContents
        // by ensuring the function doesn't crash even with edge cases
        const prompt = 'invalid json that cannot be parsed';
        // parseChatPrompt will handle this and return a default format
        const { contents } = geminiFormatAndSystemInstructions(prompt);
        expect(Array.isArray(contents)).toBe(true);
        // Should have at least one element with the prompt text
        expect(contents.length).toBeGreaterThan(0);
      });

      it('should handle empty array with contextVars without error', () => {
        const prompt = JSON.stringify([]);
        const contextVars = {
          image1:
            '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAv/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwA/8A/9k=',
        };
        const { contents } = geminiFormatAndSystemInstructions(prompt, contextVars);
        expect(Array.isArray(contents)).toBe(true);
        expect(contents).toEqual([]);
      });
    });
  });

  describe('normalizeTools', () => {
    it('should canonicalize and sanitize snake_case function declarations', () => {
      const normalized = normalizeTools([
        {
          function_declarations: [
            {
              name: 'lookup',
              parameters: {
                type: 'object',
                properties: { query: { type: 'string' } },
                additionalProperties: false,
              },
            },
          ],
        } as any,
      ]);

      expect(normalized).toEqual([
        {
          functionDeclarations: [
            {
              name: 'lookup',
              parameters: {
                type: 'OBJECT',
                properties: { query: { type: 'STRING' } },
              },
            },
          ],
        },
      ]);
    });

    it('merges and sanitizes both declaration spellings without mutating the input', () => {
      const parameters = {
        type: 'OBJECT' as const,
        additionalProperties: false,
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        properties: {
          options: {
            type: 'OBJECT' as const,
            additionalProperties: false,
            properties: { value: { type: 'STRING' as const, default: 'ignored' } },
          },
        },
      };
      const tools = [
        {
          functionDeclarations: [{ name: 'camel', parameters }],
          function_declarations: [{ name: 'snake', parameters, behavior: 'NON_BLOCKING' as const }],
        },
      ];
      const original = structuredClone(tools);
      const normalized = normalizeTools(tools);

      expect(normalized[0]).not.toHaveProperty('function_declarations');
      expect(normalized[0].functionDeclarations?.map(({ name }) => name)).toEqual([
        'camel',
        'snake',
      ]);
      for (const declaration of normalized[0].functionDeclarations ?? []) {
        expect(declaration.parameters).toEqual({
          type: 'OBJECT',
          properties: {
            options: { type: 'OBJECT', properties: { value: { type: 'STRING' } } },
          },
        });
      }
      expect(normalized[0].functionDeclarations?.[1].behavior).toBe('NON_BLOCKING');
      expect(normalizeTools(normalized)).toEqual(normalized);
      expect(tools).toEqual(original);
    });

    it.each(['identical', 'conflicting'])(
      'prefers camel-case declarations over %s same-name aliases',
      (duplicate) => {
        const canonical = {
          name: 'lookup',
          description: 'Canonical declaration',
          behavior: 'NON_BLOCKING' as const,
          parameters: {
            type: 'OBJECT' as const,
            properties: { code: { type: 'STRING' as const } },
          },
        };
        const snakeCase =
          duplicate === 'identical'
            ? structuredClone(canonical)
            : {
                name: 'lookup',
                description: 'Legacy declaration',
                behavior: 'BLOCKING' as const,
                parameters: {
                  type: 'OBJECT' as const,
                  properties: { id: { type: 'NUMBER' as const } },
                },
              };
        const tools = [
          {
            functionDeclarations: [canonical, { name: 'camelOnly' }],
            function_declarations: [snakeCase, { name: 'snakeOnly' }],
          },
        ];
        const original = structuredClone(tools);
        const normalized = normalizeTools(tools);

        expect(normalized[0]).not.toHaveProperty('function_declarations');
        expect(normalized[0].functionDeclarations).toEqual([
          canonical,
          { name: 'camelOnly', parameters: undefined },
          { name: 'snakeOnly', parameters: undefined },
        ]);
        expect(normalizeTools(normalized)).toEqual(normalized);
        expect(tools).toEqual(original);
      },
    );

    it.each([true, false])(
      'prefers camel-case declarations across tool entries (canonical first: %s)',
      (canonicalFirst) => {
        const canonical = {
          name: 'lookup',
          behavior: 'NON_BLOCKING' as const,
          parameters: {
            type: 'OBJECT' as const,
            properties: { code: { type: 'STRING' as const, default: 'ignored' } },
            additionalProperties: false,
          },
        };
        const camelTool = { functionDeclarations: [canonical, { name: 'camelOnly' }] };
        const snakeTool = {
          function_declarations: [
            { name: 'lookup', behavior: 'BLOCKING' as const },
            { name: 'snakeOnly' },
          ],
        };
        const tools = canonicalFirst ? [camelTool, snakeTool] : [snakeTool, camelTool];
        const original = structuredClone(tools);
        const normalized = normalizeTools(tools);
        const expectedCamelTool = {
          functionDeclarations: [
            {
              ...canonical,
              parameters: { type: 'OBJECT', properties: { code: { type: 'STRING' } } },
            },
            { name: 'camelOnly', parameters: undefined },
          ],
        };
        const expectedSnakeTool = {
          functionDeclarations: [{ name: 'snakeOnly', parameters: undefined }],
        };

        expect(normalized).toEqual(
          canonicalFirst
            ? [expectedCamelTool, expectedSnakeTool]
            : [expectedSnakeTool, expectedCamelTool],
        );
        expect(normalizeTools(normalized)).toEqual(normalized);
        expect(tools).toEqual(original);
      },
    );

    it.each(['functionDeclarations', 'function_declarations'] as const)(
      'keeps the first %s declaration for each name within and across entries',
      (key) => {
        const first = { name: 'lookup', description: 'First declaration' };
        const duplicate = { name: 'lookup', description: 'Conflicting declaration' };
        const tools = [
          { [key]: [first, duplicate] },
          { [key]: [duplicate] },
          { [key]: [{ name: 'distinct' }] },
        ];
        const original = structuredClone(tools);
        const normalized = normalizeTools(tools);

        expect(normalized).toEqual([
          { functionDeclarations: [{ ...first, parameters: undefined }] },
          { functionDeclarations: [{ name: 'distinct', parameters: undefined }] },
        ]);
        expect(normalizeTools(normalized)).toEqual(normalized);
        expect(tools).toEqual(original);
      },
    );

    it('preserves built-in tools when their duplicate declarations are removed', () => {
      const tools = [
        { function_declarations: [{ name: 'lookup' }], googleSearch: {} },
        { functionDeclarations: [{ name: 'lookup' }] },
        { functionDeclarations: [{ name: 'lookup' }], codeExecution: {} },
      ];
      const original = structuredClone(tools);
      const normalized = normalizeTools(tools);

      expect(normalized).toEqual([
        { googleSearch: {} },
        { functionDeclarations: [{ name: 'lookup', parameters: undefined }] },
        { codeExecution: {} },
      ]);
      expect(normalizeTools(normalized)).toEqual(normalized);
      expect(tools).toEqual(original);
    });

    it('should convert snake_case to camelCase for tool properties', () => {
      const tools = [
        {
          google_search: {},
        } as any,
        {
          code_execution: {},
        } as any,
        {
          google_search_retrieval: {
            dynamicRetrievalConfig: {
              mode: 'MODE_DYNAMIC',
              dynamicThreshold: 0,
            },
          },
        } as any,
      ];

      const normalized = normalizeTools(tools);

      expect(normalized).toEqual([
        {
          googleSearch: {},
        },
        {
          codeExecution: {},
        },
        {
          googleSearchRetrieval: {
            dynamicRetrievalConfig: {
              mode: 'MODE_DYNAMIC',
              dynamicThreshold: 0,
            },
          },
        },
      ]);
    });

    it('should not override existing camelCase properties', () => {
      const tools = [
        {
          google_search: { property1: 'value1' },
          googleSearch: { property2: 'value2' },
        } as any,
      ];

      const normalized = normalizeTools(tools);

      expect(normalized).toEqual([
        {
          googleSearch: { property2: 'value2' },
        },
      ]);
    });

    it('should leave other properties unchanged', () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: 'testFunction',
              description: 'A test function',
            },
          ],
          google_search: {},
        } as any,
      ];

      const normalized = normalizeTools(tools);

      expect(normalized).toEqual([
        {
          functionDeclarations: [
            {
              name: 'testFunction',
              description: 'A test function',
            },
          ],
          googleSearch: {},
        },
      ]);
    });

    it('should handle empty arrays', () => {
      const tools: any[] = [];
      const normalized = normalizeTools(tools);
      expect(normalized).toEqual([]);
    });

    it.each(['functionDeclarations', 'function_declarations'])(
      'sanitizes %s schemas by removing additionalProperties',
      (key) => {
        const tools = [
          {
            [key]: [
              {
                name: 'test_tool',
                description: 'A test tool',
                parameters: {
                  type: 'object',
                  properties: {
                    query: { type: 'string' },
                  },
                  additionalProperties: false, // Should be removed
                },
              },
            ],
          } as any,
        ];

        const normalized = normalizeTools(tools);

        expect(normalized[0].functionDeclarations![0].parameters).not.toHaveProperty(
          'additionalProperties',
        );
        expect(normalized[0].functionDeclarations![0].parameters).toEqual({
          type: 'OBJECT',
          properties: {
            query: { type: 'STRING' },
          },
        });
      },
    );

    it('should sanitize nested schemas in function declarations', () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: 'nested_tool',
              parameters: {
                type: 'object',
                properties: {
                  options: {
                    type: 'object',
                    properties: {
                      value: { type: 'number', default: 10 },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
                $schema: 'http://json-schema.org/draft-07/schema#',
              },
            },
          ],
        } as any,
      ];

      const normalized = normalizeTools(tools);

      const params = normalized[0].functionDeclarations![0].parameters as any;
      expect(params).not.toHaveProperty('additionalProperties');
      expect(params).not.toHaveProperty('$schema');
      expect(params.properties.options).not.toHaveProperty('additionalProperties');
      expect(params.properties.options.properties.value).not.toHaveProperty('default');
    });

    it('should handle tools without functionDeclarations', () => {
      const tools = [
        {
          googleSearch: {},
        } as any,
      ];

      const normalized = normalizeTools(tools);

      expect(normalized).toEqual([
        {
          googleSearch: {},
        },
      ]);
    });

    it('should handle functionDeclarations without parameters', () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: 'no_params_tool',
              description: 'Tool without parameters',
            },
          ],
        } as any,
      ];

      const normalized = normalizeTools(tools);

      expect(normalized[0].functionDeclarations![0]).toEqual({
        name: 'no_params_tool',
        description: 'Tool without parameters',
        parameters: undefined,
      });
    });
  });

  describe('resolveProjectId', () => {
    const mockProjectId = 'google-auth-project';

    beforeEach(async () => {
      // Clear the cached GoogleAuth instance before each test
      clearCachedAuth();

      // Stub environment variables to prevent Google Auth Library from reading local gcloud config
      vi.stubEnv('VERTEX_PROJECT_ID', undefined);
      vi.stubEnv('GOOGLE_PROJECT_ID', undefined);
      vi.stubEnv('GCLOUD_PROJECT', undefined);
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
      vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', undefined);
      vi.stubEnv('CLOUDSDK_CONFIG', undefined);
      vi.stubEnv('CLOUDSDK_CORE_PROJECT', undefined);

      // Don't use vi.resetModules() - it breaks the mock for dynamic imports
      // Instead, just reset the mock state
      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getClient.mockClear();
      mockAuthInstance.fromJSON.mockClear();
      mockAuthInstance.getProjectId.mockClear();

      mockAuthInstance.getClient.mockResolvedValue({ name: 'mockClient' });
      mockAuthInstance.fromJSON.mockImplementation((credentials: any) => {
        return Promise.resolve({ name: 'mockCredentialClient', credentials });
      });
      mockAuthInstance.getProjectId.mockResolvedValue(mockProjectId);
    });

    afterEach(() => {
      // Restore environment variables
      vi.unstubAllEnvs();
    });

    it('should prioritize explicit config over environment variables', async () => {
      const config = { projectId: 'explicit-project' };
      const env = { VERTEX_PROJECT_ID: 'env-project' };

      const result = await resolveProjectId(config, env);
      expect(result).toBe('explicit-project');
    });

    it('should use environment variables when no explicit config', async () => {
      const config = {};
      const env = { VERTEX_PROJECT_ID: 'env-project' };

      const result = await resolveProjectId(config, env);
      expect(result).toBe('env-project');
    });

    it('should fall back to Google Auth Library when no config or env vars', async () => {
      clearCachedAuth();
      const { mockAuthInstance } = googleAuthMock;

      const config = {};
      const env = {};

      const result = await resolveProjectId(config, env);

      // Verify the mock was called - this confirms our mock isolation is working
      expect(mockAuthInstance.getProjectId).toHaveBeenCalled();
      expect(result).toBe(mockProjectId);
    });

    it('should not invoke Google Auth Library when an explicit project ID is configured', async () => {
      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getProjectId.mockRejectedValue(
        new Error('Unable to detect a Project Id in the current environment'),
      );

      const config = {
        projectId: 'explicit-project',
        credentials: '{"type": "service_account", "project_id": "creds-project"}',
      };
      const env = {};

      const result = await resolveProjectId(config, env);
      expect(result).toBe('explicit-project');
      expect(mockAuthInstance.getProjectId).not.toHaveBeenCalled();
      expect(mockAuthInstance.fromJSON).not.toHaveBeenCalled();
    });

    it('should return empty string when all sources fail', async () => {
      // Override the mock to make getProjectId fail
      const { mockAuthInstance } = googleAuthMock;
      mockAuthInstance.getProjectId.mockRejectedValue(
        new Error('Unable to detect a Project Id in the current environment'),
      );

      // Test that when no projectId is available anywhere, we get empty string
      const config = {};
      const env = {};

      const result = await resolveProjectId(config, env);

      expect(result).toBe('');
      // Verify that getProjectId was called but failed gracefully
      expect(mockAuthInstance.getProjectId).toHaveBeenCalled();
    });
  });

  describe('sanitizeSchemaForGemini', () => {
    it('should remove additionalProperties from schema', () => {
      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        additionalProperties: false,
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result).toEqual({
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
        },
      });
      expect(result).not.toHaveProperty('additionalProperties');
    });

    it('should remove $schema from schema', () => {
      const schema = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result).not.toHaveProperty('$schema');
      expect(result).toEqual({
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
        },
      });
    });

    it('should remove default values from schema', () => {
      const schema = {
        type: 'object',
        properties: {
          count: {
            type: 'number',
            default: 10,
          },
        },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result.properties.count).not.toHaveProperty('default');
      expect(result).toEqual({
        type: 'OBJECT',
        properties: {
          count: { type: 'NUMBER' },
        },
      });
    });

    it('should convert lowercase types to uppercase', () => {
      const schema = {
        type: 'object',
        properties: {
          str: { type: 'string' },
          num: { type: 'number' },
          int: { type: 'integer' },
          bool: { type: 'boolean' },
          arr: { type: 'array', items: { type: 'string' } },
          obj: { type: 'object', properties: {} },
        },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result.type).toBe('OBJECT');
      expect(result.properties.str.type).toBe('STRING');
      expect(result.properties.num.type).toBe('NUMBER');
      expect(result.properties.int.type).toBe('INTEGER');
      expect(result.properties.bool.type).toBe('BOOLEAN');
      expect(result.properties.arr.type).toBe('ARRAY');
      expect(result.properties.obj.type).toBe('OBJECT');
    });

    it('should preserve already uppercase types', () => {
      const schema = {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
        },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result.type).toBe('OBJECT');
      expect(result.properties.name.type).toBe('STRING');
    });

    it('should recursively sanitize nested properties', () => {
      const schema = {
        type: 'object',
        properties: {
          user: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', default: 'unknown' },
              address: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  street: { type: 'string' },
                  city: { type: 'string' },
                },
              },
            },
          },
        },
        additionalProperties: false,
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result).not.toHaveProperty('additionalProperties');
      expect(result.properties.user).not.toHaveProperty('additionalProperties');
      expect(result.properties.user.properties.name).not.toHaveProperty('default');
      expect(result.properties.user.properties.address).not.toHaveProperty('additionalProperties');

      expect(result.type).toBe('OBJECT');
      expect(result.properties.user.type).toBe('OBJECT');
      expect(result.properties.user.properties.address.type).toBe('OBJECT');
      expect(result.properties.user.properties.address.properties.street.type).toBe('STRING');
    });

    it('should recursively sanitize array items', () => {
      const schema = {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            tags: {
              type: 'array',
              items: { type: 'string', default: '' },
            },
          },
        },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result.items).not.toHaveProperty('additionalProperties');
      expect(result.items.properties.tags.items).not.toHaveProperty('default');

      expect(result.type).toBe('ARRAY');
      expect(result.items.type).toBe('OBJECT');
      expect(result.items.properties.id.type).toBe('STRING');
      expect(result.items.properties.tags.type).toBe('ARRAY');
      expect(result.items.properties.tags.items.type).toBe('STRING');
    });

    it('should preserve supported Gemini schema properties', () => {
      const schema = {
        type: 'object',
        format: 'date-time',
        description: 'A user object',
        nullable: true,
        enum: ['a', 'b', 'c'],
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'User name' },
        },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result).toEqual({
        type: 'OBJECT',
        format: 'date-time',
        description: 'A user object',
        nullable: true,
        enum: ['a', 'b', 'c'],
        required: ['name'],
        properties: {
          name: { type: 'STRING', description: 'User name' },
        },
      });
    });

    it('should preserve minItems and maxItems for arrays', () => {
      const schema = {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: { type: 'string' },
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result).toEqual({
        type: 'ARRAY',
        minItems: 1,
        maxItems: 10,
        items: { type: 'STRING' },
      });
    });

    it('should handle real MCP SDK Zod-generated schema', () => {
      // This represents what MCP SDK generates from Zod schemas
      const mcpZodSchema = {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'The prompt to analyze',
          },
          maxTokens: {
            type: 'number',
            description: 'Maximum tokens to generate',
            default: 1000,
          },
          options: {
            type: 'object',
            properties: {
              temperature: {
                type: 'number',
                default: 0.7,
              },
              topK: {
                type: 'integer',
              },
            },
            additionalProperties: false,
          },
        },
        required: ['prompt'],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      };

      const result = sanitizeSchemaForGemini(mcpZodSchema);

      // Should not have any unsupported properties
      expect(result).not.toHaveProperty('$schema');
      expect(result).not.toHaveProperty('additionalProperties');
      expect(result.properties.maxTokens).not.toHaveProperty('default');
      expect(result.properties.options).not.toHaveProperty('additionalProperties');
      expect(result.properties.options.properties.temperature).not.toHaveProperty('default');

      // Should have all supported properties with correct types
      expect(result).toEqual({
        type: 'OBJECT',
        properties: {
          prompt: {
            type: 'STRING',
            description: 'The prompt to analyze',
          },
          maxTokens: {
            type: 'NUMBER',
            description: 'Maximum tokens to generate',
          },
          options: {
            type: 'OBJECT',
            properties: {
              temperature: {
                type: 'NUMBER',
              },
              topK: {
                type: 'INTEGER',
              },
            },
          },
        },
        required: ['prompt'],
      });
    });

    it('should handle null or undefined schema gracefully', () => {
      expect(sanitizeSchemaForGemini(null as any)).toBe(null);
      expect(sanitizeSchemaForGemini(undefined as any)).toBe(undefined);
    });

    it('should handle empty schema object', () => {
      const schema = {};

      const result = sanitizeSchemaForGemini(schema);

      expect(result).toEqual({});
    });

    it('should handle null type mapping', () => {
      // Gemini doesn't support null type directly, map to STRING
      const schema = {
        type: 'null',
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result.type).toBe('STRING');
    });

    it('should remove anyOf, oneOf, allOf (not supported by Gemini)', () => {
      const schema = {
        type: 'object',
        properties: {
          value: {
            anyOf: [{ type: 'string' }, { type: 'number' }],
          },
        },
        oneOf: [{ type: 'object' }],
        allOf: [{ required: ['name'] }],
      };

      const result = sanitizeSchemaForGemini(schema);

      expect(result).not.toHaveProperty('anyOf');
      expect(result).not.toHaveProperty('oneOf');
      expect(result).not.toHaveProperty('allOf');
      // The nested anyOf in value property should also be removed
      expect(result.properties.value).not.toHaveProperty('anyOf');
    });
  });

  describe('removeDeprecatedGeminiGenerationParams', () => {
    it.each([
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-flash-latest',
      'gemini-flash-lite-latest',
    ])('removes unsupported sampling and penalty parameters for %s', (modelName) => {
      expect(
        removeDeprecatedGeminiGenerationParams(modelName, {
          temperature: 0.5,
          topP: 0.5,
          top_p: 0.5,
          topK: 10,
          top_k: 10,
          candidateCount: 2,
          candidate_count: 2,
          presencePenalty: 0.5,
          presence_penalty: 0.5,
          frequencyPenalty: 0.5,
          frequency_penalty: 0.5,
          maxOutputTokens: 128,
        }),
      ).toEqual({ maxOutputTokens: 128 });
    });

    it('preserves generation parameters for other Gemini models', () => {
      const config = { presencePenalty: 0.5, frequencyPenalty: 0.5 };

      expect(removeDeprecatedGeminiGenerationParams('gemini-2.5-flash', config)).toBe(config);
    });
    it.each([
      'gemini-4-argon',
      'gemini-4-argon-cyber-permissive',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-flash-latest',
      'gemini-flash-lite-latest',
    ])('removes unsupported sampling and candidate controls for %s', (modelName) => {
      const generationConfig = {
        temperature: 0.7,
        topP: 0.9,
        top_p: 0.8,
        topK: 40,
        top_k: 30,
        candidateCount: 2,
        candidate_count: 3,
        presencePenalty: 1,
        presence_penalty: 1,
        frequencyPenalty: 1,
        frequency_penalty: 1,
        maxOutputTokens: 1024,
        thinkingConfig: { thinkingLevel: 'HIGH' },
      };

      expect(removeDeprecatedGeminiGenerationParams(modelName, generationConfig)).toEqual({
        maxOutputTokens: 1024,
        thinkingConfig: { thinkingLevel: 'HIGH' },
      });
      expect(generationConfig.temperature).toBe(0.7);
    });

    it.each([
      { thinkingConfig: { thinkingLevel: 'XHIGH' } },
      { thinking_config: { thinking_level: 'xhigh' } },
    ])('keeps XHIGH thinking for Gemini 4 Hydrogen: %j', (generationConfig) => {
      expect(
        removeDeprecatedGeminiGenerationParams('gemini-4-hydrogen', {
          ...generationConfig,
          temperature: 0.2,
        }),
      ).toEqual(generationConfig);
    });

    it('preserves sampling controls for models that still support them', () => {
      const generationConfig = { temperature: 0.7, topP: 0.9, topK: 40 };

      expect(removeDeprecatedGeminiGenerationParams('gemini-3.5-flash', generationConfig)).toBe(
        generationConfig,
      );
    });

    it.each([
      {
        modelName: 'gemini-4-argon',
        generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
        message: 'gemini-4-argon does not support MINIMAL thinking. Use LOW, MEDIUM, or HIGH.',
      },
      {
        modelName: 'gemini-4-argon',
        generationConfig: { thinking_config: { thinking_level: 'minimal' } },
      },
      {
        modelName: 'gemini-4-hydrogen',
        generationConfig: { thinking_config: { thinking_level: 'minimal' } },
        message:
          'gemini-4-hydrogen does not support MINIMAL thinking. Use LOW, MEDIUM, HIGH, or XHIGH.',
      },
      {
        modelName: 'gemini-3.8-flash',
        generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      },
      {
        modelName: 'gemini-3.8-flash',
        generationConfig: { thinking_config: { thinking_level: 'minimal' } },
      },
      {
        modelName: 'gemini-3.7-flash',
        generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      },
      {
        modelName: 'gemini-flash-latest',
        generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      },
      {
        modelName: 'gemini-3.7-flash',
        generationConfig: { thinking_config: { thinking_level: 'minimal' } },
      },
      {
        modelName: 'gemini-3.7-flash',
        generationConfig: {
          thinkingConfig: { thinkingLevel: 'HIGH' },
          thinking_config: { thinking_level: 'MINIMAL' },
        },
      },
    ])(
      'rejects unsupported MINIMAL thinking on $modelName',
      ({ modelName, generationConfig, message }) => {
        expect(() => removeDeprecatedGeminiGenerationParams(modelName, generationConfig)).toThrow(
          message ?? `${modelName} does not support MINIMAL thinking`,
        );
      },
    );

    it.each([
      {
        modelName: 'gemini-4-argon',
        generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
      },
      {
        modelName: 'gemini-4-argon',
        generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
      },
      {
        modelName: 'gemini-4-argon-cyber-permissive',
        generationConfig: { thinking_config: { thinking_budget: 1024 } },
      },
      {
        modelName: 'gemini-4-hydrogen',
        generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
        message:
          'gemini-4-hydrogen does not support thinkingBudget. Use thinkingLevel (LOW, MEDIUM, HIGH, or XHIGH).',
      },
      {
        modelName: 'gemini-3.8-flash',
        generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
      },
      {
        modelName: 'gemini-3.8-flash',
        generationConfig: { thinking_config: { thinking_budget: 1024 } },
      },
      {
        modelName: 'gemini-3.7-flash',
        generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
      },
      {
        modelName: 'gemini-3.7-flash',
        generationConfig: { thinkingConfig: { thinking_budget: 1024 } },
      },
      {
        modelName: 'gemini-3.7-flash',
        generationConfig: { thinking_config: { thinking_budget: 1024 } },
      },
      {
        modelName: 'gemini-flash-latest',
        generationConfig: { thinking_config: { thinking_budget: 1024 } },
      },
      {
        modelName: 'gemini-flash-latest',
        generationConfig: {
          thinkingConfig: { thinkingLevel: 'HIGH' },
          thinking_config: { thinking_budget: 1024 },
        },
      },
    ])(
      'rejects deprecated thinking budgets on $modelName',
      ({ modelName, generationConfig, message }) => {
        expect(() => removeDeprecatedGeminiGenerationParams(modelName, generationConfig)).toThrow(
          message ?? `${modelName} does not support thinkingBudget. Use thinkingLevel`,
        );
      },
    );
  });

  describe('calculateGoogleCost', () => {
    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      { model: 'gemini-2.5-pro', target: 'gemini-3.8-flash' },
      { model: 'gemini-2.5-flash', target: 'gemini-3.5-flash-lite' },
    ])(
      'uses the Gemini API replacement tariff for $model from the cutover',
      ({ model, target }) => {
        // Use audio input so the old Flash tariff differs from the replacement.
        const cost = (id: string, vertex = false) =>
          calculateGoogleCost(id, {}, 1000, 500, vertex, 1000);
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1) - 1);
        const originalVertexCost = cost(model, true);
        expect(cost(model)).not.toBeCloseTo(cost(target)!, 10);
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1));
        expect(cost(model)).toBeCloseTo(cost(target)!, 10);
        expect(cost(model, true)).toBe(originalVertexCost);
      },
    );

    it('should return undefined for missing token counts', () => {
      expect(calculateGoogleCost('gemini-pro', {}, undefined, 100)).toBeUndefined();
      expect(calculateGoogleCost('gemini-pro', {}, 100, undefined)).toBeUndefined();
      expect(calculateGoogleCost('gemini-pro', {}, undefined, undefined)).toBeUndefined();
    });

    it('should return undefined for unknown models', () => {
      expect(calculateGoogleCost('unknown-model', {}, 100, 50)).toBeUndefined();
    });

    it('should calculate cost for gemini-pro model', () => {
      // gemini-pro: input=0.5/1M, output=1.5/1M
      const cost = calculateGoogleCost('gemini-pro', {}, 1000, 500);
      // Expected: (1000 * 0.5 + 500 * 1.5) / 1M = (500 + 750) / 1M = 0.00125
      expect(cost).toBeCloseTo(0.00125, 10);
    });

    it('should retain historical cost for retired gemini-2.0-flash', () => {
      // gemini-2.0-flash: input=0.1/1M, output=0.4/1M
      const cost = calculateGoogleCost('gemini-2.0-flash', {}, 10000, 5000);
      // Expected: (10000 * 0.1 + 5000 * 0.4) / 1M = (1000 + 2000) / 1M = 0.003
      expect(cost).toBeCloseTo(0.003, 10);
    });

    it('should calculate cost for gemini-2.5-flash model', () => {
      // gemini-2.5-flash: input=0.3/1M, output=2.5/1M
      const cost = calculateGoogleCost('gemini-2.5-flash', {}, 1000, 500);
      // Expected: (1000 * 0.3 + 500 * 2.5) / 1M = (300 + 1250) / 1M = 0.00155
      expect(cost).toBeCloseTo(0.00155, 10);
    });

    it('should apply tiered pricing for gemini-3.1-pro-preview when above threshold', () => {
      // gemini-3.1-pro-preview: base input=2.0/1M, output=12.0/1M
      // tiered (>200k): input=4.0/1M, output=18.0/1M
      const costBelowThreshold = calculateGoogleCost('gemini-3.1-pro-preview', {}, 100000, 50000);
      // Expected (below 200k): (100000 * 2.0 + 50000 * 12.0) / 1M = 0.8
      expect(costBelowThreshold).toBeCloseTo(0.8, 10);

      const costAboveThreshold = calculateGoogleCost('gemini-3.1-pro-preview', {}, 250000, 50000);
      // Expected (above 200k): (250000 * 4.0 + 50000 * 18.0) / 1M = 1.9
      expect(costAboveThreshold).toBeCloseTo(1.9, 10);
    });

    it('should apply tiered pricing for gemini-3.1-pro-preview-customtools when above threshold', () => {
      // gemini-3.1-pro-preview-customtools: base input=2.0/1M, output=12.0/1M
      // tiered (>200k): input=4.0/1M, output=18.0/1M
      const costBelowThreshold = calculateGoogleCost(
        'gemini-3.1-pro-preview-customtools',
        {},
        100000,
        50000,
      );
      expect(costBelowThreshold).toBeCloseTo(0.8, 10);

      const costAboveThreshold = calculateGoogleCost(
        'gemini-3.1-pro-preview-customtools',
        {},
        250000,
        50000,
      );
      expect(costAboveThreshold).toBeCloseTo(1.9, 10);
    });

    it('should preserve tiered pricing for gemini-3-pro-preview alias', () => {
      const cost = calculateGoogleCost('gemini-3-pro-preview', {}, 250000, 50000);
      expect(cost).toBeCloseTo(1.9, 10);
    });

    it('should retain historical cost for retired gemini-3.1-flash-lite-preview', () => {
      // gemini-3.1-flash-lite-preview: input=0.25/1M, output=1.5/1M
      const cost = calculateGoogleCost('gemini-3.1-flash-lite-preview', {}, 1000, 500);
      expect(cost).toBeCloseTo(0.001, 10);
    });

    it('should calculate cost for gemini-3.1-flash-lite (GA)', () => {
      // gemini-3.1-flash-lite: input=0.25/1M, output=1.5/1M
      const cost = calculateGoogleCost('gemini-3.1-flash-lite', {}, 1000, 500);
      expect(cost).toBeCloseTo(0.001, 10);
    });

    it.each([
      ['priority', 0.9],
      ['flex', 0.25],
    ] as const)(
      'should use the exact Gemini 3.1 Flash-Lite %s audio input price',
      (serviceTier, expectedCost) => {
        const cost = calculateGoogleCost(
          'gemini-3.1-flash-lite',
          { service_tier: serviceTier },
          1_000_000,
          0,
          false,
          1_000_000,
        );

        expect(cost).toBeCloseTo(expectedCost, 10);
      },
    );

    it.each([
      { vertex: false, region: 'global', expected: 0.08 },
      { vertex: true, region: 'global', expected: 0.075 },
      { vertex: true, region: 'us-central1', expected: 0.0825 },
    ])(
      'uses the hosting-specific Gemini 3.5 Flash Flex cache rate: %j',
      ({ vertex, region, expected }) => {
        expect(
          calculateGoogleCost(
            'gemini-3.5-flash',
            { region, service_tier: 'flex' },
            1_000_000,
            0,
            vertex,
            0,
            0,
            undefined,
            0,
            1_000_000,
          ),
        ).toBeCloseTo(expected, 12);
        expect(
          calculateGoogleCost(
            'gemini-3.5-flash',
            { region, service_tier: 'flex', cost: 0 },
            1_000_000,
            0,
            vertex,
            0,
            0,
            undefined,
            0,
            1_000_000,
          ),
        ).toBe(0);
      },
    );

    it('should calculate cost for gemini-3.5-flash', () => {
      // gemini-3.5-flash: input=1.5/1M, output=9.0/1M
      const cost = calculateGoogleCost('gemini-3.5-flash', {}, 1000, 500);
      // Expected: (1000 * 1.5 + 500 * 9.0) / 1M = (1500 + 4500) / 1M = 0.006
      expect(cost).toBeCloseTo(0.006, 10);
    });

    it.each([
      ['gemini-3.5-flash', false, 'standard', 0.00096],
      ['gemini-3.5-flash', false, 'priority', 0.001728],
      ['gemini-3.5-flash', false, 'flex', 0.000482],
      ['gemini-3.5-flash', true, 'flex', 0.00048],
      ['gemini-3.1-flash-lite', false, 'priority', 0.000576],
      ['gemini-3.1-flash-lite', false, 'flex', 0.00016],
      ['gemini-3.1-flash-lite', true, 'priority', 0.000576],
      ['gemini-3.1-flash-lite', true, 'flex', 0.00016],
    ] as const)(
      'matches published audio and cache rates for %s (Vertex: %s, tier: %s)',
      (modelName, isVertex, serviceTier, expectedCost) => {
        const cost = calculateGoogleCost(
          modelName,
          { service_tier: serviceTier },
          1000,
          0,
          isVertex,
          1000,
          0,
          0,
          0,
          400,
          400,
        );
        expect(cost).toBeCloseTo(expectedCost, 12);
      },
    );

    describe('Gemini Flash introductory pricing', () => {
      it.each(['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-flash-latest'])(
        'switches %s to standard rates when introductory pricing expires',
        (modelName) => {
          const now = vi.spyOn(Date, 'now');
          now.mockReturnValue(Date.UTC(2026, 11, 31, 23, 59, 59, 999));

          expect(calculateGoogleCost(modelName, {}, 1000, 500)).toBeCloseTo(0.002625, 10);

          now.mockReturnValue(Date.UTC(2027, 0, 1));

          expect(calculateGoogleCost(modelName, {}, 1000, 500)).toBeCloseTo(0.00525, 10);
        },
      );

      it('uses standard priority and cache rates after introductory pricing expires', () => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2027, 0, 1));

        const cost = calculateGoogleCost(
          'gemini-3.7-flash',
          { service_tier: 'priority' },
          1000,
          500,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          400,
        );

        expect(cost).toBeCloseTo((600 * 2.7 + 400 * 0.27 + 500 * 13.5) / 1e6, 12);
      });
    });

    describe('Gemini 4 Argon pricing', () => {
      it('switches to standard rates when introductory pricing expires', () => {
        const now = vi.spyOn(Date, 'now');
        now.mockReturnValue(Date.UTC(2026, 10, 30, 23, 59, 59, 999));

        expect(calculateGoogleCost('gemini-4-argon', {}, 1000, 500)).toBeCloseTo(0.007, 10);

        now.mockReturnValue(Date.UTC(2026, 11, 1));

        expect(calculateGoogleCost('gemini-4-argon', {}, 1000, 500)).toBeCloseTo(0.014, 10);
      });

      it.each([
        { period: 'during', now: Date.UTC(2026, 9, 14) },
        { period: 'after', now: Date.UTC(2026, 11, 1) },
      ])(
        'prices Cyber Permissive at Vertex standard rates $period the Argon discount',
        ({ now }) => {
          vi.spyOn(Date, 'now').mockReturnValue(now);

          expect(
            calculateGoogleCost(
              'gemini-4-argon-cyber-permissive',
              { region: 'global' },
              1000,
              500,
              true,
            ),
          ).toBeCloseTo(0.014, 10);
          expect(
            calculateGoogleCost(
              'gemini-4-argon-cyber-permissive',
              { region: 'us' },
              1000,
              500,
              true,
            ),
          ).toBeCloseTo(0.0154, 10);
          expect(
            calculateGoogleCost('gemini-4-argon-cyber-permissive', {}, 1000, 500, false),
          ).toBeUndefined();
        },
      );
    });

    it.each(['gemini-3.5-flash-lite', 'gemini-flash-lite-latest'])(
      'uses Gemini 3.5 Flash-Lite pricing for %s',
      (modelName) => {
        const cost = calculateGoogleCost(modelName, {}, 1000, 500);

        expect(cost).toBeCloseTo(0.00155, 10);
      },
    );

    it.each([
      { modelName: 'gemini-3.8-flash', input: 0.75, cacheRead: 0.075, output: 3.75 },
      { modelName: 'gemini-3.7-flash', input: 0.75, cacheRead: 0.075, output: 3.75 },
      { modelName: 'gemini-3.6-flash', input: 0.75, cacheRead: 0.075, output: 3.75 },
      { modelName: 'gemini-4-argon', input: 2, cacheRead: 0.1, output: 10 },
      { modelName: 'gemini-4-hydrogen', input: 1.5, cacheRead: 0.075, output: 7.5 },
    ])(
      'applies cached, priority, and flex pricing for $modelName',
      ({ modelName, input, cacheRead, output }) => {
        for (const [serviceTier, multiplier] of [
          [undefined, 1],
          ['priority', 1.8],
          ['flex', 0.5],
        ] as const) {
          const cost = calculateGoogleCost(
            modelName,
            serviceTier ? { service_tier: serviceTier } : {},
            1000,
            500,
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            400,
          );

          expect(cost).toBeCloseTo(
            ((600 * input + 400 * cacheRead + 500 * output) * multiplier) / 1e6,
            12,
          );
        }
      },
    );

    it('uses AI Studio Flash-Lite tier-specific cached token prices', () => {
      const priority = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { service_tier: 'priority' },
        1000,
        500,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        400,
      );
      const flex = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { service_tier: 'flex' },
        1000,
        500,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        400,
      );

      expect(priority).toBeCloseTo((600 * 0.54 + 400 * 0.05 + 500 * 4.5) / 1e6, 12);
      expect(flex).toBeCloseTo((600 * 0.15 + 400 * 0.02 + 500 * 1.25) / 1e6, 12);
    });

    it('uses Vertex Flash-Lite tier-specific cached token prices', () => {
      const priority = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'global', service_tier: 'priority' },
        1000,
        500,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        400,
      );
      const flex = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'global', service_tier: 'flex' },
        1000,
        500,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        400,
      );

      expect(priority).toBeCloseTo((600 * 0.54 + 400 * 0.054 + 500 * 4.5) / 1e6, 12);
      expect(flex).toBeCloseTo((600 * 0.15 + 400 * 0.015 + 500 * 1.25) / 1e6, 12);
    });

    it.each([
      { modelName: 'gemini-3.8-flash', region: 'global', expectedCost: 0.002625 },
      { modelName: 'gemini-3.8-flash', region: 'us', expectedCost: 0.0028875 },
      { modelName: 'gemini-3.8-flash', region: 'eu', expectedCost: 0.0028875 },
      { modelName: 'gemini-3.7-flash', region: 'us', expectedCost: 0.0028875 },
      { modelName: 'gemini-3.6-flash', region: 'eu', expectedCost: 0.0028875 },
      { modelName: 'gemini-3.5-flash-lite', region: 'us', expectedCost: 0.001705 },
      { modelName: 'gemini-3.5-flash-lite', region: 'eu', expectedCost: 0.001705 },
      { modelName: 'gemini-3.5-flash', region: 'us', expectedCost: 0.0066 },
      { modelName: 'gemini-3.5-flash', region: 'eu', expectedCost: 0.0066 },
      { modelName: 'gemini-4-argon', region: 'global', expectedCost: 0.007 },
      { modelName: 'gemini-4-argon', region: 'us', expectedCost: 0.0077 },
      { modelName: 'gemini-4-argon', region: 'eu', expectedCost: 0.0077 },
      { modelName: 'gemini-4-hydrogen', region: 'global', expectedCost: 0.00525 },
      { modelName: 'gemini-4-hydrogen', region: 'us', expectedCost: 0.005775 },
      { modelName: 'gemini-4-hydrogen', region: 'eu', expectedCost: 0.005775 },
    ])(
      'applies the Vertex regional premium to $modelName in the $region multi-region',
      ({ modelName, region, expectedCost }) => {
        const cost = calculateGoogleCost(modelName, { region }, 1000, 500, true);

        expect(cost).toBeCloseTo(expectedCost, 10);
      },
    );

    it.each([
      { date: Date.UTC(2026, 11, 31), expectedCost: 0.0025905 },
      { date: Date.UTC(2027, 0, 1), expectedCost: 0.005181 },
    ])(
      'combines Gemini 3.8 Flash regional and cached pricing at $date',
      ({ date, expectedCost }) => {
        vi.spyOn(Date, 'now').mockReturnValue(date);

        const cost = calculateGoogleCost(
          'gemini-3.8-flash',
          { region: 'eu' },
          1000,
          500,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          400,
        );

        expect(cost).toBeCloseTo(expectedCost, 12);
      },
    );

    it('applies the Vertex Gemini 3.5 Flash regional premium to cached tokens', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash',
        { region: 'us' },
        1000,
        500,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        400,
      );

      expect(cost).toBeCloseTo((600 * 1.65 + 400 * 0.165 + 500 * 9.9) / 1e6, 12);
    });

    it.each([
      { serviceTier: undefined, tierMultiplier: 1 },
      { serviceTier: 'priority', tierMultiplier: 1.8 },
    ])(
      'applies the Vertex Gemini 3.5 Flash regional premium to $serviceTier audio pricing',
      ({ serviceTier, tierMultiplier }) => {
        const cost = calculateGoogleCost(
          'gemini-3.5-flash',
          { region: 'eu', ...(serviceTier && { service_tier: serviceTier }) },
          1000,
          500,
          true,
          400,
          0,
          undefined,
          0,
          500,
          300,
        );

        expect(cost).toBeCloseTo(
          (tierMultiplier * (400 * 1.65 + 200 * 0.165 + 100 * 1.65 + 300 * 0.165 + 500 * 9.9)) /
            1e6,
          12,
        );
      },
    );

    it('preserves explicit audio price overrides in Vertex multi-regions', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash',
        { region: 'us', audioInputCost: 4 / 1e6 },
        1000,
        500,
        true,
        400,
      );

      expect(cost).toBeCloseTo((600 * 1.65 + 400 * 4 + 500 * 9.9) / 1e6, 12);
    });

    it('does not apply the Vertex Flash-Lite regional premium to explicit price overrides', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'us', inputCost: 5 / 1e6 },
        1000,
        500,
        true,
      );

      expect(cost).toBeCloseTo(0.006375, 10);
    });

    it('applies the Vertex regional premium to cached multimodal tokens once', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'eu', service_tier: 'priority' },
        1000,
        500,
        true,
        200,
        0,
        undefined,
        100,
        400,
        100,
        100,
      );

      expect(cost).toBeCloseTo((600 * 0.594 + 400 * 0.0594 + 500 * 4.95) / 1e6, 12);
    });

    it('should calculate cost for gemini-omni-flash-preview', () => {
      const cost = calculateGoogleCost('gemini-omni-flash-preview', {}, 1000, 500);
      expect(cost).toBeCloseTo(0.006, 10);
    });

    it('should use the video-output rate for gemini-omni-flash-preview', () => {
      const cost = calculateGoogleCost(
        'gemini-omni-flash-preview',
        {},
        1_000,
        600,
        false,
        undefined,
        undefined,
        500,
      );
      expect(cost).toBeCloseTo((1_000 * 1.5 + 100 * 9 + 500 * 17.5) / 1e6, 12);
    });

    it('should calculate cost for gemini-3.1-flash-live-preview', () => {
      const cost = calculateGoogleCost('gemini-3.1-flash-live-preview', {}, 1000, 500);
      expect(cost).toBeCloseTo(0.003, 10);
    });

    it.each([
      'gemini-3.8-live',
      'gemini-3.8-live-extended-thinking',
      'gemini-3.1-flash-live-preview',
    ])('should calculate mixed text and audio cost for %s', (modelName) => {
      const cost = calculateGoogleCost(modelName, {}, 1_000, 500, false, 200, 100);
      expect(cost).toBeCloseTo((800 * 0.75 + 200 * 3 + 400 * 4.5 + 100 * 12) / 1e6, 12);
    });

    it.each([
      ['gemini-live-2.5-flash-native-audio', 0.5, 2.0, 3.0, 12.0],
      ['gemini-live-2.5-flash-preview-native-audio-09-2025', 0.3, 2.0, 3.0, 12.0],
      ['gemini-2.5-flash-native-audio-latest', 0.5, 2.0, 3.0, 12.0],
      ['gemini-2.5-flash-native-audio-preview-09-2025', 0.3, 2.5, 1.0, 2.5],
      ['gemini-2.5-flash-native-audio-preview-12-2025', 0.5, 2.0, 3.0, 12.0],
    ])(
      'should calculate mixed text and audio cost for %s',
      (id, input, output, audioInput, audioOutput) => {
        expect(calculateGoogleCost(id, {}, 1_000, 500, false, 200, 100)).toBeCloseTo(
          (800 * input + 200 * audioInput + 400 * output + 100 * audioOutput) / 1e6,
          12,
        );
      },
    );

    it('should apply the Gemini Live cached-input rate across cached modalities', () => {
      const cost = calculateGoogleCost(
        'gemini-live-2.5-flash-preview-native-audio-09-2025',
        {},
        1_000,
        500,
        false,
        400,
        500,
        undefined,
        0,
        500,
        300,
      );

      expect(cost).toBeCloseTo((400 * 0.3 + 500 * 0.075 + 100 * 3 + 500 * 12) / 1e6, 12);
    });

    it.each(['gemini-3.5-flash'])(
      'should apply cached, audio, and priority pricing for %s',
      (modelId) => {
        const cost = calculateGoogleCost(
          modelId,
          { passthrough: { service_tier: 'priority' } },
          1_000,
          500,
          false,
          400,
          0,
          undefined,
          0,
          500,
          300,
        );

        expect(cost).toBeCloseTo(
          (1.8 * (400 * 1.5 + 200 * 0.15 + 100 * 1.5 + 300 * 0.15 + 500 * 9)) / 1e6,
          12,
        );
      },
    );

    it.each([
      ['gemini-3.6-flash', 'priority', 0.75, 3.75, 1.8, 0.135],
      ['gemini-3.6-flash', 'flex', 0.75, 3.75, 0.5, 0.0375],
      ['gemini-3.5-flash-lite', 'priority', 0.3, 2.5, 1.8, 0.05],
      ['gemini-3.5-flash-lite', 'flex', 0.3, 2.5, 0.5, 0.02],
    ])(
      'should apply AI Studio cached multimodal pricing for %s at %s tier',
      (modelId, serviceTier, input, output, multiplier, cachedInput) => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 8));
        const cost = calculateGoogleCost(
          modelId,
          { passthrough: { service_tier: serviceTier } },
          1_000,
          500,
          false,
          400,
          0,
          undefined,
          0,
          500,
          300,
        );

        expect(cost).toBeCloseTo(
          (multiplier * (500 * input + 500 * output) + 500 * cachedInput) / 1e6,
          12,
        );
      },
    );

    it.each([
      ['priority', 1.8, 0.054],
      ['flex', 0.5, 0.015],
    ])(
      'should keep Vertex Flash-Lite cached pricing at the %s tier',
      (serviceTier, multiplier, cachedInput) => {
        const cost = calculateGoogleCost(
          'gemini-3.5-flash-lite',
          { region: 'global', service_tier: serviceTier } as any,
          1_000,
          500,
          true,
          400,
          0,
          undefined,
          0,
          500,
          300,
        );

        expect(cost).toBeCloseTo(
          (multiplier * (500 * 0.3 + 500 * 2.5) + 500 * cachedInput) / 1e6,
          12,
        );
      },
    );

    it.each([
      ['global', 0.00155],
      ['us', 0.001705],
      ['eu', 0.001705],
      ['us-central1', 0.001705],
      ['europe-west1', 0.001705],
    ])(
      'uses the Gemini 3.5 Flash-Lite catalog rate for the effective Vertex endpoint: %s',
      (region, expectedCost) => {
        const cost = calculateGoogleCost(
          'gemini-3.5-flash-lite',
          { region } as any,
          1_000,
          500,
          true,
        );

        expect(cost).toBeCloseTo(expectedCost, 12);
      },
    );

    it('should not stack the Gemini Vertex regional premium on a cost override', () => {
      const regionalCost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'us', cost: 1 / 1e6 } as any,
        1_000,
        500,
        true,
      );

      expect(regionalCost).toBeCloseTo(0.0015, 12);
    });

    it('should apply the Vertex regional premium only to non-overridden input and output rates', () => {
      const inputOverrideCost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'us', inputCost: 2 / 1e6 } as any,
        1_000,
        500,
        true,
      );
      const outputOverrideCost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { region: 'us', outputCost: 4 / 1e6 } as any,
        1_000,
        500,
        true,
      );

      expect(inputOverrideCost).toBeCloseTo(0.003375, 12);
      expect(outputOverrideCost).toBeCloseTo(0.00233, 12);
    });

    it('should not apply the Vertex regional premium to overridden modality rates', () => {
      const regionalCost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        {
          region: 'us',
          audioInputCost: 2 / 1e6,
          audioOutputCost: 3 / 1e6,
          imageInputCost: 4 / 1e6,
          videoOutputCost: 5 / 1e6,
        } as any,
        1_000,
        500,
        true,
        200,
        100,
        150,
        300,
      );

      expect(regionalCost).toBeCloseTo(0.0035025, 12);
    });

    it.each(['gemini-3.1-pro-preview', 'gemini-pro-latest'])(
      'should apply long-context cached and priority pricing for %s',
      (modelId) => {
        const cost = calculateGoogleCost(
          modelId,
          { service_tier: 'priority' } as any,
          250_001,
          1_000,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          1_000,
        );

        expect(cost).toBeCloseTo((1.8 * (249_001 * 4 + 1_000 * 0.4 + 1_000 * 18)) / 1e6, 12);
      },
    );

    it('should apply standard and long-context priority pricing for Gemini 3.1 Pro custom tools', () => {
      const standardCost = calculateGoogleCost(
        'gemini-3.1-pro-preview-customtools',
        { passthrough: { serviceTier: 'priority' } },
        1_000,
        100,
      );
      const longContextCost = calculateGoogleCost(
        'gemini-3.1-pro-preview-customtools',
        { passthrough: { service_tier: 'priority' } },
        250_001,
        1_000,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000,
      );

      expect(standardCost).toBeCloseTo((1.8 * (1_000 * 2 + 100 * 12)) / 1e6, 12);
      expect(longContextCost).toBeCloseTo(
        (1.8 * (249_001 * 4 + 1_000 * 0.4 + 1_000 * 18)) / 1e6,
        12,
      );
    });

    it.each(['gemini-3.1-flash-lite'])(
      'should apply the published %s audio-input rate at priority tier',
      (modelId) => {
        const cost = calculateGoogleCost(
          modelId,
          { service_tier: 'priority' },
          1_000,
          100,
          false,
          200,
          0,
          undefined,
          0,
          500,
          100,
        );

        expect(cost).toBeCloseTo(
          (400 * 0.45 + 400 * 0.045 + 100 * 0.9 + 100 * 0.09 + 100 * 2.7) / 1e6,
          12,
        );
      },
    );

    it.each(['gemini-3.1-flash-lite'])(
      'should apply %s flex pricing with passthrough precedence',
      (modelId) => {
        const flexCost = calculateGoogleCost(
          modelId,
          { service_tier: 'priority', passthrough: { service_tier: 'flex' } },
          1_000_000,
          100_000,
          false,
          200_000,
          0,
          undefined,
          0,
          500_000,
          100_000,
        );

        expect(flexCost).toBeCloseTo(
          (400_000 * 0.125 + 400_000 * 0.0125 + 100_000 * 0.25 + 100_000 * 0.025 + 100_000 * 0.75) /
            1e6,
          12,
        );
      },
    );

    it.each([
      ['gemini-3.5-flash', 1.5, 0.15, 0.15, 1.5, 9],
      ['gemini-3.1-flash-lite', 0.25, 0.025, 0.05, 0.5, 1.5],
      ['gemini-flash-latest', 0.75, 0.075, 0.075, 0.75, 3.75],
      ['gemini-flash-lite-latest', 0.3, 0.03, 0.03, 0.3, 2.5],
      ['gemini-2.0-flash-001', 0.1, 0.025, 0.175, 0.7, 0.4],
    ])(
      'uses AI Studio cached and audio rates for %s',
      (id, input, cached, cachedAudio, audioInput, output) => {
        expect(
          calculateGoogleCost(id, {}, 1_000, 100, false, 200, 0, undefined, 0, 400, 100),
        ).toBeCloseTo(
          (500 * input + 300 * cached + 100 * audioInput + 100 * cachedAudio + 100 * output) / 1e6,
          12,
        );
      },
    );

    it.each([
      ['gemini-2.5-flash', 0.1],
      ['gemini-2.5-flash-lite', 0.03],
      ['gemini-3-flash-preview', 0.1],
      ['gemini-3.1-flash-lite', 0.05],
      ['gemini-2.0-flash-001', 0.175],
    ])('uses the published cached-audio rate for %s', (id, cachedAudio) => {
      expect(
        calculateGoogleCost(
          id,
          {},
          1_000_000,
          0,
          false,
          1_000_000,
          0,
          undefined,
          0,
          1_000_000,
          1_000_000,
        ),
      ).toBeCloseTo(cachedAudio, 12);
    });

    it.each([
      ['gemini-3.1-flash-tts-preview', 1, 20],
      ['gemini-2.5-pro-preview-tts', 1, 20],
      ['gemini-2.5-flash-preview-tts', 0.5, 10],
    ])('prices %s using the published TTS rates without context tiering', (id, input, output) => {
      expect(calculateGoogleCost(id, {}, 1_000, 100, false, 0, 100)).toBeCloseTo(
        (1_000 * input + 100 * output) / 1e6,
        12,
      );
      expect(calculateGoogleCost(id, {}, 250_001, 1_000, false, 0, 1_000)).toBeCloseTo(
        (250_001 * input + 1_000 * output) / 1e6,
        12,
      );
    });

    it.each([
      ['gemini-3.8-flash-tts', 18],
      ['gemini-3.8-flash-lite-tts', 12],
    ])('prices %s with scheduled introductory rates and inference tiers', (id, audioRate) => {
      vi.useFakeTimers();
      try {
        for (const [date, discount] of [
          ['2026-12-31T23:59:59Z', 0.5],
          ['2027-01-01T00:00:00Z', 1],
        ] as const) {
          vi.setSystemTime(new Date(date));
          for (const [service_tier, multiplier] of [
            ['standard', 1],
            ['flex', 0.5],
            ['priority', 1.8],
          ] as const) {
            expect(
              calculateGoogleCost(String(id), { service_tier }, 1000, 250, false, 0, 250),
            ).toBeCloseTo(((1000 + 250 * Number(audioRate)) / 1e6) * discount * multiplier, 12);
          }
          expect(calculateGoogleCost(String(id), {}, 1000, 250, true, 0, 250)).toBeCloseTo(
            ((1000 + 250 * Number(audioRate)) / 1e6) * discount,
            12,
          );
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('should forward standard Gemini usage metadata into modality-aware billing', () => {
      const cost = calculateGoogleCostFromUsage(
        'gemini-3.5-flash',
        { passthrough: { service_tier: 'priority' } },
        1_000,
        500,
        false,
        {
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 600 },
            { modality: 'AUDIO', tokenCount: 400 },
          ],
          cacheTokensDetails: [
            { modality: 'TEXT', tokenCount: 200 },
            { modality: 'AUDIO', tokenCount: 300 },
          ],
          cachedContentTokenCount: 500,
          candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 500 }],
        },
      );

      expect(cost).toBeCloseTo(
        (1.8 * (400 * 1.5 + 200 * 0.15 + 100 * 1.5 + 300 * 0.15 + 500 * 9)) / 1e6,
        12,
      );
    });

    it('uses the actual response tier instead of the requested priority tier', () => {
      const cost = calculateGoogleCostFromUsage(
        'gemini-3.5-flash-lite',
        { service_tier: 'priority' },
        1_000,
        100,
        true,
        { serviceTier: 'SERVICE_TIER_STANDARD' },
      );

      expect(cost).toBeCloseTo(0.00055, 12);
    });

    it('prefers the actual response header tier over usage metadata', () => {
      const cost = calculateGoogleCostFromUsage(
        'gemini-3.5-flash-lite',
        { service_tier: 'priority' },
        1_000,
        100,
        true,
        { serviceTier: 'SERVICE_TIER_PRIORITY' },
        'standard',
      );

      expect(cost).toBeCloseTo(0.00055, 12);
    });

    it.each([
      [true, 'global', 'eu', 0.0825],
      [true, 'eu', 'global', 0.075],
      [false, 'global', 'eu', 0.08],
    ] as const)(
      'keeps effective region %s/%s/%s separate from a defensive actual-Flex mismatch',
      (vertexai, configuredRegion, effectiveRegion, expected) => {
        const config = { region: configuredRegion, service_tier: 'priority' };
        expect(
          calculateGoogleCostFromUsage(
            'gemini-3.5-flash',
            config,
            1_000_000,
            0,
            vertexai,
            { cachedContentTokenCount: 1_000_000, serviceTier: 'SERVICE_TIER_PRIORITY' },
            'SERVICE_TIER_FLEX',
            effectiveRegion,
          ),
        ).toBeCloseTo(expected, 12);
        expect(
          calculateGoogleCost(
            'gemini-3.5-flash',
            config,
            1_000_000,
            0,
            vertexai,
            undefined,
            undefined,
            undefined,
            undefined,
            1_000_000,
            undefined,
            undefined,
            'flex',
            effectiveRegion,
          ),
        ).toBeCloseTo(expected, 12);
      },
    );

    it('should infer cached Gemini audio and image tokens without cache modality details', () => {
      const model = 'gemini-live-2.5-flash-preview-native-audio-09-2025';
      const calculateCachedCost = (modality: 'AUDIO' | 'IMAGE') =>
        calculateGoogleCostFromUsage(model, {}, 1_000, 0, false, {
          promptTokensDetails: [{ modality, tokenCount: 1_000 }],
          cachedContentTokenCount: 1_000,
        });

      expect(calculateCachedCost('AUDIO')).toBeCloseTo((1_000 * 0.075) / 1e6, 12);
      expect(calculateCachedCost('IMAGE')).toBeCloseTo((1_000 * 0.075) / 1e6, 12);

      const calculateMixedCachedCost = (modality: 'AUDIO' | 'IMAGE') =>
        calculateGoogleCostFromUsage(model, {}, 1_000, 0, false, {
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 200 },
            { modality, tokenCount: 800 },
          ],
          cachedContentTokenCount: 500,
        });
      expect(calculateMixedCachedCost('AUDIO')).toBeCloseTo(
        (200 * 0.075 + 500 * 3 + 300 * 0.075) / 1e6,
        12,
      );
      expect(calculateMixedCachedCost('IMAGE')).toBeCloseTo(
        (200 * 0.075 + 500 * 0.3 + 300 * 0.075) / 1e6,
        12,
      );
    });

    it('should use the image-input rate for gemini-3.1-flash-live-preview', () => {
      const cost = calculateGoogleCost(
        'gemini-3.1-flash-live-preview',
        {},
        1_000,
        0,
        false,
        0,
        0,
        undefined,
        1_000,
      );
      expect(cost).toBeCloseTo(1_000 / 1e6, 12);
    });

    it('should not apply long-context tiered pricing to gemini-3.5-flash', () => {
      // gemini-3.5-flash is flat-rate: prompts above 200k tokens bill at the
      // standard rate (unlike the tiered gemini-3.1-pro-preview).
      const cost = calculateGoogleCost('gemini-3.5-flash', {}, 250000, 50000);
      // Expected: (250000 * 1.5 + 50000 * 9.0) / 1M = (375000 + 450000) / 1M = 0.825
      expect(cost).toBeCloseTo(0.825, 10);
    });

    it('should calculate cost for gemini-embedding-2', () => {
      // gemini-embedding-2: input=0.2/1M, output=0
      const cost = calculateGoogleCost('gemini-embedding-2', {}, 10000, 0);
      // Expected: (10000 * 0.2) / 1M = 0.002
      expect(cost).toBeCloseTo(0.002, 10);
    });

    it.each(['embedding-2-preview', 'gemini-embedding-2-preview'])(
      'should calculate historical preview cost for %s',
      (model) => {
        const cost = calculateGoogleCost(model, {}, 10000, 0);
        expect(cost).toBeCloseTo(0.002, 10);
      },
    );

    it('should apply resolved-model tiered pricing for the gemini-pro-latest alias', () => {
      const costBelowThreshold = calculateGoogleCost('gemini-pro-latest', {}, 100000, 50000);
      expect(costBelowThreshold).toBeCloseTo(0.8, 10);

      const costAboveThreshold = calculateGoogleCost('gemini-pro-latest', {}, 250000, 50000);
      expect(costAboveThreshold).toBeCloseTo(1.9, 10);
    });

    it('should apply tiered pricing for gemini-2.5-pro when above threshold', () => {
      // gemini-2.5-pro: base input=1.25/1M, output=10.0/1M
      // tiered (>200k): input=2.5/1M, output=15.0/1M
      const costBelowThreshold = calculateGoogleCost('gemini-2.5-pro', {}, 100000, 50000);
      // Expected (below 200k): (100000 * 1.25 + 50000 * 10.0) / 1M = 0.625
      expect(costBelowThreshold).toBeCloseTo(0.625, 10);

      const costAboveThreshold = calculateGoogleCost('gemini-2.5-pro', {}, 250000, 50000);
      // Expected (above 200k): (250000 * 2.5 + 50000 * 15.0) / 1M = 1.375
      expect(costAboveThreshold).toBeCloseTo(1.375, 10);
    });

    it('should apply tiered pricing for gemini-1.5-pro when above threshold', () => {
      // gemini-1.5-pro: base input=1.25/1M, output=5.0/1M
      // tiered (>128k): input=2.5/1M, output=10.0/1M
      const costBelowThreshold = calculateGoogleCost('gemini-1.5-pro', {}, 100000, 50000);
      // Expected (below 128k): (100000 * 1.25 + 50000 * 5.0) / 1M = 0.375
      expect(costBelowThreshold).toBeCloseTo(0.375, 10);

      const costAboveThreshold = calculateGoogleCost('gemini-1.5-pro', {}, 150000, 50000);
      // Expected (above 128k): (150000 * 2.5 + 50000 * 10.0) / 1M = 0.875
      expect(costAboveThreshold).toBeCloseTo(0.875, 10);
    });

    it('should apply tiered pricing for gemini-1.5-flash when above threshold', () => {
      // gemini-1.5-flash: base input=0.075/1M, output=0.3/1M
      // tiered (>128k): input=0.15/1M, output=0.6/1M
      const costBelowThreshold = calculateGoogleCost('gemini-1.5-flash', {}, 100000, 50000);
      // Expected (below 128k): (100000 * 0.075 + 50000 * 0.3) / 1M = 0.0225
      expect(costBelowThreshold).toBeCloseTo(0.0225, 10);

      const costAboveThreshold = calculateGoogleCost('gemini-1.5-flash', {}, 150000, 50000);
      // Expected (above 128k): (150000 * 0.15 + 50000 * 0.6) / 1M = 0.0525
      expect(costAboveThreshold).toBeCloseTo(0.0525, 10);
    });

    it('should apply tiered pricing for gemini-1.5-flash-8b when above threshold', () => {
      // gemini-1.5-flash-8b: base input=0.0375/1M, output=0.15/1M
      // tiered (>128k): input=0.075/1M, output=0.3/1M
      const costBelowThreshold = calculateGoogleCost('gemini-1.5-flash-8b', {}, 100000, 50000);
      // Expected (below 128k): (100000 * 0.0375 + 50000 * 0.15) / 1M = 0.01125
      expect(costBelowThreshold).toBeCloseTo(0.01125, 10);

      const costAboveThreshold = calculateGoogleCost('gemini-1.5-flash-8b', {}, 150000, 50000);
      // Expected (above 128k): (150000 * 0.075 + 50000 * 0.3) / 1M = 0.02625
      expect(costAboveThreshold).toBeCloseTo(0.02625, 10);
    });

    it('should calculate cost for gemini-embedding-001', () => {
      // gemini-embedding-001: input=0.15/1M, output=0
      const cost = calculateGoogleCost('gemini-embedding-001', {}, 10000, 0);
      // Expected: (10000 * 0.15 + 0 * 0) / 1M = 0.0015
      expect(cost).toBeCloseTo(0.0015, 10);
    });

    it('should calculate modality-aware cost for gemini-robotics-er-1.6-preview', () => {
      // Robotics ER 1.6: audio input=$2/1M, output=$5/1M.
      const cost = calculateGoogleCost(
        'gemini-robotics-er-1.6-preview',
        {},
        1_000,
        500,
        false,
        1_000,
      );
      expect(cost).toBeCloseTo(0.0045, 10);
    });

    it.each(['gemini-robotics-er-2-preview', 'gemini-robotics-er-2-streaming-preview'])(
      'should calculate published Robotics ER 2 pricing for %s',
      (model) => {
        expect(calculateGoogleCost(model, {}, 1_000, 500)).toBeCloseTo(0.007, 10);
      },
    );

    it('should calculate cached-input pricing for gemini-robotics-er-2-preview', () => {
      const cost = calculateGoogleCost(
        'gemini-robotics-er-2-preview',
        {},
        1_000,
        0,
        false,
        0,
        0,
        undefined,
        0,
        1_000,
      );
      expect(cost).toBeCloseTo(0.0002, 10);
    });

    it('should calculate audio pricing for gemini-3.5-live-translate-preview', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-live-translate-preview',
        {},
        1_000,
        500,
        false,
        1_000,
        500,
      );
      expect(cost).toBeCloseTo(0.014, 10);
    });

    it('should calculate resolved-model cost for gemini-flash-latest', () => {
      const cost = calculateGoogleCost('gemini-flash-latest', {}, 1000, 500);
      expect(cost).toBeCloseTo(0.002625, 10);
    });

    it('should calculate resolved-model cost for gemini-flash-lite-latest', () => {
      // gemini-flash-lite-latest serves gemini-3.5-flash-lite: input=0.3/1M, output=2.5/1M
      const cost = calculateGoogleCost('gemini-flash-lite-latest', {}, 1000, 500);
      expect(cost).toBeCloseTo(0.00155, 10);
    });

    // Keep the fallback alias estimates aligned with the current model catalog.
    it.each([
      ['gemini-flash-latest', 'gemini-3.8-flash'],
      ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite'],
      ['gemini-pro-latest', 'gemini-3.1-pro-preview'],
    ])('should price the %s alias exactly like %s', (alias, resolvedModel) => {
      const aliasEntry = GOOGLE_MODELS.find((model) => model.id === alias);
      const resolvedEntry = GOOGLE_MODELS.find((model) => model.id === resolvedModel);

      expect(aliasEntry, `${alias} must be in the catalog`).toBeDefined();
      expect(resolvedEntry, `${resolvedModel} must be in the catalog`).toBeDefined();
      expect({ ...aliasEntry, id: resolvedModel }).toEqual(resolvedEntry);
    });

    it('should return undefined for shutdown models without retained historical pricing', () => {
      // These shutdown Google model IDs have no retained pricing. Other retired IDs intentionally
      // remain in GOOGLE_MODELS so saved evaluations can still be scored.
      // Keep this list aligned with Google's model lifecycle/deprecation documentation.
      const shutdownModels = [
        'gemini-2.5-pro-preview-05-06',
        'gemini-2.5-pro-preview-06-05',
        'gemini-2.5-flash-preview-05-20',
        'gemini-2.5-flash-preview-09-2025',
        'gemini-2.5-flash-lite-preview-09-2025',
        'gemini-2.5-flash-lite-preview-06-17',
        'gemini-2.0-pro',
        'gemini-2.0-flash-exp',
        'gemini-2.0-flash-thinking-exp',
        'gemini-2.0-flash-lite-preview-02-05',
        'gemini-robotics-er-1.5-preview',
      ];
      const catalogModelIds = GOOGLE_MODELS.map((model) => model.id);

      for (const model of shutdownModels) {
        expect(catalogModelIds).not.toContain(model);
        expect(calculateGoogleCost(model, {}, 1000, 500)).toBeUndefined();
      }
    });

    it('should return undefined for models without pricing data', () => {
      // Legacy PaLM models don't have pricing
      expect(calculateGoogleCost('chat-bison', {}, 100, 50)).toBeUndefined();
      expect(calculateGoogleCost('gemma', {}, 100, 50)).toBeUndefined();
    });

    it('should respect custom cost override in config', () => {
      // When config.cost is set, it should override default pricing
      const config = { cost: 0.001 }; // $1 per 1000 tokens
      const cost = calculateGoogleCost('gemini-pro', config, 1000, 500);
      // Expected: (1000 + 500) * 0.001 = 1.5
      expect(cost).toBeCloseTo(1.5, 10);
    });

    it('should respect separate custom input and output cost overrides in config', () => {
      const config = { inputCost: 0.001, outputCost: 0.003 };
      const cost = calculateGoogleCost('gemini-pro', config, 1000, 500);
      expect(cost).toBeCloseTo(2.5, 10);
    });

    it('should prefer separate custom costs over custom cost', () => {
      const config = { cost: 0.02, inputCost: 0.001, outputCost: 0.003 };
      const cost = calculateGoogleCost('gemini-pro', config, 1000, 500);
      expect(cost).toBeCloseTo(2.5, 10);
    });

    it('should apply generic and modality-specific cost overrides to multimodal tokens', () => {
      expect(
        calculateGoogleCost(
          'gemini-2.5-flash',
          { cost: 0.01 },
          200,
          300,
          false,
          100,
          100,
          100,
          100,
        ),
      ).toBeCloseTo(5, 10);
      expect(
        calculateGoogleCost(
          'gemini-2.5-flash',
          { inputCost: 0.02, outputCost: 0.03 },
          200,
          300,
          false,
          100,
          100,
          100,
          100,
        ),
      ).toBeCloseTo(13, 10);
      expect(
        calculateGoogleCost(
          'gemini-2.5-flash',
          {
            inputCost: 0.02,
            outputCost: 0.03,
            audioInputCost: 0.04,
            audioOutputCost: 0.05,
            imageInputCost: 0.06,
            videoOutputCost: 0.07,
          },
          200,
          300,
          false,
          100,
          100,
          100,
          100,
        ),
      ).toBeCloseTo(25, 10);
      expect(
        calculateGoogleCost(
          'gemini-2.5-flash',
          { inputCost: 0.02 },
          200,
          0,
          false,
          100,
          0,
          0,
          100,
          200,
          100,
          100,
        ),
      ).toBeCloseTo(4, 10);
    });

    it.each(['priority', 'flex'])(
      'preserves positive price overrides at the %s tier',
      (service_tier) => {
        const config = {
          service_tier,
          region: 'eu',
          inputCost: 0.02,
          outputCost: 0.03,
          audioInputCost: 0.04,
          audioOutputCost: 0.05,
          imageInputCost: 0.06,
          videoOutputCost: 0.07,
        };
        expect(
          calculateGoogleCost(
            'gemini-3.6-flash',
            config,
            300,
            300,
            true,
            100,
            100,
            100,
            100,
            150,
            50,
            50,
          ),
        ).toBeCloseTo(27, 10);
        expect(
          calculateGoogleCost(
            'gemini-3.6-flash',
            { service_tier, cost: 0.01 },
            300,
            300,
            false,
            100,
            100,
            100,
            100,
            150,
            50,
            50,
          ),
        ).toBeCloseTo(6, 10);
      },
    );

    it.each([
      ['priority', 0.045, 0.9, 0.09],
      ['flex', 0.0125, 0.25, 0.025],
    ] as const)(
      'keeps partial positive and zero overrides while pricing cached audio at %s',
      (service_tier, cachedTextRate, audioRate, cachedAudioRate) => {
        const cost = calculateGoogleCost(
          'gemini-3.1-flash-lite',
          { service_tier, imageInputCost: 0, outputCost: 2 / 1e6 },
          1_000_000,
          100_000,
          false,
          400_000,
          0,
          0,
          200_000,
          700_000,
          200_000,
          100_000,
        );

        expect(cost).toBeCloseTo(
          0.4 * cachedTextRate + 0.2 * audioRate + 0.2 * cachedAudioRate + 0.2,
          12,
        );
      },
    );

    it('should respect separate custom costs for tiered pricing', () => {
      const config = { inputCost: 0.001, outputCost: 0.003 };
      const cost = calculateGoogleCost('gemini-2.5-pro', config, 250000, 50000);
      expect(cost).toBeCloseTo(400, 10);
    });

    it('should use Vertex-specific pricing for gemini-2.0-flash in Vertex mode', () => {
      // AI Studio: input=0.1/1M, output=0.4/1M
      // Vertex AI: input=0.15/1M, output=0.6/1M
      const aiStudioCost = calculateGoogleCost('gemini-2.0-flash', {}, 10000, 5000);
      const vertexCost = calculateGoogleCost('gemini-2.0-flash', {}, 10000, 5000, true);
      // AI Studio: (10000 * 0.1 + 5000 * 0.4) / 1M = 0.003
      expect(aiStudioCost).toBeCloseTo(0.003, 10);
      // Vertex: (10000 * 0.15 + 5000 * 0.6) / 1M = 0.0045
      expect(vertexCost).toBeCloseTo(0.0045, 10);
    });

    it('should respect separate custom costs for Vertex-specific pricing', () => {
      const config = { inputCost: 0.001, outputCost: 0.003 };
      const cost = calculateGoogleCost('gemini-2.0-flash', config, 10000, 5000, true);
      expect(cost).toBeCloseTo(25, 10);
    });

    it('should use standard pricing for models without Vertex-specific pricing in Vertex mode', () => {
      // gemini-2.5-flash has no vertexCost, so Vertex mode uses the same price
      const aiStudioCost = calculateGoogleCost('gemini-2.5-flash', {}, 1000, 500);
      const vertexCost = calculateGoogleCost('gemini-2.5-flash', {}, 1000, 500, true);
      expect(vertexCost).toBeCloseTo(aiStudioCost!, 10);
    });

    it('should use current Gemini 3.5 Flash audio and Flex prices', () => {
      const standardAudioCost = calculateGoogleCost(
        'gemini-3.5-flash',
        {},
        1_000_000,
        0,
        false,
        1_000_000,
      );
      const flexCachedCost = calculateGoogleCost(
        'gemini-3.5-flash',
        { service_tier: 'flex' },
        1_000_000,
        1_000_000,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000_000,
      );

      expect(standardAudioCost).toBeCloseTo(1.5, 10);
      expect(flexCachedCost).toBeCloseTo(0.08 + 4.5, 10);
    });

    it.each([
      ['gemini-3.5-flash', 1.5 + 9],
      ['gemini-3.1-flash-lite', 0.25 + 1.5],
    ])('should apply the Vertex non-global premium for %s', (modelId, globalPrice) => {
      const globalCost = calculateGoogleCost(
        modelId,
        { region: 'global' },
        1_000_000,
        1_000_000,
        true,
      );
      const regionalCost = calculateGoogleCost(
        modelId,
        { region: 'us' },
        1_000_000,
        1_000_000,
        true,
      );

      expect(globalCost).toBeCloseTo(globalPrice, 10);
      expect(regionalCost).toBeCloseTo(globalPrice * 1.1, 10);
    });

    it('should use the exact non-global Vertex Flex cache price for Gemini 3.5 Flash', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash',
        { region: 'us', service_tier: 'flex' },
        1_000_000,
        1_000_000,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000_000,
      );

      expect(cost).toBeCloseTo(0.0825 + 4.95, 10);
    });

    it.each([
      ['gemini-3.1-pro-preview', 100_000, 100_000, 10_000, 0.692],
      ['gemini-3-flash-preview', 1_000_000, 1_000_000, 0, 1.75],
    ])(
      'should apply current Flex pricing for %s',
      (modelId, promptTokens, completionTokens, cachedPromptTokens, expected) => {
        const cost = calculateGoogleCost(
          modelId,
          { service_tier: 'flex' },
          promptTokens,
          completionTokens,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          cachedPromptTokens,
        );

        expect(cost).toBeCloseTo(expected, 10);
      },
    );

    it('should apply exact flex and priority cache pricing for gemini-3.5-flash-lite', () => {
      const flexCost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { service_tier: 'flex' },
        1_000_000,
        1_000_000,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000_000,
      );
      const priorityCost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { service_tier: 'priority' },
        1_000_000,
        1_000_000,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000_000,
      );

      expect(flexCost).toBeCloseTo(0.02 + 1.25, 10);
      expect(priorityCost).toBeCloseTo(0.05 + 4.5, 10);
    });

    it.each([
      ['global', 'flex', 0.015 + 1.25],
      ['global', 'priority', 0.054 + 4.5],
      ['us-central1', 'flex', (0.015 + 1.25) * 1.1],
      ['us-central1', 'priority', (0.054 + 4.5) * 1.1],
    ])(
      'should apply Vertex %s endpoint pricing for gemini-3.5-flash-lite %s',
      (region, serviceTier, expected) => {
        const cost = calculateGoogleCost(
          'gemini-3.5-flash-lite',
          { region, service_tier: serviceTier },
          1_000_000,
          1_000_000,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          1_000_000,
        );

        expect(cost).toBeCloseTo(expected, 10);
      },
    );

    it('should apply the Vertex premium from the resolved endpoint region', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { service_tier: 'flex' },
        1_000_000,
        1_000_000,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000_000,
        undefined,
        undefined,
        undefined,
        'us-central1',
      );

      expect(cost).toBeCloseTo((0.015 + 1.25) * 1.1, 10);
    });

    it('should not apply the Vertex regional premium to explicit cost overrides', () => {
      const cost = calculateGoogleCost(
        'gemini-3.5-flash-lite',
        { cost: 0.01, region: 'us-central1' },
        100,
        100,
        true,
      );

      expect(cost).toBeCloseTo(2, 10);
    });

    it.each(['gemini-3.1-flash-lite'])(
      'should use the official %s audio-input rate at priority tier',
      (modelId) => {
        const cost = calculateGoogleCost(
          modelId,
          { service_tier: 'priority' },
          1_000,
          100,
          false,
          200,
          0,
          undefined,
          0,
          500,
          100,
        );

        expect(cost).toBeCloseTo(
          (400 * 0.45 + 400 * 0.045 + 100 * 0.9 + 100 * 0.09 + 100 * 2.7) / 1e6,
          12,
        );
      },
    );
  });

  describe('normalizeSafetySettings', () => {
    it('should return undefined when given undefined', () => {
      expect(normalizeSafetySettings(undefined)).toBeUndefined();
    });

    it('should pass through threshold field as-is', () => {
      const result = normalizeSafetySettings([
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
      ]);
      expect(result).toEqual([
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
      ]);
    });

    it('should map legacy probability field to threshold', () => {
      const result = normalizeSafetySettings([
        { category: 'HARM_CATEGORY_HARASSMENT', probability: 'BLOCK_MEDIUM_AND_ABOVE' },
      ]);
      expect(result).toEqual([
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
      ]);
    });

    it('should prefer threshold over probability when both are set', () => {
      const result = normalizeSafetySettings([
        {
          category: 'HARM_CATEGORY_HARASSMENT',
          threshold: 'BLOCK_ONLY_HIGH',
          probability: 'BLOCK_MEDIUM_AND_ABOVE',
        },
      ]);
      expect(result).toEqual([
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
      ]);
    });

    it('should handle multiple safety settings', () => {
      const result = normalizeSafetySettings([
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
        { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'BLOCK_MEDIUM_AND_ABOVE' },
      ]);
      expect(result).toEqual([
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
      ]);
    });
  });

  describe('resolveGoogleToolConfig', () => {
    it('lets explicit AUTO override tool_choice none', () => {
      expect(
        resolveGoogleToolConfig({
          tool_choice: 'none',
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        }),
      ).toEqual({
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        toolsDisabled: false,
      });
    });

    it('derives disablement from the winning tool config', () => {
      const result = resolveGoogleToolConfig({
        toolConfig: { functionCallingConfig: { mode: 'NONE' } },
        passthrough: { toolConfig: { functionCallingConfig: { mode: 'ANY' } } },
      });
      expect(result).toEqual({
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        toolsDisabled: false,
      });
    });

    it('preserves AUTO when no disable signal is present', () => {
      const result = resolveGoogleToolConfig({
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      });
      expect(result).toEqual({
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        toolsDisabled: false,
      });
    });

    it.each([
      ['camel case', { toolConfig: { functionCallingConfig: { mode: 'NONE' } } }],
      ['snake case', { tool_config: { function_calling_config: { mode: 'NONE' } } }],
    ])('honors passthrough tool disabling in %s', (_label, passthrough) => {
      const result = resolveGoogleToolConfig({
        functionToolCallbacks: { get_weather: () => 'sunny' },
        passthrough,
      } as any);

      expect(result.toolsDisabled).toBe(true);
    });

    it.each([
      {
        passthrough: {
          toolConfig: { retrievalConfig: { languageCode: 'en' } },
          tool_config: { function_calling_config: { mode: 'NONE' } },
        },
        toolsDisabled: false,
      },
      {
        passthrough: {
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
          tool_config: { function_calling_config: { mode: 'ANY' } },
        },
        toolsDisabled: true,
      },
    ])(
      'uses the winning camel-case config when both passthrough aliases are configured: $toolsDisabled',
      ({ passthrough, toolsDisabled }) => {
        expect(resolveGoogleToolConfig({ passthrough })).toEqual({
          toolConfig: passthrough.toolConfig,
          toolsDisabled,
        });
      },
    );

    it.each([
      {
        toolConfig: {
          functionCallingConfig: { mode: 'ANY', streamFunctionCallArguments: true },
          retrievalConfig: { languageCode: 'en' },
          includeServerSideToolInvocations: true,
        },
      },
      {
        tool_config: {
          function_calling_config: { mode: 'ANY', stream_function_call_arguments: true },
          retrieval_config: { language_code: 'en' },
          include_server_side_tool_invocations: true,
        },
      },
    ])('preserves passthrough tool settings and merges explicit function names', (passthrough) => {
      const result = resolveGoogleToolConfig({
        tool_choice: 'auto',
        toolConfig: { functionCallingConfig: { allowedFunctionNames: ['get_weather'] } },
        passthrough,
      });

      expect(result).toEqual({
        toolConfig: {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: ['get_weather'],
            streamFunctionCallArguments: true,
          },
          retrievalConfig: { languageCode: 'en' },
          includeServerSideToolInvocations: true,
        },
        toolsDisabled: false,
      });
    });

    it('falls back to tool_choice when explicit toolConfig has invalid mode', () => {
      const result = resolveGoogleToolConfig({
        toolConfig: { functionCallingConfig: { mode: 'BOGUS' as any } },
        tool_choice: 'required',
      });
      expect(result).toEqual({
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        toolsDisabled: false,
      });
    });

    it('merges a required tool choice with streamed function-call arguments', () => {
      const result = resolveGoogleToolConfig({
        tool_choice: 'required',
        toolConfig: {
          functionCallingConfig: { streamFunctionCallArguments: true },
        },
      });

      expect(result).toEqual({
        toolConfig: {
          functionCallingConfig: { mode: 'ANY', streamFunctionCallArguments: true },
        },
        toolsDisabled: false,
      });
    });

    it('merges a named tool choice with snake_case streamed function-call arguments', () => {
      const result = resolveGoogleToolConfig({
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
        tool_config: {
          function_calling_config: { stream_function_call_arguments: true },
        },
      });

      expect(result).toEqual({
        toolConfig: {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: ['get_weather'],
            streamFunctionCallArguments: true,
          },
        },
        toolsDisabled: false,
      });
    });

    it('preserves passthrough-only tool config', () => {
      expect(
        resolveGoogleToolConfig({
          passthrough: {
            toolConfig: {
              functionCallingConfig: {
                mode: 'ANY',
                allowedFunctionNames: ['get_weather'],
              },
            },
          },
        } as any),
      ).toEqual({
        toolConfig: {
          functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['get_weather'] },
        },
        toolsDisabled: false,
      });
    });

    it('preserves Maps retrieval config without a function-calling policy', () => {
      const result = resolveGoogleToolConfig({
        toolConfig: {
          retrievalConfig: {
            latLng: { latitude: 42.36, longitude: -71.06 },
            languageCode: 'en-US',
          },
          includeServerSideToolInvocations: true,
        },
      });

      expect(result).toEqual({
        toolConfig: {
          retrievalConfig: {
            latLng: { latitude: 42.36, longitude: -71.06 },
            languageCode: 'en-US',
          },
          includeServerSideToolInvocations: true,
        },
        toolsDisabled: false,
      });
    });

    it('normalizes snake_case Maps retrieval config and preserves it when functions are disabled', () => {
      const result = resolveGoogleToolConfig({
        tool_config: {
          retrieval_config: {
            lat_lng: { latitude: 42.36, longitude: -71.06 },
            language_code: 'en-US',
          },
          include_server_side_tool_invocations: true,
        },
        tool_choice: 'none',
      });

      expect(result).toEqual({
        toolConfig: {
          functionCallingConfig: { mode: 'NONE' },
          retrievalConfig: {
            latLng: { latitude: 42.36, longitude: -71.06 },
            languageCode: 'en-US',
          },
          includeServerSideToolInvocations: true,
        },
        toolsDisabled: true,
      });
    });
  });

  describe('removeGoogleFunctionDeclarations', () => {
    it('drops tools that only contain functionDeclarations', () => {
      const tools = [{ functionDeclarations: [{ name: 'foo' }] }, { googleSearch: {} }] as Tool[];
      expect(removeGoogleFunctionDeclarations(tools)).toEqual([{ googleSearch: {} }]);
    });

    it('drops empty functionDeclarations entries', () => {
      const tools = [{ functionDeclarations: [] }] as Tool[];
      expect(removeGoogleFunctionDeclarations(tools)).toEqual([]);
    });

    it('drops documented snake_case function_declarations entries', () => {
      const tools = [{ function_declarations: [{ name: 'foo' }] }] as unknown as Tool[];
      expect(removeGoogleFunctionDeclarations(tools)).toEqual([]);
    });

    it('strips functionDeclarations from mixed-capability tool entries', () => {
      const tools = [
        {
          functionDeclarations: [{ name: 'foo' }],
          googleSearch: {},
        },
      ] as Tool[];
      expect(removeGoogleFunctionDeclarations(tools)).toEqual([{ googleSearch: {} }]);
    });

    it('strips snake_case function declarations from a single mixed-capability tool', () => {
      const tool = {
        function_declarations: [{ name: 'foo' }],
        googleSearch: {},
      } as unknown as Tool;
      expect(removeGoogleFunctionDeclarations(tool)).toEqual([{ googleSearch: {} }]);
    });

    it('passes through non-function tools unchanged', () => {
      const tools = [{ googleSearch: {} }, { codeExecution: {} }] as Tool[];
      expect(removeGoogleFunctionDeclarations(tools)).toEqual([
        { googleSearch: {} },
        { codeExecution: {} },
      ]);
    });
  });

  describe('stripExecutableToolFileReferences', () => {
    it('removes executable refs while preserving inline and data-file tools', () => {
      expect(
        stripExecutableToolFileReferences([
          { googleSearch: {} },
          'file://tools.js:getTools',
          'file://tools.py:get_tools',
          'file://tools.json',
          'file://tools.yaml',
          { codeExecution: {} },
        ]),
      ).toEqual([
        { googleSearch: {} },
        'file://tools.json',
        'file://tools.yaml',
        { codeExecution: {} },
      ]);
    });
  });

  describe('mergeParts', () => {
    it('keeps signed textual responses compatible with text and JSON assertions', () => {
      const signedPart = { text: 'Signed response', thoughtSignature: 'signed-thought' };

      expect(formatCandidateContents({ content: { parts: [signedPart] } } as any)).toBe(
        'Signed response',
      );
    });

    it('collects thought signatures across streamed candidate parts', () => {
      expect(
        collectThoughtSignatures([
          {
            candidates: [
              {
                content: { parts: [{ text: 'First', thoughtSignature: 'first' }] },
                safetyRatings: [],
              },
            ],
          },
          {
            candidates: [
              {
                content: { parts: [{ text: 'Second', thoughtSignature: 'second' }] },
                safetyRatings: [],
              },
            ],
          },
          { candidates: [] },
        ]),
      ).toEqual(['first', 'second']);
    });

    it('detaches the initial multipart chunk and reuses the accumulator thereafter', () => {
      const firstChunk = [{ functionCall: { name: 'look_up', args: { query: 'weather' } } }];
      const secondChunk = [{ text: 'done' }];

      const accumulator = mergeParts(undefined, firstChunk);
      if (!Array.isArray(accumulator)) {
        throw new Error('Expected multipart output');
      }

      expect(accumulator).not.toBe(firstChunk);
      expect(mergeParts(accumulator, secondChunk)).toBe(accumulator);
      expect(accumulator).toEqual([...firstChunk, ...secondChunk]);
      expect(firstChunk).toEqual([
        { functionCall: { name: 'look_up', args: { query: 'weather' } } },
      ]);
    });
  });

  describe('mergeGoogleCompletionOptions', () => {
    it.each([
      ['required', { tool_choice: 'required' as const }, { mode: 'ANY' }],
      [
        'camel case',
        {
          toolConfig: {
            functionCallingConfig: { mode: 'AUTO' as const, allowedFunctionNames: ['promptFn'] },
          },
        },
        { mode: 'AUTO', allowedFunctionNames: ['promptFn'] },
      ],
      [
        'snake case',
        {
          tool_config: {
            function_calling_config: {
              mode: 'AUTO' as const,
              allowed_function_names: ['promptFn'],
            },
          },
        },
        { mode: 'AUTO', allowedFunctionNames: ['promptFn'] },
      ],
    ])('replaces inherited passthrough policy with prompt %s', (_label, promptConfig, expected) => {
      for (const inheritedToolConfig of [
        {
          toolConfig: {
            functionCallingConfig: {
              mode: 'NONE' as const,
              allowedFunctionNames: ['providerFn'],
              streamFunctionCallArguments: true,
            },
            retrievalConfig: { languageCode: 'en-US' },
            includeServerSideToolInvocations: true,
          },
        },
        {
          tool_config: {
            function_calling_config: {
              mode: 'NONE' as const,
              allowed_function_names: ['providerFn'],
              stream_function_call_arguments: true,
            },
            retrieval_config: { language_code: 'en-US' },
            include_server_side_tool_invocations: true,
          },
        },
      ]) {
        const baseConfig = {
          passthrough: {
            ...inheritedToolConfig,
            tools: [{ googleMaps: {} }],
            customField: 'retained',
          },
        };
        const original = structuredClone(baseConfig);
        const merged = mergeGoogleCompletionOptions(baseConfig, {
          ...(promptConfig as Parameters<typeof mergeGoogleCompletionOptions>[1]),
          passthrough: undefined,
        });

        expect(resolveGoogleToolConfig(merged)).toEqual({
          toolConfig: {
            functionCallingConfig: expected,
            retrievalConfig: { languageCode: 'en-US' },
            includeServerSideToolInvocations: true,
          },
          toolsDisabled: false,
        });
        expect(merged.passthrough?.tools).toEqual([{ googleMaps: {} }]);
        expect(merged.passthrough?.customField).toBe('retained');
        expect(baseConfig).toEqual(original);
      }
    });

    it('preserves an intentional prompt passthrough policy and replaces inherited fields', () => {
      const passthrough = { toolConfig: { functionCallingConfig: { mode: 'ANY' } } };
      const merged = mergeGoogleCompletionOptions(
        { passthrough: { customField: 'provider' } },
        { tool_choice: 'none', passthrough },
      );

      expect(merged.passthrough).toEqual(passthrough);
      expect(resolveGoogleToolConfig(merged)).toEqual({
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        toolsDisabled: false,
      });
    });

    it('lets explicit empty prompt passthrough replace inherited fields', () => {
      const merged = mergeGoogleCompletionOptions(
        {
          passthrough: {
            toolConfig: { functionCallingConfig: { mode: 'ANY' } },
            customField: 'provider',
          },
        },
        { tool_choice: 'none', passthrough: {} },
      );

      expect(merged.passthrough).toEqual({});
      expect(resolveGoogleToolConfig(merged)).toEqual({
        toolConfig: { functionCallingConfig: { mode: 'NONE' } },
        toolsDisabled: true,
      });
    });

    it.each([undefined, { tool_choice: undefined }])(
      'retains inherited passthrough when prompt policy is absent: %j',
      (promptConfig) => {
        const baseConfig = {
          passthrough: { toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
        };
        const merged = mergeGoogleCompletionOptions(baseConfig, promptConfig);

        expect(merged.passthrough).toEqual(baseConfig.passthrough);
        expect(resolveGoogleToolConfig(merged)).toEqual({
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
          toolsDisabled: true,
        });
      },
    );

    it('lets a prompt disable provider-level passthrough function calls', () => {
      const merged = mergeGoogleCompletionOptions(
        {
          passthrough: {
            toolConfig: {
              functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup'] },
              retrievalConfig: { languageCode: 'en-US' },
            },
          },
        },
        { tool_choice: 'none' },
      );

      expect(resolveGoogleToolConfig(merged)).toEqual({
        toolConfig: {
          functionCallingConfig: { mode: 'NONE' },
          retrievalConfig: { languageCode: 'en-US' },
        },
        toolsDisabled: true,
      });
    });

    it('retains non-function snake-case passthrough settings under a prompt override', () => {
      const merged = mergeGoogleCompletionOptions(
        {
          passthrough: {
            tool_config: {
              function_calling_config: { mode: 'ANY' },
              retrieval_config: { language_code: 'en-US' },
            },
            customField: 'retained',
          },
        },
        { tool_choice: 'none' },
      );

      expect(merged.passthrough?.customField).toBe('retained');
      expect(resolveGoogleToolConfig(merged)).toEqual({
        toolConfig: {
          functionCallingConfig: { mode: 'NONE' },
          retrievalConfig: { languageCode: 'en-US' },
        },
        toolsDisabled: true,
      });
    });

    it('treats prompt-level undefined as "not set" and preserves base policy', () => {
      const merged = mergeGoogleCompletionOptions(
        {
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        },
        { tool_choice: undefined } as any,
      );
      expect(merged.toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
      expect(merged.tool_choice).toBeUndefined();
    });

    it('replaces all three policy fields when prompt sets any one explicitly', () => {
      const merged = mergeGoogleCompletionOptions(
        {
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
          tool_config: { function_calling_config: { mode: 'AUTO' } },
        },
        { tool_choice: 'none' },
      );
      expect(merged.tool_choice).toBe('none');
      expect(merged.toolConfig).toBeUndefined();
      expect(merged.tool_config).toBeUndefined();
    });

    it.each([
      {
        toolConfig: {
          functionCallingConfig: { mode: 'AUTO' as const },
          retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
          includeServerSideToolInvocations: true,
        },
      },
      {
        tool_config: {
          function_calling_config: { mode: 'AUTO' as const },
          retrieval_config: { lat_lng: { latitude: 42.36, longitude: -71.06 } },
          include_server_side_tool_invocations: true,
        },
      },
    ])('preserves non-function Maps settings when a prompt overrides tool choice', (baseConfig) => {
      const merged = mergeGoogleCompletionOptions(baseConfig, { tool_choice: 'required' });

      expect(merged.tool_choice).toBe('required');
      expect(merged.toolConfig).toEqual({
        retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
        includeServerSideToolInvocations: true,
      });
      expect(merged.toolConfig?.functionCallingConfig).toBeUndefined();
      expect(merged.tool_config).toBeUndefined();
    });
  });

  describe('collectGroundingMetadata', () => {
    it('returns empty object when no candidates carry grounding signals', () => {
      const result = collectGroundingMetadata([
        { candidates: [{ content: { parts: [{ text: 'plain' }] } }] } as any,
      ]);
      expect(result).toEqual({});
    });

    it('returns the single candidate metadata as-is', () => {
      const groundingMetadata = {
        webSearchQueries: ['q'],
        groundingChunks: [{ web: { uri: 'https://x' } }],
      };
      const result = collectGroundingMetadata([
        {
          candidates: [{ content: { parts: [{ text: 't' }] }, groundingMetadata }],
        } as any,
      ]);
      expect(result.groundingMetadata).toEqual(groundingMetadata);
    });

    it('concatenates array fields across nested groundingMetadata chunks and keeps the last refinement', () => {
      const result = collectGroundingMetadata([
        {
          candidates: [
            {
              content: { parts: [{ text: 'a' }] },
              groundingMetadata: {
                webSearchQueries: ['q1'],
                groundingChunks: [{ web: { uri: 'https://1' } }],
                searchEntryPoint: { renderedContent: 'old' },
              },
            },
          ],
        } as any,
        {
          candidates: [
            {
              content: { parts: [{ text: 'b' }] },
              groundingMetadata: {
                webSearchQueries: ['q2'],
                groundingChunks: [{ web: { uri: 'https://2' } }],
                groundingSupports: [{ segment: { startIndex: 0, endIndex: 1 } }],
                searchEntryPoint: { renderedContent: 'new' },
                retrievalMetadata: { dynamicRetrievalScore: 0.9 },
              },
            },
          ],
        } as any,
      ]);
      const merged = result.groundingMetadata as Record<string, any>;
      expect(merged.webSearchQueries).toEqual(['q1', 'q2']);
      expect(merged.groundingChunks).toEqual([
        { web: { uri: 'https://1' } },
        { web: { uri: 'https://2' } },
      ]);
      expect(merged.groundingSupports).toEqual([{ segment: { startIndex: 0, endIndex: 1 } }]);
      expect(merged.searchEntryPoint).toEqual({ renderedContent: 'new' });
      expect(merged.retrievalMetadata).toEqual({ dynamicRetrievalScore: 0.9 });
    });

    it('concatenates flat grounding fields when candidates carry them directly', () => {
      const result = collectGroundingMetadata([
        {
          candidates: [
            {
              content: { parts: [{ text: 'a' }] },
              webSearchQueries: ['x'],
              groundingChunks: [{ web: { uri: 'https://x' } }],
            },
          ],
        } as any,
        {
          candidates: [
            {
              content: { parts: [{ text: 'b' }] },
              webSearchQueries: ['y'],
              groundingSupports: [{ segment: { startIndex: 0, endIndex: 1 } }],
            },
          ],
        } as any,
      ]);
      expect(result.webSearchQueries).toEqual(['x', 'y']);
      expect(result.groundingChunks).toEqual([{ web: { uri: 'https://x' } }]);
      expect(result.groundingSupports).toEqual([{ segment: { startIndex: 0, endIndex: 1 } }]);
      expect(result.groundingMetadata).toBeUndefined();
    });
  });
});

it('keeps mutable prices independent across model aliases', () => {
  const costs = GOOGLE_MODELS.flatMap(({ cost }) => (cost ? [cost] : []));
  expect(new Set(costs).size).toBe(costs.length);
  const tiers = GOOGLE_MODELS.flatMap(({ tieredCost }) => (tieredCost ? [tieredCost] : []));
  expect(new Set(tiers).size).toBe(tiers.length);
  expect(new Set(tiers.map(({ above }) => above)).size).toBe(tiers.length);
});

describe('portable Google tool forms', () => {
  it('normalizes single native tools and snake-case aliases', async () => {
    expect(await loadGoogleTools({ google_search: {}, code_execution: {} })).toEqual([
      { googleSearch: {}, codeExecution: {} },
    ]);
  });
  it('converts OpenAI function arrays', async () => {
    expect(
      await loadGoogleTools([
        {
          type: 'function',
          function: { name: 'lookup', parameters: { type: 'object', properties: {} } },
        },
      ]),
    ).toEqual([
      {
        functionDeclarations: [{ name: 'lookup', parameters: { type: 'OBJECT', properties: {} } }],
      },
    ]);
  });
});

describe('getGoogleApiBaseUrl', () => {
  beforeEach(() => {
    vi.stubEnv('GOOGLE_API_HOST', undefined);
    vi.stubEnv('PALM_API_HOST', undefined);
    vi.stubEnv('GOOGLE_API_BASE_URL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    [{ apiBaseUrl: 'https://proxy.example/google' }, {}, 'https://proxy.example/google'],
    [{ apiBaseUrl: 'https://proxy.example/google/' }, {}, 'https://proxy.example/google'],
    [{}, { GOOGLE_API_BASE_URL: 'https://proxy.example/google//' }, 'https://proxy.example/google'],
    [{ apiHost: 'proxy.example/google/' }, {}, 'https://proxy.example/google'],
    [{}, { GOOGLE_API_HOST: 'proxy.example/' }, 'https://proxy.example'],
    [{}, {}, 'https://generativelanguage.googleapis.com'],
  ])('resolves %j with env %j to %s without a trailing slash', (config, env, expected) => {
    expect(getGoogleApiBaseUrl(config, env)).toBe(expected);
  });
});
