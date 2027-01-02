import { expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { call, post, sentJson } from './setup';

const body = { tools: '{{tools}}', tool_choice: '{{tool_choice}}' };
const parameters = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
const tools = [
  { type: 'function', function: { name: 'weather', description: 'Forecast', parameters } },
];
const tool_choice = { type: 'function', function: { name: 'weather' } };
const anthropicTools = [{ name: 'weather', description: 'Forecast', input_schema: parameters }];
const warning = expect.stringContaining('tool_choice is set but tools is empty');

it('renders prompt tools and choice as JSON without an explicit format or dump filter', async () => {
  await call(post(body), 'input', {
    prompt: { raw: 'input', label: 'input', config: { tools, tool_choice } },
    vars: {},
  });
  expect(sentJson()).toEqual({ tools, tool_choice });
});

it('keeps user variables when neither config sets tools or choice', async () => {
  await call(post(body), 'input', {
    prompt: { raw: 'input', label: 'input' },
    vars: { tools: 'custom', tool_choice: 'manual' },
  });
  expect(sentJson()).toEqual({ tools: 'custom', tool_choice: 'manual' });
});

it('renders provider tools and choice in OpenAI format', async () => {
  const warn = vi.spyOn(logger, 'warn');
  await call(post(body, { tools, tool_choice, transformToolsFormat: 'openai' }));
  expect(sentJson()).toEqual({ tools, tool_choice });
  expect(warn).not.toHaveBeenCalledWith(warning);
});

async function googleParameters(parameters: Record<string, unknown>) {
  await call(
    post(
      { tools: '{{tools}}' },
      {
        transformToolsFormat: 'google',
        tools: [{ type: 'function', function: { name: 'lookup', parameters } }],
      },
    ),
  );
  return sentJson().tools[0].functionDeclarations[0].parameters;
}

it('preserves numeric bounds in Google tool requests', async () => {
  expect(
    await googleParameters({
      type: 'object',
      properties: { count: { type: 'integer', minimum: 1, maximum: 10, default: 5 } },
    }),
  ).toEqual({
    type: 'OBJECT',
    properties: { count: { type: 'INTEGER', minimum: 1, maximum: 10 } },
  });
});

it('preserves null-only Google parameters and alternatives over HTTP', async () => {
  const parameters = await googleParameters({
    type: 'object',
    properties: {
      empty: { type: 'null' },
      choice: { anyOf: [{ type: 'integer' }, { $ref: '#/$defs/Empty' }] },
    },
    $defs: { Empty: { type: 'null' } },
  });
  expect(parameters.properties).toEqual({
    empty: { type: 'NULL' },
    choice: { anyOf: [{ type: 'INTEGER' }, { type: 'NULL' }] },
  });
});

it('keeps Google constraints on nested references and their siblings', async () => {
  expect(
    await googleParameters({
      type: 'object',
      minProperties: 1,
      maxProperties: 2,
      properties: {
        tags: { type: 'array', items: { $ref: '#/$defs/Tag', maxLength: 8 } },
        weight: { $ref: '#/$defs/Weight', maximum: 1 },
        choice: { $ref: '#/$defs/Choice' },
      },
      $defs: {
        Tag: { type: 'string', title: 'Tag', minLength: 1, pattern: '^[a-z]+$' },
        Weight: { type: 'number', minimum: 0 },
        Choice: { anyOf: [{ $ref: '#/$defs/Weight' }, { type: 'boolean' }] },
      },
    }),
  ).toEqual({
    type: 'OBJECT',
    minProperties: 1,
    maxProperties: 2,
    properties: {
      tags: {
        type: 'ARRAY',
        items: { type: 'STRING', title: 'Tag', minLength: 1, maxLength: 8, pattern: '^[a-z]+$' },
      },
      weight: { type: 'NUMBER', minimum: 0, maximum: 1 },
      choice: { anyOf: [{ type: 'NUMBER', minimum: 0 }, { type: 'BOOLEAN' }] },
    },
  });
});

it('takes prompt settings over provider settings before converting to Anthropic format', async () => {
  const client = post(body, {
    tools: [{ type: 'function', function: { name: 'other' } }],
    tool_choice: 'auto',
    transformToolsFormat: 'anthropic',
  });
  await call(client, 'input', {
    prompt: { raw: 'input', label: 'input', config: { tools, tool_choice: 'required' } },
    vars: {},
  });
  expect(sentJson()).toEqual({ tools: anthropicTools, tool_choice: { type: 'any' } });
});

it('passes through native Anthropic tools', async () => {
  await call(
    post({ tools: '{{tools}}' }, { tools: anthropicTools, transformToolsFormat: 'anthropic' }),
  );
  expect(sentJson().tools).toEqual(anthropicTools);
});

it.each([{ tools: undefined }, { tools: [] }])(
  'warns about a standalone choice with $tools',
  async ({ tools }) => {
    const warn = vi.spyOn(logger, 'warn');
    await call(
      post(
        { choice: '{{tool_choice}}' },
        { tools, tool_choice: 'required', transformToolsFormat: 'openai' },
      ),
    );
    expect(warn).toHaveBeenCalledWith(warning);
    expect(sentJson().choice).toBe('required');
  },
);
