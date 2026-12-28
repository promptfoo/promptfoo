import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { InvalidToolCallError } from '../../src/contracts';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { createMockProvider } from '../factories/provider';
import { createTempDir, removeTempDir } from '../util/utils';

import type { OpenAiChatConfig } from '../../src/providers/openai/config';
import type { ApiProvider, Assertion } from '../../src/types/index';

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

it('never accepts MCP display text or discloses an error body', async () => {
  const content = 'MCP Tool Result (clock): noon\nMCP Tool Error (private): sensitive';
  expect(await grade(tools, 'MCP Tool Result (clock): noon')).toMatchObject(failed);
  const error = await grade(tools, { content });
  expect(error).toMatchObject(failureContaining('MCP tool error'));
  expect(error.reason).not.toMatch(/private|sensitive/);
  expect(await grade(inverseTools, content)).toMatchObject(passed);
  expect(await grade(tools, { content, tool_calls: [toolCall] })).toMatchObject(passed);
  expect(await grade(tools, [{ function: { ...invalid, function_call: call } }])).toMatchObject(
    schemaMismatch,
  );
});

it('rejects missing, non-JSON and skipped array entries without coercion', async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const skipped = Object.assign([null], { [Symbol.iterator]: function* () {} });
  for (const output of [
    undefined,
    null,
    { value: 1n },
    circular,
    skipped,
    new Array(1),
    Object.setPrototypeOf(new Array(1), [toolCall]),
    [{ ...toolCall, type: 'mcp_call' }],
    {
      get tool_calls() {
        throw new Error('private getter');
      },
    },
  ]) {
    expect(
      await runAssertion({
        assertion: { type: tools },
        test: {},
        provider: openai({ tools: [lookupTool] }),
        providerResponse: { output },
      }),
    ).toMatchObject(failed);
  }
});

it('validates structured calls against flat Responses function definitions', async () => {
  const provider = createMockProvider({ config: { tools: [{ type: 'function', ...lookup }] } });
  expect(await grade(tools, [toolCall], provider)).toMatchObject(passed);
  expect(await grade(tools, [invalidToolCall], provider)).toMatchObject(schemaMismatch);
});
