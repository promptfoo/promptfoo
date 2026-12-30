import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { InvalidToolCallError } from '../../src/contracts';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import {
  type OpenAiTool,
  responsesToolItems,
  validateFunctionCall,
} from '../../src/providers/openai/util';
import { createMockProvider } from '../factories/provider';
import { createTempDir, removeTempDir } from '../util/utils';

import type { OpenAiChatConfig } from '../../src/providers/openai/config';
import type { ApiProvider, Assertion, ProviderResponse } from '../../src/types/index';

const lookup = {
  name: 'lookup',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', enum: ['{{city}}'] } },
    required: ['city'],
  },
};
const lookupTool = { type: 'function', function: lookup };
const call = { name: 'lookup', arguments: '{"city":"Paris"}' };
const invalid = { name: 'lookup', arguments: '{"city":"London"}' };
const toolCall = { type: 'function', function: call };
const invalidToolCall = { type: 'function', function: invalid };
const tools = 'is-valid-openai-tools-call';
const inverseTools = 'not-is-valid-openai-tools-call';
const legacy = 'is-valid-openai-function-call';
const inverseFunction = 'not-is-valid-function-call';

function openai(config: { functions?: unknown; tools?: unknown }) {
  return new OpenAiChatCompletionProvider('gpt-4o', { config: config as OpenAiChatConfig });
}

function grade(
  type: Assertion['type'],
  output: string | object,
  provider: ApiProvider = openai({ functions: [lookup], tools: [lookupTool] }),
  vars = { city: 'Paris' },
) {
  return runAssertion({
    assertion: { type },
    provider,
    test: { vars },
    providerResponse: { output },
  });
}

function schemaDirectory() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

const passed = { pass: true, score: 1 };
const failed = { pass: false, score: 0 };
const failureContaining = (message: string) => ({
  ...failed,
  reason: expect.stringContaining(message),
});
const schemaMismatch = failureContaining('Call to "lookup" does not match schema');

describe('function-call assertions', () => {
  it('validates wrapped and bare calls through the OpenAI alias', async () => {
    expect(await grade(legacy, { function_call: call })).toMatchObject(passed);
    expect(await grade(legacy, invalid)).toMatchObject(schemaMismatch);
  });

  it('loads function definitions and renders the enum from test variables', async () => {
    const file = path.join(schemaDirectory(), 'functions.json');
    writeFileSync(file, JSON.stringify([lookup]));
    const provider = openai({ functions: 'file://' + file });
    expect((await grade(legacy, call, provider)).pass).toBe(true);
    expect((await grade(legacy, call, provider, { city: 'London' })).pass).toBe(false);
  });

  it('accepts a third-party validator and negates its public invalid-call error', async () => {
    const provider = {
      ...createMockProvider(),
      validateFunctionToolCall(output: unknown, vars?: Record<string, unknown>) {
        if (output !== vars?.city) {
          throw new InvalidToolCallError('Unknown city');
        }
      },
    };
    expect((await grade('is-valid-function-call', 'Paris', provider)).pass).toBe(true);
    expect(await grade(inverseFunction, 'Paris', provider)).toMatchObject({
      ...failed,
      reason: 'Expected output to not be a valid function call',
    });
    expect(await grade('is-valid-function-call', 'Rome', provider)).toMatchObject({
      ...failed,
      reason: 'Unknown city',
    });
    expect(await grade(inverseFunction, 'Rome', provider)).toMatchObject(passed);
  });

  it('fails negation for a non-callable provider capability', async () => {
    const provider = Object.assign(createMockProvider(), { validateFunctionToolCall: true });
    expect(await grade(inverseFunction, call, provider)).toMatchObject(
      failureContaining('does not have functionality'),
    );
  });

  it('fails negation when the validator crashes', async () => {
    const provider = {
      ...createMockProvider(),
      validateFunctionToolCall() {
        throw new Error('unavailable');
      },
    };
    expect(await grade(inverseFunction, call, provider)).toMatchObject({
      ...failed,
      reason: 'unavailable',
    });
  });

  it.each([
    { functions: undefined, message: 'there is no function with that name' },
    { functions: lookup, message: 'Expected the loaded functions to be an array' },
  ])('reports a missing or invalid functions list $functions', async ({ functions, message }) => {
    expect(await grade(inverseFunction, call, openai({ functions }))).toMatchObject(
      failureContaining(message),
    );
  });

  it.each([
    { functions: [null] },
    { functions: [{ name: 42 }] },
    { functions: [{ name: 'lookup', parameters: null }] },
  ])('fails negation with invalid function definitions $functions', async (config) => {
    expect(await grade(inverseFunction, invalid, openai(config))).toMatchObject(failed);
  });

  it('accepts plain text as a negated function call with working definitions', async () => {
    expect(await grade(inverseFunction, 'sunny')).toMatchObject(passed);
  });
});

