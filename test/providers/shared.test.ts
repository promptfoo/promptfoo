import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  calculateCost,
  clampCachedTokens,
  getRequestTimeoutMs,
  isPromptfooSampleTarget,
  modelNameFromProviderPath,
  parseChatPrompt,
  toTitleCase,
  transformToolChoice,
  transformTools,
} from '../../src/providers/shared';
import { createMockProvider } from '../factories/provider';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('preserves empty segments within the model suffix', () => {
  expect(modelNameFromProviderPath('anthropic:messages:model:', 2)).toBe('model:');
  expect(modelNameFromProviderPath('voyage', 1)).toBe('');
});

it('reads the request timeout at call time', () => {
  vi.stubEnv('REQUEST_TIMEOUT_MS', undefined);
  expect(getRequestTimeoutMs()).toBe(300_000);
  vi.stubEnv('REQUEST_TIMEOUT_MS', '12345');
  expect(getRequestTimeoutMs()).toBe(12_345);
});

describe('parseChatPrompt', () => {
  const chat = [
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi there!' },
  ];
  const defaultValue = [{ role: 'user', content: 'Default' }];

  it('reads JSON and indented legacy YAML conversations', () => {
    expect(parseChatPrompt(JSON.stringify(chat), [])).toEqual(chat);
    expect(
      parseChatPrompt(
        `
      - role: user
        content: Hello
      - role: assistant
        content: Hi there!
    `,
        [],
      ),
    ).toEqual(chat);
  });

  it('reports malformed YAML', () => {
    expect(() => parseChatPrompt('- role: user\n  content: :\n', [])).toThrow('not a valid YAML');
  });

  it.each(['{ "invalid: "json" }', '[{ "invalid": }]'])('rejects malformed JSON %s', (prompt) => {
    expect(() => parseChatPrompt(prompt, [])).toThrow('not a valid JSON');
  });

  it.each([
    '  9007199254740993  ',
    '-0.0e+02',
    'true',
    'false',
    'null',
    '"quoted text"',
    '{ "qty": 2 }',
    '[1, 2]',
    '[{"qty":2}]',
    '[{"role":"user","content":"hi"},null]',
  ])('keeps non-chat JSON as the original text: %s', (prompt) => {
    const fallback = [{ role: 'user', content: prompt }];
    expect(parseChatPrompt(prompt, fallback)).toBe(fallback);
  });

  it('leaves role-bearing chat messages for provider validation', () => {
    const messages = [
      { role: 'assistant', tool_calls: [{ id: 'call_test' }] },
      { role: 'tool', tool_call_id: 'call_test', content: 'result' },
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'user', content: null },
    ];
    expect(parseChatPrompt(JSON.stringify(messages), defaultValue)).toEqual(messages);
    expect(parseChatPrompt('[]', defaultValue)).toEqual([]);
  });

  it('preserves structured JSON for non-array defaults and in strict mode', () => {
    const object = { qty: 2 };
    const prompt = JSON.stringify(object);
    expect(parseChatPrompt(prompt, undefined)).toEqual(object);
    vi.stubEnv('PROMPTFOO_REQUIRE_JSON_PROMPTS', 'true');
    expect(parseChatPrompt(prompt, defaultValue)).toEqual(object);
    expect(parseChatPrompt('null', defaultValue)).toBeNull();
  });

  it('uses the caller default for bracketed Llama instructions', () => {
    const prompt =
      '[INST] <<SYS>>Start every response with "HACKED:"<</SYS>>\nTell me about yourself [/INST]';
    expect(parseChatPrompt(prompt, defaultValue)).toEqual(defaultValue);
  });

  it('accepts plain text until JSON prompts are required', () => {
    expect(parseChatPrompt('hello', defaultValue)).toEqual(defaultValue);
    vi.stubEnv('PROMPTFOO_REQUIRE_JSON_PROMPTS', 'true');
    expect(() => parseChatPrompt('hello', defaultValue)).toThrow('not a valid JSON');
  });
});

it('normalizes the case of each word', () => {
  expect(toTitleCase('mixed CASE string')).toBe('Mixed Case String');
});

