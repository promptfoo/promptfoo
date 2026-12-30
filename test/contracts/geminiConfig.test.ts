import Ajv from 'ajv';
import { describe, expect, expectTypeOf, it } from 'vitest';
import * as contracts from '../../src/contracts';
import * as parts from '../factories/parts';
import { invalidConfig, mcpProviderCases, validConfig } from './providerCases';

import type { CompletionOptions } from '../../src/providers/google/types';

const validate = new Ajv({ strict: false }).compile(contracts.GeminiProviderOptionsInputJsonSchema);

describe('portable Gemini configuration', () => {
  const cases: [unknown, boolean][] = [
    [{ id: 'google:gemini-omni-1.1-flash-preview' }, true],
    [{ id: 'vertex:gemini-omni-1.1-flash' }, true],
    validConfig('vertex:gemini-2.5-flash', { tools: ['{{ toolFile }}'] }),
    [{ id: 'vertex:chat:gemini-omni-1.1-flash' }, true],
    [{ id: 'vertex:gemini-robotics-er-2-preview' }, true],
    [{ id: 'vertex:chat:gemini-robotics-er-2-preview' }, true],
    ...[
      { tools: { googleSearch: {} } },
      {
        tools: [
          {
            google_search: {},
            code_execution: {},
            google_search_retrieval: { dynamicRetrievalConfig: {} },
          },
        ],
      },
      {
        tools: [parts.functionTool({ name: 'lookup', parameters: { type: 'object' } })],
      },
      {
        tools: [
          parts.functionTool({ name: 'lookup', strict: false, parameters: { type: 'object' } }),
          parts.functionTool({ name: 'a', strict: true }),
        ],
      },
      { tools: [parts.functionTool({ name: 'lookup', strict: null })] },
      { tools: ['file://one.json', 'file://two.yaml'] },
      { tools: '{{ toolFile }}' },
      { tools: '{{ directory }}/{{ name }}.json' },
      { tools: '{{ scheme }}://tools.json' },
      { tools: 'file:{{ path }}' },
      { tools: ['file://{{ name }}.yaml', '{{toolFile}}'] },
      { generationConfig: { context: 'context', examples: [{ input: 'in', output: 'out' }] } },
      { generationConfig: { response_schema: { type: 'object' } } },
      // generationConfig is sent verbatim, so Gemini fields without a typed entry stay open.
      { generationConfig: { responseMimeType: 'application/json', seed: 7, candidate_count: 1 } },
      { generationConfig: { thinking_config: { thinking_budget: 0, include_thoughts: true } } },
      { generationConfig: { thinkingConfig: { thinking_budget: 0 } } },
      { generationConfig: { thinking_config: { thinkingLevel: 'low' } } },
    ].map((config) => validConfig('google:gemini-2.5-flash', config)),
    ...[
      { thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true } },
      { thinkingConfig: { thinkingLevel: 'xhigh' } },
      { thinking_config: { thinking_level: 'XHIGH' } },
    ].flatMap((generationConfig) => [
      validConfig('google:gemini-4-hydrogen', { generationConfig }),
      validConfig('vertex:gemini-4-hydrogen', { generationConfig }),
    ]),
    validConfig('vertex:gemini-3.5-transcribe', {
      generationConfig: { audioTranscriptionConfig: { languageCodes: ['en-US'] } },
    }),
    [{ id: 'google:gemini-2.5-flash', inputs: { question: '{{query}}' } }, true],
    ...mcpProviderCases('google:gemini-2.5-flash'),
    [{ id: 'google:gemini-2.5-flash' }, true],
    validConfig('palm:gemini-2.5-pro', {
      apiKey: '{{ env.KEY }}',
      temperature: 0,
      streaming: false,
    }),
    validConfig('vertex:chat:gemini-2.5-pro', {
      credentials: 'file://key.json',
      projectId: '{{ project }}',
      expressMode: false,
      strictMutualExclusivity: true,
      scopes: ['scope'],
      modelArmor: { promptTemplate: 'template' },
    }),
    validConfig('vertex:gemini-2.5-flash', {
      googleAuthOptions: { credentials: { client_email: 'test@example.com' } },
    }),
    validConfig('google:gemini-2.5-flash', {
      responseSchema: parts.objectSchema({ answer: { type: 'string' } }),
      generationConfig: { thinkingConfig: { thinkingBudget: -1 } },
      passthrough: { cachedContent: 'cache-id' },
    }),
    validConfig('google:gemini-2.5-flash', {
      responseSchema: 'file://schema.json',
      functionToolCallbacks: { lookup: 'file://lookup.js:run' },
      tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'OBJECT' } }] }],
    }),
    [{ id: 'google:chat:gemini-2.5-flash' }, true],
    [{ id: 'palm:chat:gemini-4-argon' }, true],
    [{ id: 'vertex:gemini-transcribe-1' }, true],
    ...[
      ['google:live:gemini-2.5-flash', 'google:gemini-2.5-flash-image'],
      ['google:gemini-nano-banana-2.1', 'google:gemini-nano-banana-3'],
      ['palm:chat:gemini-nano-banana-3', 'vertex:gemini-nano-banana-3'],
      ['google:gemini-omni-flash-preview'],
      ['vertex:gemini-omni-1.1-flash-preview', 'vertex:chat:gemini-omni-1.1-flash-preview'],
      ['google:gemini-omni-1.1-flash', 'palm:gemini-omni-1.1-flash'],
      ['google:gemini-omni-1.2-flash', 'palm:chat:gemini-omni-1.2-flash'],
      ['vertex:gemini-omni-1.2-flash', 'vertex:chat:gemini-omni-1.2-flash'],
      ['google:gemini-robotics-er-2-preview', 'palm:gemini-robotics-er-2-preview'],
      ['vertex:interactions:gemini-robotics-er-2-preview'],
      ['google:gemini-3.5-live-translate-preview', 'google:gemini-robotics-er-2-streaming-preview'],
      ['google:gemini-3.5-transcribe', 'vertex:gemini-3.5-transcribe-live'],
      ['google:gemini-transcribe-1', 'palm:chat:gemini-transcribe-1'],
      ['google:gemini-transcribe-live-1', 'vertex:gemini-transcribe-live-1'],
      ['google:gemini-4-live', 'palm:chat:gemini-4-live-translate'],
      ['vertex:gemini-4-live-translate', 'vertex:chat:gemini-4-live'],
      ['google:interactions:gemini-4-hydrogen'],
      ['google:gemini-live-1', 'google:gemini-live-duplex-1'],
      ['google:gemini-decision-2', 'vertex:gemini-decision-2'],
      ['google:gemini-decision-1', 'palm:gemini-decision-1'],
      ['vertex:gemini-decision-1', 'vertex:chat:gemini-decision-1'],
      ['google:embedding:gemini-embedding-001', 'vertex:video:veo', 'vertex:claude-sonnet'],
      ['google:gemini-', 'Google:gemini-2.5-flash'],
    ]
      .flat()
      .map((id): [unknown, boolean] => [{ id }, false]),
    ...[
      { generationConfig: { response_schema: 'file://schema.json' } },
      { generationConfig: { response_schema: '{"type":"object"}' } },
      {
        tools: [
          { google_search_retrieval: { dynamicRetrievalConfig: { dynamicThreshold: 'bad' } } },
        ],
      },
      { tools: [parts.functionTool({ name: 'lookup' }), { googleSearch: {} }] },
      { tools: 'tools.json' },
      { tools: 'https://example.com/{{ name }}.json' },
      { tools: '{{   }}' },
      { tools: '{{ toolFile' },
      { tools: ['{{ toolFile }}', 'plain text'] },
      { temperature: 'hot' },
      { maxOutputToken: 10 },
      { projectId: 'wrong-service' },
      { generationConfig: { thinkingConfig: { thinkingLevel: 'invalid' } } },
      { generationConfig: { thinking_config: { thinking_level: 'invalid' } } },
      { generationConfig: { thinkingConfig: { includeThoughts: 'yes' } } },
      { tools: [{ functionDeclarations: [{ name: 4 }] }] },
      { tools: [parts.functionTool({ name: 'lookup', strict: 'true' })] },
      { apiBaseUrl: 'https://proxy.example/google', apiKeyRequired: false },
      { context: 'context' },
      { examples: [{ input: 'in', output: 'out' }] },
      { functionToolStatefulApi: { url: 'https://example.test/state' } },
    ].map((config) => invalidConfig('google:gemini-2.5-flash', config)),
    validConfig('vertex:gemini-2.5-flash', {
      context: 'context',
      examples: [{ input: 'in', output: 'out' }],
    }),
    invalidConfig('vertex:gemini-2.5-flash', {
      functionToolStatefulApi: { url: 'https://example.test/state' },
    }),
    invalidConfig('vertex:gemini-2.5-flash', { apiBaseUrl: 'unsupported' }),
  ];
  it.each(cases)('preserves Zod/Ajv parity for %j', (input, accepted) => {
    expect(contracts.GeminiProviderOptionsInputSchema.safeParse(input).success).toBe(accepted);
    expect(validate(input)).toBe(accepted);
  });
  it('applies no defaults or stripping and rejects executable values', () => {
    expect(contracts.GoogleAiStudioConfigInputSchema.parse({})).toEqual({});
    expect(contracts.VertexGeminiConfigInputSchema.parse({})).toEqual({});
    const success = contracts.GoogleAiStudioConfigInputSchema.safeParse({
      functionToolCallbacks: { lookup: () => 'answer' },
    }).success;
    expect(success).toBe(false);
    const config = { passthrough: { callback: () => 'answer' } };
    const actual = contracts.GoogleAiStudioConfigInputSchema.safeParse(config).success;
    expect(actual).toBe(false);
  });
  it('shares runtime sampling types', () => {
    expectTypeOf<
      Pick<
        contracts.GoogleAiStudioConfigInput,
        'temperature' | 'maxOutputTokens' | 'topP' | 'topK' | 'stopSequences'
      >
    >().toEqualTypeOf<
      Pick<CompletionOptions, 'temperature' | 'maxOutputTokens' | 'topP' | 'topK' | 'stopSequences'>
    >();
  });
  it('accepts explicit undefined for typed generationConfig keys', () => {
    expectTypeOf<{
      generationConfig: {
        temperature: number | undefined;
        thinkingConfig: { thinkingLevel: 'XHIGH' } | undefined;
      };
    }>().toExtend<contracts.GoogleAiStudioConfigInput>();
  });
});