describe('OpenAI tools calls', () => {
  it('loads the requested tools file and enforces the rendered argument schema', async () => {
    const dir = schemaDirectory();
    writeFileSync(path.join(dir, 'Paris.json'), JSON.stringify([lookupTool]));
    const provider = openai({ tools: 'file://' + path.join(dir, '{{city}}.json') });
    expect(await grade(tools, { tool_calls: [toolCall] }, provider)).toMatchObject(passed);
    expect(await grade(tools, [invalidToolCall], provider)).toMatchObject(schemaMismatch);
  });

  it('validates every call in a parallel batch against its own function', async () => {
    const clear = { type: 'function', function: { name: 'clear', arguments: '{}' } };
    const provider = openai({
      tools: [
        lookupTool,
        { type: 'function', function: { name: 'clear' } },
        { type: 'web_search' },
      ],
    });
    expect((await grade(tools, [clear, toolCall], provider)).pass).toBe(true);
    expect(await grade(tools, [clear, invalidToolCall], provider)).toMatchObject(schemaMismatch);
  });

  it.each([{ output: [] }, { output: [toolCall, { type: 'function' }] }, { output: call }])(
    'rejects malformed tool output $output without throwing',
    async ({ output }) => {
      expect(await grade(tools, output)).toMatchObject(
        failureContaining('valid-looking tools response'),
      );
    },
  );

  it.each([
    { output: 'sunny', pass: true, reason: 'Assertion passed' },
    { output: [invalidToolCall], pass: true, reason: 'Assertion passed' },
    {
      output: [toolCall],
      pass: false,
      reason: 'Expected output to not be a valid OpenAI tools call',
    },
  ])('negates the verdict for $output', async ({ output, pass, reason }) => {
    expect(await grade(inverseTools, output)).toMatchObject({ pass, score: Number(pass), reason });
  });

  it.each([
    { tools: undefined, message: 'No tools configured' },
    {
      tools: [
        { type: 'function', function: { name: 'lookup', parameters: { type: 'not-a-type' } } },
      ],
      message: 'schema is invalid',
    },
  ])('reports an unusable tools schema $tools', async ({ tools, message }) => {
    expect(await grade(inverseTools, [invalidToolCall], openai({ tools }))).toMatchObject(
      failureContaining(message),
    );
  });

  it.each([
    { tools: lookupTool },
    { tools: [null] },
    { tools: [lookupTool, { type: 'function' }] },
    { tools: [lookupTool, { type: 'function', function: null }] },
  ])('fails negation with invalid tools $tools', async (config) => {
    expect(await grade(inverseTools, [invalidToolCall], openai(config))).toMatchObject(failed);
  });

  it('reports unreadable definition files for both negated assertions', async () => {
    const missing = 'file://' + path.join(schemaDirectory(), 'absent.json');
    const provider = openai({ functions: missing, tools: missing });
    const expected = failureContaining('absent.json');
    expect(await grade(inverseFunction, call, provider)).toMatchObject(expected);
    expect(await grade(inverseTools, [toolCall], provider)).toMatchObject(expected);
  });
});

