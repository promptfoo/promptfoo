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

  it.each(['#', '#/'])('treats $id "%s" as anonymous after a parameterless tool', async ($id) => {
    const ping = { type: 'function', function: { name: 'ping' } };
    const pingCall = { type: 'function', function: { name: 'ping', arguments: '{}' } };
    const parameters = { ...lookup.parameters, $id };
    const provider = openai({
      tools: [ping, { ...lookupTool, function: { ...lookup, parameters } }],
    });

    expect(await grade(tools, [pingCall, toolCall], provider)).toMatchObject(passed);
    expect(await grade(tools, [pingCall, invalidToolCall], provider)).toMatchObject(schemaMismatch);
  });

  it('validates repeated calls and later rows against the same named tool schema', async () => {
    const parameters = { ...lookup.parameters, $id: 'https://example.test/lookup' };
    const provider = openai({ tools: [{ ...lookupTool, function: { ...lookup, parameters } }] });

    expect(await grade(tools, [toolCall, toolCall], provider)).toMatchObject(passed);
    expect(await grade(tools, [toolCall], provider)).toMatchObject(passed);
    expect(await grade(tools, [toolCall, invalidToolCall], provider)).toMatchObject(schemaMismatch);
    expect(await grade(inverseTools, [toolCall, invalidToolCall], provider)).toMatchObject(passed);
  });

  it('rejects malformed nested and top-level schemas without reserving their ID', async () => {
    const valid = { ...lookup.parameters, $id: 'https://example.test/invalid-lookup' };
    const malformed = { ...valid, required: ['city', 'city'] };
    const providerFor = (parameters: object) =>
      openai({ tools: [{ ...lookupTool, function: { ...lookup, parameters } }] });
    const invalidSchema = failureContaining('schema is invalid');

    expect(await grade(tools, [toolCall], providerFor({ allOf: [malformed] }))).toMatchObject(
      invalidSchema,
    );
    expect(await grade(tools, [toolCall], providerFor(malformed))).toMatchObject(invalidSchema);
    expect(await grade(inverseTools, [invalidToolCall], providerFor(malformed))).toMatchObject(
      invalidSchema,
    );
    expect(await grade(tools, [toolCall], providerFor(valid))).toMatchObject(passed);
  });

  it('does not reuse a nested validator from an unrelated anonymous schema', async () => {
    const first = { $id: 'https://example.test/first', type: 'object' };
    const second = { $id: 'https://example.test/second', type: 'object', required: ['other'] };
    const check = (parameters: object) =>
      grade(
        tools,
        [toolCall],
        openai({ tools: [{ ...lookupTool, function: { ...lookup, parameters } }] }),
      );

    expect(await check({ allOf: [first] })).toMatchObject(passed);
    expect(await check(first)).toMatchObject(failureContaining('anonymous parent'));
    expect(await check({ $id: '#/allOf/0', type: 'object' })).toMatchObject(passed);
    expect(await check({ allOf: [second] })).toMatchObject(schemaMismatch);
    expect(await check({ $id: 'https://example.test/ref', $ref: second.$id })).toMatchObject(
      schemaMismatch,
    );
  });

  it('rejects a conflicting rendered $id even under negation', async () => {
    const parameters = { ...lookup.parameters, $id: 'https://example.test/rendered-lookup' };
    const provider = openai({ tools: [{ ...lookupTool, function: { ...lookup, parameters } }] });

    expect(await grade(tools, [toolCall], provider)).toMatchObject(passed);
    expect(await grade(inverseTools, [toolCall], provider, { city: 'London' })).toMatchObject(
      failureContaining('Conflicting JSON schema'),
    );
    expect(await grade(tools, [toolCall], provider)).toMatchObject(passed);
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

describe('MCP tool results', () => {
  const results =
    'Response:\nMCP Tool Result (weather.get-current): sunny\nMCP Tool Result (clock): noon';

  it('identifies the first successful tool within mixed results', async () => {
    expect(await grade(tools, { output: results })).toMatchObject({
      ...passed,
      reason: 'MCP tool call succeeded for weather.get-current',
    });
    expect(await grade(inverseTools, results)).toMatchObject(failed);
  });

  it('gives a later error precedence and preserves the tool diagnostic', async () => {
    const output = results + '\nMCP Tool Error (clock): connection failed: timeout (10s)';
    expect(await grade(tools, output)).toMatchObject({
      ...failed,
      reason: 'MCP tool call failed for clock: connection failed: timeout (10s)',
    });
    expect(await grade(inverseTools, output)).toMatchObject(passed);
  });

  it('fails when the MCP error has no parseable name', async () => {
    expect(await grade(tools, 'MCP Tool Error')).toMatchObject(failureContaining('unknown'));
  });
});

it('validates structured calls against flat Responses function definitions', async () => {
  const provider = createMockProvider({ config: { tools: [{ type: 'function', ...lookup }] } });
  expect(await grade(tools, [toolCall], provider)).toMatchObject(passed);
  expect(await grade(tools, [invalidToolCall], provider)).toMatchObject(schemaMismatch);
});