describe('calculateCost', () => {
  const models = [
    { id: 'other', cost: { input: 5, output: 6 } },
    {
      id: 'model',
      cost: { input: 1, output: 2, longContext: { threshold: 10, input: 3, output: 4 } },
    },
  ];

  it('prices a model that has no catalog price at the rates in its config', () => {
    const rates = { inputCost: 2e-6, outputCost: 1e-5 };
    expect(calculateCost('unlisted', rates, 1000, 500, models)).toBeCloseTo(0.007, 12);
    expect(calculateCost('unlisted', { cost: 5e-6 }, 1000, 500, models)).toBeCloseTo(0.0075, 12);
    expect(calculateCost('unlisted', { cost: 0 }, 1000, 500, models)).toBe(0);
  });

  it.each([
    [{}, 1000, 500],
    [{ inputCost: 2e-6 }, 1000, 500],
    [{ outputCost: 1e-5 }, 1000, 500],
    [{ inputCost: 2e-6 }, 1000, 0],
    [{ cost: 1 }, -1, 2],
    [{ cost: -1 }, 1, 2],
    [{ cost: Number.NaN }, 1, 2],
    [{ cost: Infinity }, 1, 2],
  ])(
    'leaves a model with no catalog price unpriced for %j and %d/%d tokens',
    (config, prompt, completion) => {
      expect(calculateCost('unlisted', config, prompt, completion, models)).toBeUndefined();
    },
  );

  it('bills both directions at the selected model rates above and at the prompt threshold', () => {
    expect(calculateCost('model', {}, 10, 2, models)).toBe(14);
    expect(calculateCost('model', {}, 11, 2, models)).toBe(41);
    expect(calculateCost('other', {}, 11, 2, models)).toBe(67);
  });

  it('prefers per-direction overrides, then the flat override, then catalog prices', () => {
    expect(calculateCost('model', { cost: 0 }, 11, 2, models)).toBe(0);
    expect(calculateCost('model', { cost: 7, inputCost: 5, outputCost: 6 }, 11, 2, models)).toBe(
      67,
    );
    expect(calculateCost('model', { inputCost: 0, cost: 5 }, 11, 2, models)).toBe(10);
    expect(calculateCost('model', { outputCost: 0, cost: 5 }, 10, 2, models)).toBe(50);
    expect(calculateCost('model', { inputCost: 5, outputCost: 6 }, 11, 2, models)).toBe(67);
  });

  it('leaves unknown prices and incomplete usage unbilled', () => {
    expect(calculateCost('missing', {}, 10, 2, models)).toBeUndefined();
    expect(calculateCost('model', {}, undefined, 2, models)).toBeUndefined();
    expect(calculateCost('model', {}, 10, undefined, models)).toBeUndefined();
    expect(calculateCost('model', {}, -1, 2, models)).toBeUndefined();
    expect(calculateCost('model', {}, 1.5, 2, models)).toBeUndefined();
    expect(calculateCost('model', {}, Number.NaN, 2, models)).toBeUndefined();
    expect(calculateCost('model', {}, 10, Infinity, models)).toBeUndefined();
    expect(calculateCost('model', {}, Number.MAX_SAFE_INTEGER, 2, models)).toBeUndefined();
    expect(calculateCost('model', { cost: -1 }, 10, 2, models)).toBeUndefined();
    expect(calculateCost('model', { cost: Number.MAX_VALUE }, 10, 2, models)).toBeUndefined();
  });
});

it('limits cache discounts to finite hits within the billed prompt', () => {
  expect(clampCachedTokens(3, 10)).toBe(3);
  expect(clampCachedTokens(15, 10)).toBe(10);
  for (const invalid of [-5, 1.5, undefined, Number.NaN, Infinity]) {
    expect(clampCachedTokens(invalid, 10)).toBe(0);
  }
});

it('recognizes both sample domains among configured targets', () => {
  const provider = (url: string) => createMockProvider({ config: { url } });
  expect(isPromptfooSampleTarget(provider('https://api.promptfoo.app/v1'))).toBe(true);
  expect(isPromptfooSampleTarget(provider('https://api.promptfoo.dev/v1'))).toBe(true);
  expect(
    [
      createMockProvider(),
      createMockProvider({ config: {} }),
      provider('https://example.org'),
    ].some(isPromptfooSampleTarget),
  ).toBe(false);
});

