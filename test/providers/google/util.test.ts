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

vi.mock('../../../src/logger', () => createLoggerModule());

import logger from '../../../src/logger';
import { getVertexModelDefaultRegion } from '../../../src/providers/google/shared';
import {
  calculateGoogleCost,
  collectThoughtSignatures,
  formatCandidateContents,
  geminiFormatAndSystemInstructions,
  getGoogleApiBaseUrl,
  loadFile,
  loadGoogleTools,
  maybeCoerceToGeminiFormat,
  mergeParts,
  parseConfigResponseSchema,
  parseConfigSystemInstruction,
  parseStringObject,
  removeDeprecatedGeminiGenerationParams,
  resolveGoogleConfigFileReference,
  sanitizeSchemaForGemini,
} from '../../../src/providers/google/util';
import { setLoadedFileMimeTypes } from '../../../src/util/file';

const { createEmptyGlobFactory } = await vi.hoisted(() => import('../../factories/moduleMocks'));
const { readFileSync: readFixture } = await vi.importActual<typeof import('node:fs')>('node:fs');

vi.mock('glob/raw', createEmptyGlobFactory());

vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    existsSync: vi.fn(original.existsSync),
    readFileSync: vi.fn(original.readFileSync),
  };
});

describe('util', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReset();
    vi.mocked(fs.readFileSync).mockReset();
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
});

describe('Gemini model location and generation controls', () => {
  it.each([
    'gemini-4-argon',
    'gemini-4-argon-cyber-permissive',
    'gemini-4-hydrogen',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
  ])('uses the global Vertex endpoint by default for %s', (modelId) => {
    expect(getVertexModelDefaultRegion(modelId)).toBe('global');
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

describe('Gemini tariff changes', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each([
    { model: 'gemini-2.5-pro', target: 'gemini-3.8-flash' },
    { model: 'gemini-2.5-flash', target: 'gemini-3.5-flash-lite' },
  ])('uses the Gemini API replacement tariff for $model from the cutover', ({ model, target }) => {
    // Use audio input so the old Flash tariff differs from the replacement.
    const cost = (id: string, vertex = false) =>
      calculateGoogleCost(id, {}, 1000, 500, vertex, 1000);
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1) - 1);
    const originalVertexCost = cost(model, true);
    expect(cost(model)).not.toBeCloseTo(cost(target)!, 10);
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1));
    expect(cost(model)).toBeCloseTo(cost(target)!, 10);
    expect(cost(model, true)).toBe(originalVertexCost);
  });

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
  ])('prices Cyber Permissive at Vertex standard rates $period the Argon discount', ({ now }) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);

    expect(
      calculateGoogleCost('gemini-4-argon-cyber-permissive', { region: 'global' }, 1000, 500, true),
    ).toBeCloseTo(0.014, 10);
    expect(
      calculateGoogleCost('gemini-4-argon-cyber-permissive', { region: 'us' }, 1000, 500, true),
    ).toBeCloseTo(0.0154, 10);
    expect(
      calculateGoogleCost('gemini-4-argon-cyber-permissive', {}, 1000, 500, false),
    ).toBeUndefined();
  });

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