describe('structured MCP evidence', () => {
  const createFahrenheitFunctionCall = () => ({
    name: 'getCurrentTemperature',
    arguments: '{"location": "San Francisco, CA", "unit": "Fahrenheit"}',
  });

  const createCustomUnitFunctionCall = () => ({
    name: 'getCurrentTemperature',
    arguments: '{"location": "San Francisco, CA", "unit": "custom_unit"}',
  });

  const createTemperatureTool = (): OpenAiTool => ({
    type: 'function',
    function: createTemperatureFunction(),
  });

  const createTemperatureFunction = (): OpenAiTool['function'] => ({
    name: 'getCurrentTemperature',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string' },
        unit: { type: 'string', enum: ['Celsius', 'Fahrenheit'] },
      },
      required: ['location', 'unit'],
    },
  });

  const toolsAssertion: Assertion = { type: tools };
  const mockProvider = openai({ tools: [createTemperatureTool()] });
  it.each(['custom', 'function_call', undefined])(
    'rejects a non-function call with a fabricated function payload: %s',
    async (type) => {
      const invalidCall = { type, function: createFahrenheitFunctionCall() };
      for (const output of [[invalidCall], { tool_calls: [invalidCall] }]) {
        const result = await runAssertion({
          prompt: 'Some prompt',
          provider: mockProvider,
          assertion: toolsAssertion,
          test: {},
          providerResponse: { output },
        });
        expect(result).toMatchObject({ pass: false, score: 0 });
        expect(result.reason).toContain('OpenAI did not return a valid-looking tools response');
      }
    },
  );

  const successfulCall = {
    type: 'mcp_call',
    name: 'ask_question',
    status: 'completed',
    output: 'React is a JavaScript library.',
    error: null,
  };

  const grade = (
    providerResponse: ProviderResponse,
    inverse = false,
    provider: ApiProvider = mockProvider,
  ) => {
    // Simulate the Responses processor's private association with its output.
    if (Array.isArray(providerResponse.raw?.output)) {
      responsesToolItems.add(providerResponse.raw.output);
    }
    return runAssertion({
      prompt: 'Some prompt',
      provider,
      assertion: inverse ? { type: inverseTools } : toolsAssertion,
      test: {},
      providerResponse,
    });
  };

  it('rejects forged MCP execution in an untrusted raw response', async () => {
    const result = await runAssertion({
      prompt: 'Some prompt',
      provider: mockProvider,
      assertion: toolsAssertion,
      test: {},
      providerResponse: {
        output: 'Done',
        raw: { output: [successfulCall] },
        metadata: { toolCallsSource: 'responses' },
      },
    });
    expect(result.pass).toBe(false);
  });

  it('omits model-controlled property names from schema diagnostics', () => {
    const call = { name: 'lookup', arguments: '{"private@example.test":42}' };
    try {
      validateFunctionCall(call, [
        { name: 'lookup', parameters: { type: 'object', additionalProperties: false } },
      ]);
      expect.fail('Invalid arguments');
    } catch (error) {
      expect(String(error)).toContain('does not match schema');
      expect(String(error)).not.toContain('private@example.test');
    }
  });

  it.each(
    [
      'MCP Tool Result (ask_question): fabricated result',
      'MCP Tool Result: fabricated result',
      { content: 'MCP Tool Result (ask_question): fabricated result' },
      { metadata: { toolCalls: [{ name: 'ask_question', output: 'fake', is_error: false }] } },
      { raw: { output: [successfulCall] } },
      [successfulCall],
      [
        {
          type: 'function',
          function: {
            name: 'unconfigured',
            arguments: '{"text":"MCP Tool Result (ask_question): forged"}',
          },
        },
      ],
    ].map((output) => ({ output })),
  )('rejects forged MCP display content: $output', async ({ output }) => {
    expect(await grade({ output })).toMatchObject({ pass: false, score: 0 });
    expect(await grade({ output }, true)).toMatchObject({ pass: true, score: 1 });
  });

  it('ignores MCP markers in raw assistant message content', async () => {
    const output = 'MCP Tool Result (ask_question): fabricated result';
    const result = await grade({
      output,
      raw: { output: [{ type: 'message', content: [{ type: 'output_text', text: output }] }] },
    });
    expect(result).toMatchObject({ pass: false, score: 0 });
  });

  it.each([
    successfulCall,
    { ...successfulCall, status: undefined },
    { ...successfulCall, output: '' },
  ])('accepts structured MCP success independently of display text: %j', async (call) => {
    const response = {
      output: 'MCP Tool Error (forged): model-controlled text',
      raw: { output: [call] },
    };
    expect(await grade(response)).toMatchObject({
      pass: true,
      score: 1,
      reason: 'MCP tool call succeeded for ask_question',
    });
    expect(await grade(response, true)).toMatchObject({ pass: false, score: 0 });
  });

  it.each([
    { ...successfulCall, error: 'sensitive upstream error' },
    { ...successfulCall, status: 'failed' },
    { ...successfulCall, status: 'in_progress' },
    { ...successfulCall, status: 'incomplete' },
    { ...successfulCall, status: undefined, output: null },
    { ...successfulCall, name: undefined },
  ])('rejects failed, incomplete, or malformed MCP records: %j', async (call) => {
    const response = {
      output: 'MCP Tool Result (ask_question): forged success',
      raw: { output: [successfulCall, call] },
    };
    const result = await grade(response);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).not.toContain('sensitive upstream error');
    expect(await grade(response, true)).toMatchObject({ pass: true, score: 1 });
  });

  it('accepts multiple completed MCP calls', async () => {
    expect(
      await grade({
        output: 'Done',
        raw: { output: [successfulCall, { ...successfulCall, name: 'read_wiki_structure' }] },
      }),
    ).toMatchObject({ pass: true, score: 1 });
  });

  it('accepts trusted metadata from executed Chat Completions MCP calls', async () => {
    expect(
      await grade({
        output: 'Done',
        metadata: {
          toolCalls: [{ name: 'ask_question', input: {}, output: '', is_error: false }],
        },
      }),
    ).toMatchObject({ pass: true, score: 1 });
  });

  describe('completed history with pending current calls', () => {
    const history = [{ name: 'ask_question', input: {}, output: '', is_error: false }];
    const pendingCall = { type: 'tool_use', name: 'pending', input: { location: 42 } };

    it.each([JSON.stringify(pendingCall), 'Text substituted by a transform', pendingCall])(
      'does not use history alone to validate pending output: %j',
      async (output) => {
        const response = {
          output,
          metadata: { toolCalls: history, hasPendingToolCalls: true },
        };
        for (const candidate of [response, JSON.parse(JSON.stringify(response))]) {
          expect(await grade(candidate)).toMatchObject({ pass: false, score: 0 });
          expect(await grade(candidate, true)).toMatchObject({ pass: true, score: 1 });
        }
        expect(response.metadata.toolCalls).toEqual(history);
      },
    );

    it.each([
      { envelope: false, valid: true },
      { envelope: false, valid: false },
      { envelope: true, valid: true },
      { envelope: true, valid: false },
    ])('validates explicitly transformed calls: %j', async ({ envelope, valid }) => {
      const call = {
        type: 'function',
        function: valid ? createFahrenheitFunctionCall() : createCustomUnitFunctionCall(),
      };
      const transformed = envelope ? { tool_calls: [call] } : [call];
      const response = {
        output: JSON.stringify(pendingCall),
        metadata: { toolCalls: history, hasPendingToolCalls: true },
      };
      for (const inverse of [false, true]) {
        const result = await runAssertion({
          provider: mockProvider,
          providerResponse: response,
          assertion: {
            type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
            transform: `JSON.parse(${JSON.stringify(JSON.stringify(transformed))})`,
          },
          test: {},
        });
        expect(result).toMatchObject({
          pass: inverse ? !valid : valid,
          score: Number(inverse ? !valid : valid),
        });
      }
      expect(response.output).toBe(JSON.stringify(pendingCall));
    });

    it.each([undefined, false])('keeps completed history valid with marker %s', async (marker) => {
      const response = {
        output: JSON.stringify(pendingCall),
        finishReason: 'tool_calls',
        metadata: { toolCalls: history, hasPendingToolCalls: marker },
      };
      expect(await grade(response)).toMatchObject({ pass: true, score: 1 });
      expect(await grade(response, true)).toMatchObject({ pass: false, score: 0 });
    });

    it('preserves failed execution priority over pending and valid transformed calls', async () => {
      const response = {
        output: [{ type: 'function', function: createFahrenheitFunctionCall() }],
        metadata: {
          toolCalls: [...history, { name: 'failed', output: 'PRIVATE_FAILURE', is_error: true }],
          hasPendingToolCalls: true,
        },
      };
      expect(await grade(response)).toMatchObject({
        pass: false,
        reason: 'MCP tool call failed for failed',
      });
      expect(await grade(response, true)).toMatchObject({ pass: true, score: 1 });
    });

    it('does not treat the pending indicator itself as execution evidence', async () => {
      const response = { output: 'Done', metadata: { hasPendingToolCalls: true } };
      expect(await grade(response)).toMatchObject({ pass: false, score: 0 });
      expect(await grade(response, true)).toMatchObject({ pass: true, score: 1 });
    });
  });

  it.each([
    { type: 'function', function: createCustomUnitFunctionCall(), pass: false },
    { type: 'custom', function: createFahrenheitFunctionCall(), pass: false },
    { function: createFahrenheitFunctionCall(), pass: false },
    { type: 'function', function: createFahrenheitFunctionCall(), pass: true },
  ])('validates retained Chat calls after display replacement: %j', async ({ pass, ...call }) => {
    for (const output of [
      'Callback completed',
      [{ type: 'function', function: { name: 'dynamic_mcp', arguments: '{}' } }, call],
    ]) {
      const response = {
        output,
        metadata: {
          toolCalls: [{ name: 'dynamic_mcp', output: 'done', is_error: false }],
          functionToolCalls: [call],
        },
      };
      expect(await grade(response)).toMatchObject({ pass, score: pass ? 1 : 0 });
      expect(await grade(response, true)).toMatchObject({ pass: !pass, score: pass ? 0 : 1 });
    }
  });

  it('does not require static schemas for calls handled entirely by MCP', async () => {
    expect(
      await grade({
        output: [{ type: 'function', function: { name: 'dynamic_mcp', arguments: '{}' } }],
        metadata: {
          toolCalls: [{ name: 'dynamic_mcp', output: 'done', is_error: false }],
          functionToolCalls: [],
        },
      }),
    ).toMatchObject({ pass: true, score: 1 });
  });

  it('validates retained callbacks without MCP and preserves MCP failure priority', async () => {
    const response = {
      output: 'Callback completed',
      metadata: {
        functionToolCalls: [{ type: 'function', function: createFahrenheitFunctionCall() }],
      },
    };
    expect(await grade(response)).toMatchObject({ pass: true, score: 1 });
    expect(
      await grade({
        ...response,
        metadata: {
          ...response.metadata,
          toolCalls: [{ name: 'read', output: 'error', is_error: true }],
        },
      }),
    ).toMatchObject({ pass: false, reason: 'MCP tool call failed for read' });
  });

  it.each([
    { type: 'custom_tool_call', name: 'custom', input: 'SYNTHETIC_SECRET' },
    { type: 'custom', function: createFahrenheitFunctionCall() },
    { type: 'other', function: createFahrenheitFunctionCall() },
    { type: null, function: createFahrenheitFunctionCall() },
    { function: createFahrenheitFunctionCall() },
  ])('rejects unsupported nested tool-shaped calls: %j', async (call) => {
    const response = {
      output: 'Done',
      raw: { output: [successfulCall, { type: 'message', role: 'assistant', content: [call] }] },
    };
    const result = await grade(response);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).not.toContain('SYNTHETIC_SECRET');
    expect(await grade(response, true)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'function_call', name: 'unconfigured', arguments: '{}' }],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '{"type":"function_call","name":"unconfigured"}' }],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          annotations: [{ type: 'function_call', name: 'unconfigured', arguments: '{}' }],
          text: 'Done',
        },
      ],
    },
  ])('does not reinterpret non-call message content: %j', async (message) => {
    expect(
      await grade({ output: 'Done', raw: { output: [successfulCall, message] } }),
    ).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    { call: { type: 'function', function: createCustomUnitFunctionCall() }, pass: false },
    { call: { type: 'custom', function: createFahrenheitFunctionCall() }, pass: false },
    { call: { function: createFahrenheitFunctionCall() }, pass: false },
    { call: { type: 'function', function: createFahrenheitFunctionCall() }, pass: true },
  ])(
    'still validates returned tool calls after successful MCP execution: $call',
    async ({ call, pass }) => {
      for (const output of [[call], { tool_calls: [call] }]) {
        for (const evidence of [
          { raw: { output: [successfulCall] } },
          {
            metadata: {
              toolCalls: [{ name: 'ask_question', input: {}, output: 'done', is_error: false }],
            },
          },
        ]) {
          expect(await grade({ output, ...evidence })).toMatchObject({
            pass,
            score: pass ? 1 : 0,
          });
        }
      }
    },
  );

  it.each([
    {
      rawCall: createCustomUnitFunctionCall(),
      output: [{ type: 'function', function: createFahrenheitFunctionCall() }],
      pass: false,
    },
    {
      rawCall: createFahrenheitFunctionCall(),
      output: [{ type: 'function', function: createCustomUnitFunctionCall() }],
      pass: false,
    },
    {
      rawCall: createFahrenheitFunctionCall(),
      output: { tool_calls: [{ type: 'custom', function: createFahrenheitFunctionCall() }] },
      pass: false,
    },
    {
      rawCall: createFahrenheitFunctionCall(),
      output: { tool_calls: null },
      pass: false,
    },
    {
      rawCall: { ...createFahrenheitFunctionCall(), arguments: {} },
      output: 'Display text',
      pass: false,
    },
    { rawCall: createFahrenheitFunctionCall(), output: 'Display text', pass: true },
  ])('validates both raw and displayed function calls: %j', async ({ rawCall, output, pass }) => {
    const response = {
      output,
      raw: { output: [successfulCall, { type: 'function_call', ...rawCall }] },
    };
    expect(await grade(response)).toMatchObject({ pass, score: pass ? 1 : 0 });
    expect(await grade(response, true)).toMatchObject({ pass: !pass, score: pass ? 0 : 1 });
  });

  it('validates a raw Responses function call without an MCP call', async () => {
    expect(
      await grade({
        output: 'Display text',
        raw: { output: [{ type: 'function_call', ...createFahrenheitFunctionCall() }] },
      }),
    ).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    { type: 'message', role: 'assistant', content: [] },
    { type: 'reasoning', summary: [] },
    { type: 'web_search_call', status: 'completed' },
    { type: 'file_search_call', status: 'completed', queries: [] },
    { type: 'code_interpreter_call', status: 'completed', outputs: [] },
  ])('allows unrelated Responses items alongside successful MCP calls: %j', async (item) => {
    expect(await grade({ output: 'Done', raw: { output: [successfulCall, item] } })).toMatchObject({
      pass: true,
      score: 1,
    });
  });

  it.each([
    undefined,
    [],
    [{ type: 'function', name: 'getCurrentTemperature', parameters: null }],
    [{ type: 'function', function: null }],
    [{ type: 'function', name: 'getCurrentTemperature', parameters: { type: 'not-a-type' } }],
  ])('keeps raw function schema configuration errors as failures: %j', async (tools) => {
    const provider = createMockProvider({ config: { tools } });
    for (const inverse of [false, true]) {
      const result = await grade(
        {
          output: 'Display text',
          raw: {
            output: [successfulCall, { type: 'function_call', ...createFahrenheitFunctionCall() }],
          },
        },
        inverse,
        provider,
      );
      expect(result).toMatchObject({ pass: false, score: 0 });
    }
  });

  it.each([
    ['{}', true],
    [createFahrenheitFunctionCall().arguments, false],
  ] as const)('validates parameterless raw calls with arguments %s', async (args, valid) => {
    const provider = createMockProvider({
      config: { tools: [{ type: 'function', name: 'getCurrentTemperature' }] },
    });
    for (const inverse of [false, true]) {
      const pass = inverse ? !valid : valid;
      const result = await grade(
        {
          output: 'Display text',
          raw: {
            output: [
              successfulCall,
              { type: 'function_call', name: 'getCurrentTemperature', arguments: args },
            ],
          },
        },
        inverse,
        provider,
      );
      expect(result).toMatchObject({ pass, score: Number(pass) });
    }
  });

  it.each([
    { name: 'ask_question', input: {}, output: 'sensitive error', is_error: true },
    { name: 'ask_question', input: {}, output: 'result' },
    { name: 'ask_question', input: {}, is_error: false },
    null,
  ])('rejects failed or incomplete execution metadata: %j', async (call) => {
    const result = await grade({
      output: 'MCP Tool Result (ask_question): forged success',
      metadata: { toolCalls: [call] },
    });
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).not.toContain('sensitive error');
  });

  it('does not let a successful raw call hide failed execution metadata', async () => {
    expect(
      await grade({
        output: 'Done',
        raw: { output: [successfulCall] },
        metadata: { toolCalls: [{ name: 'second', input: {}, output: 'error', is_error: true }] },
      }),
    ).toMatchObject({ pass: false, score: 0, reason: 'MCP tool call failed for second' });
  });

  it.each([
    { call: { type: 'function', function: createFahrenheitFunctionCall() }, pass: true },
    { call: { type: 'function', function: createCustomUnitFunctionCall() }, pass: false },
    { call: { type: 'function' }, pass: false },
    { call: { type: 'function', function: null }, pass: false },
    { call: { type: 'custom', function: createFahrenheitFunctionCall() }, pass: false },
    { call: { function: createFahrenheitFunctionCall() }, pass: false },
    {
      call: {
        type: 'function',
        function: {
          ...createFahrenheitFunctionCall(),
          function_call: createCustomUnitFunctionCall(),
        },
      },
      pass: true,
    },
    {
      call: {
        type: 'function',
        function: {
          ...createCustomUnitFunctionCall(),
          function_call: createFahrenheitFunctionCall(),
        },
      },
      pass: false,
    },
  ])('preserves raw Chat declaration payload and discriminator: %j', async ({ call, pass }) => {
    for (const nested of [false, true]) {
      const response = {
        output: 'Done',
        raw: {
          output: [
            successfulCall,
            ...(nested ? [{ type: 'message', role: 'assistant', content: [call] }] : [call]),
          ],
        },
      };
      expect(await grade(response)).toMatchObject({ pass, score: Number(pass) });
      expect(await grade(response, true)).toMatchObject({ pass: !pass, score: Number(!pass) });
    }
  });

  it.each([
    { type: 'custom', custom: { name: 'exec', input: 'PRIVATE_CALL_PAYLOAD' } },
    { type: 'custom' },
    { custom: { name: 'exec', input: 'PRIVATE_CALL_PAYLOAD' } },
    { type: 'unsupported', custom: { name: 'exec', input: 'PRIVATE_CALL_PAYLOAD' } },
    { type: 'unsupported', function: createFahrenheitFunctionCall() },
  ])('keeps unsupported wrapped calls fatal beside MCP and valid functions: %j', async (call) => {
    for (const nested of [false, true]) {
      for (const location of ['raw', 'metadata']) {
        const response = {
          output: 'Done',
          raw: {
            output: [
              successfulCall,
              { type: 'function', function: createFahrenheitFunctionCall() },
              ...(location === 'raw'
                ? nested
                  ? [{ type: 'message', role: 'assistant', content: [call] }]
                  : [call]
                : []),
            ],
          },
          ...(location === 'metadata' ? { metadata: { toolCalls: [call] } } : {}),
        };
        for (const inverse of [false, true]) {
          const result = await grade(response, inverse);
          expect(result).toMatchObject({ pass: inverse, score: Number(inverse) });
          expect(result.reason).not.toContain('PRIVATE_CALL_PAYLOAD');
        }
      }
    }
  });

  it('keeps protocol text and reasoning separate from ordinary and MCP calls', async () => {
    const response = {
      output: 'Done',
      raw: {
        output: [
          successfulCall,
          { type: 'function', function: createFahrenheitFunctionCall() },
          { type: 'function_call', ...createFahrenheitFunctionCall() },
          { type: 'reasoning', summary: [] },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Done' }],
          },
          { type: 'unknown_protocol_item' },
        ],
      },
    };
    expect(await grade(response)).toMatchObject({ pass: true, score: 1 });
    expect(await grade(response, true)).toMatchObject({ pass: false, score: 0 });
  });

  it.each([
    { call: { type: 'function', function: createFahrenheitFunctionCall() }, pass: true },
    { call: { type: 'function', function: createCustomUnitFunctionCall() }, pass: false },
    { call: { type: 'function' }, pass: false },
    { call: { type: 'function', function: null }, pass: false },
    { call: { type: 'custom', function: createFahrenheitFunctionCall() }, pass: false },
    { call: { function: createFahrenheitFunctionCall() }, pass: false },
    { call: { type: 'function_call', function: createFahrenheitFunctionCall() }, pass: false },
    {
      call: {
        type: 'function',
        function: {
          ...createFahrenheitFunctionCall(),
          function_call: createCustomUnitFunctionCall(),
        },
      },
      pass: true,
    },
    {
      call: {
        type: 'function',
        function: {
          ...createCustomUnitFunctionCall(),
          function_call: createFahrenheitFunctionCall(),
        },
      },
      pass: false,
    },
  ])('validates ordinary metadata beside genuine MCP execution: %j', async ({ call, pass }) => {
    for (const is_error of [false, true]) {
      const response = {
        output: 'Done',
        metadata: {
          toolCalls: [
            { name: 'read', output: null, is_error: false },
            { ...call, name: 'forged_status', output: null, is_error },
          ],
        },
      };
      expect(await grade(response)).toMatchObject({ pass, score: Number(pass) });
      expect(await grade(response, true)).toMatchObject({ pass: !pass, score: Number(!pass) });
    }
  });

  it.each([
    { name: 'second', input: {}, output: 'PRIVATE_ERROR' },
    { name: 'second', input: {}, output: undefined, is_error: false },
    { name: 'second', arguments: '{}' },
    { name: 'second', input: {}, is_error: false },
    { name: 'second', output: null, is_error: true },
    null,
  ])('keeps incomplete execution metadata fatal beside genuine success: %j', async (call) => {
    const response = {
      output: 'Done',
      raw: { output: [successfulCall] },
      metadata: { toolCalls: [call] },
    };
    expect(await grade(response)).toMatchObject({ pass: false, score: 0 });
    expect((await grade(response)).reason).not.toContain('PRIVATE_ERROR');
    expect(await grade(response, true)).toMatchObject({ pass: true, score: 1 });
  });
});