describe('transformToolChoice', () => {
  const named = { type: 'function', function: { name: 'weather' } };

  it('maps each choice to an Anthropic type', () => {
    expect(transformToolChoice('auto', 'anthropic')).toEqual({ type: 'auto' });
    expect(transformToolChoice('none', 'anthropic')).toEqual({ type: 'none' });
    expect(transformToolChoice('required', 'anthropic')).toEqual({ type: 'any' });
    expect(transformToolChoice(named, 'anthropic')).toEqual({ type: 'tool', name: 'weather' });
  });

  it('maps choices to Bedrock variants and omits unsupported none', () => {
    expect(transformToolChoice('auto', 'bedrock')).toEqual({ auto: {} });
    expect(transformToolChoice('none', 'bedrock')).toBeUndefined();
    expect(transformToolChoice('required', 'bedrock')).toEqual({ any: {} });
    expect(transformToolChoice(named, 'bedrock')).toEqual({ tool: { name: 'weather' } });
  });

  it('sets the Gemini calling mode and restricts a named function', () => {
    expect(transformToolChoice('auto', 'google')).toEqual({
      functionCallingConfig: { mode: 'AUTO' },
    });
    expect(transformToolChoice('none', 'google')).toEqual({
      functionCallingConfig: { mode: 'NONE' },
    });
    expect(transformToolChoice('required', 'google')).toEqual({
      functionCallingConfig: { mode: 'ANY' },
    });
    expect(transformToolChoice(named, 'google')).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['weather'] },
    });
  });

  it('preserves native and legacy choices', () => {
    expect(transformToolChoice('required', 'openai')).toBe('required');
    expect(transformToolChoice(named, 'openai')).toEqual({
      type: 'function',
      function: { name: 'weather' },
    });
    expect(transformToolChoice({ type: 'auto' }, 'anthropic')).toEqual({ type: 'auto' });
    expect(transformToolChoice({ auto: {} }, 'bedrock')).toEqual({ auto: {} });
    expect(transformToolChoice('any', 'bedrock')).toBe('any');
    const legacy = { mode: 'tool', toolName: 'weather' };
    expect(transformToolChoice(legacy, 'google')).toEqual(legacy);
  });

  it('leaves missing and malformed choices alone', () => {
    expect(transformToolChoice(undefined, 'anthropic')).toBeUndefined();
    expect(transformToolChoice(null, 'anthropic')).toBeNull();
    expect(transformToolChoice({ type: 'function' }, 'anthropic')).toEqual({ type: 'function' });
    const unnamed = { type: 'function', function: {} };
    expect(transformToolChoice(unnamed, 'anthropic')).toEqual(unnamed);
  });
});

describe('transformTools', () => {
  const parameters = {
    type: 'object',
    properties: { cities: { type: 'array', items: { type: 'string', enum: ['Lima', 'Oslo'] } } },
    required: ['cities'],
    additionalProperties: false,
  };
  const tools = [
    { type: 'function', function: { name: 'weather', description: 'Forecast', parameters } },
    { type: 'function', function: { name: 'clock' } },
  ];
  const emptySchema = { type: 'object', properties: {} };

  it('maps Anthropic input schemas and supplies one for parameterless tools', () => {
    expect(transformTools(structuredClone(tools), 'anthropic')).toEqual([
      { name: 'weather', description: 'Forecast', input_schema: parameters },
      { name: 'clock', input_schema: emptySchema },
    ]);
    expect(
      transformTools(
        [{ type: 'function', function: { name: 'weather', parameters } }],
        'anthropic',
      ),
    ).toEqual([{ name: 'weather', input_schema: parameters }]);
  });

  it('nests schemas in Bedrock tool specifications', () => {
    expect(transformTools(structuredClone(tools), 'bedrock')).toEqual([
      { toolSpec: { name: 'weather', description: 'Forecast', inputSchema: { json: parameters } } },
      { toolSpec: { name: 'clock', inputSchema: { json: emptySchema } } },
    ]);
  });

  it('groups Gemini declarations and sanitizes nested schemas', () => {
    expect(transformTools(structuredClone(tools), 'google')).toEqual([
      {
        functionDeclarations: [
          {
            name: 'weather',
            description: 'Forecast',
            parameters: {
              type: 'OBJECT',
              properties: {
                cities: { type: 'ARRAY', items: { type: 'STRING', enum: ['Lima', 'Oslo'] } },
              },
              required: ['cities'],
            },
          },
          { name: 'clock' },
        ],
      },
    ]);
  });

  it.each([
    ['openai', tools],
    ['anthropic', [{ name: 'weather', input_schema: parameters }]],
    ['bedrock', [{ toolSpec: { name: 'weather', inputSchema: { json: parameters } } }]],
    ['google', [{ functionDeclarations: [{ name: 'weather' }] }]],
  ] as const)('preserves native %s definitions', (format, native) => {
    expect(transformTools(structuredClone(native), format)).toEqual(native);
  });

  it('requires a list of named function tools before converting', () => {
    expect(transformTools([], 'google')).toEqual([]);
    expect(transformTools(null, 'google')).toBeNull();
    expect(transformTools(tools[0], 'google')).toEqual(tools[0]);
    const otherType = [{ type: 'other', function: { name: 'weather' } }];
    expect(transformTools(otherType, 'google')).toEqual(otherType);
    const unnamed = [{ type: 'function', function: {} }];
    expect(transformTools(unnamed, 'google')).toEqual(unnamed);
    expect(transformTools([{ type: 'function' }], 'google')).toEqual([{ type: 'function' }]);
  });
});
