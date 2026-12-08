import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import { GoogleLiveProvider } from '../../src/providers/google/live';
import { VertexChatProvider } from '../../src/providers/google/vertex';
import { resetAjv } from '../../src/util/json';
import { createTempDir, removeTempDir } from '../util/utils';

import type { Tool } from '../../src/providers/google/types';
import type { ApiProvider } from '../../src/types/index';

function toolsFor(city: string): Tool[] {
  return [
    { googleSearch: {} },
    {
      functionDeclarations: [
        {
          name: 'lookup',
          parameters: {
            type: 'OBJECT',
            properties: { city: { type: 'STRING', enum: [city] } },
            required: ['city'],
            propertyOrdering: ['city'],
          },
        },
        { name: 'clear' },
        { name: 'reset', parameters: { type: 'OBJECT', properties: {} } },
      ],
    },
  ];
}
const tools = toolsFor('{{city}}');
const options = { config: { tools } };
const live = new GoogleLiveProvider('gemini', options);
const parts = [
  { text: 'Checking' },
  { functionCall: { name: 'lookup', args: '{"city":"Paris"}' } },
];
const liveOutput = { toolCall: { functionCalls: [{ name: 'lookup', args: { city: 'Paris' } }] } };

const paris = { city: 'Paris' };
const rome = { city: 'Rome' };
function grade(
  provider: ApiProvider,
  output: string | object,
  vars: Record<string, string> = paris,
  inverse = false,
) {
  return runAssertion({
    assertion: { type: inverse ? 'not-is-valid-function-call' : 'is-valid-function-call' },
    provider,
    test: { vars },
    providerResponse: { output },
  });
}

describe('Google function-call assertions', () => {
  it.each([
    ['AI Studio', new AIStudioChatProvider('gemini', options), parts],
    ['Vertex', new VertexChatProvider('gemini', options), parts],
    ['Live', live, JSON.stringify(liveOutput)],
  ] as const)(
    '%s validates its output format against the rendered tools',
    async (_name, provider, output) => {
      expect(await grade(provider, output)).toMatchObject({ pass: true, score: 1 });
      expect(await grade(provider, output, rome)).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('Call to "lookup"'),
      });
    },
  );

  it.each([
    [{ name: 'lookup' }, false],
    [{ name: 'clear' }, true],
    [{ name: 'clear', args: '{}' }, true],
    [{ name: 'reset' }, true],
    [{ name: 'clear', args: { city: 'Paris' } }, false],
    [{ name: 'reset', args: '{}' }, true],
  ] as const)(
    'checks omitted or supplied arguments for %j before negating',
    async (call, valid) => {
      const output = { toolCall: { functionCalls: [call] } };
      expect(await grade(live, output, paris, true)).toMatchObject({
        pass: !valid,
        score: Number(!valid),
      });
    },
  );

  it.each([
    [{ invalidFormat: true }, 'valid-looking function call'],
    [[{ functionCall: { name: 'missing' } }], 'Called "missing", but there is no function'],
    [[{ functionCall: { name: 'lookup', args: '{}' } }], 'does not match schema'],
  ] as const)('explains why %j failed validation', async (output, reason) => {
    expect(await grade(live, output)).toMatchObject({
      pass: false,
      reason: expect.stringContaining(reason),
    });
  });

  const broken = {
    name: 'broken',
    parameters: { type: 'OBJECT', properties: { code: { type: 'TYPE_UNSPECIFIED' } } },
  };
  const declarations = JSON.stringify([...toolsFor('Paris'), { functionDeclarations: [broken] }]);

  it('validates a serialized call against the file selected by a variable', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'tools.json');
    writeFileSync(file, declarations);
    const provider = new AIStudioChatProvider('gemini', {
      config: { tools: '{{schema}}' as unknown as Tool[] },
    });
    const result = await grade(provider, JSON.stringify(parts), { schema: 'file://' + file });
    expect(result.pass).toBe(true);
  });

  it('validates every Live call against a rendered tool list and compiles only the selected schema', async () => {
    const provider = new GoogleLiveProvider('gemini', { config: { tools: '{{tools}}' } });
    const validate = (...functionCalls: object[]) =>
      grade(provider, { toolCall: { functionCalls } }, { tools: declarations });
    const lookup = { name: 'lookup', args: JSON.stringify(paris) };
    expect((await validate(lookup)).pass).toBe(true);
    expect(await validate(lookup, { name: 'lookup', args: { city: 123 } })).toMatchObject({
      pass: false,
      reason: expect.stringContaining('does not match schema'),
    });
    expect(await validate({ name: 'broken', args: paris })).toMatchObject({
      pass: false,
      reason: expect.stringMatching(
        /Tool schema doesn't compile with ajv:.*reformulate your assertion without is-valid-function-call/,
      ),
    });
  });

  it.each(['canonical', 'legacy'])(
    'resolves declaration conflicts with %s first',
    async (first) => {
      const legacy: Tool = {
        function_declarations: [
          { name: 'other' },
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
      const config = { tools: first === 'canonical' ? [...tools, legacy] : [legacy, ...tools] };
      const provider = new AIStudioChatProvider('gemini', { config });
      expect((await grade(provider, parts)).pass).toBe(true);
      expect(
        await grade(provider, [{ functionCall: { name: 'lookup', args: { id: 1 } } }]),
      ).toMatchObject({
        pass: false,
        reason: expect.stringContaining('does not match schema'),
      });
      expect((await grade(provider, [{ functionCall: { name: 'other', args: {} } }])).pass).toBe(
        true,
      );
    },
  );

  it.each([{ output: [] }, { output: { toolCall: { functionCalls: [] } } }])(
    'treats an empty list of calls as an invalid output $output',
    async ({ output }) => {
      expect(await grade(live, output, paris, true)).toMatchObject({ pass: true, score: 1 });
    },
  );

  it.each([
    { tools: undefined },
    { tools: { functionDeclarations: {} } },
    { tools: [...tools, null] },
    { tools: [...tools, { functionDeclarations: [null] }] },
    { tools: [...tools, { functionDeclarations: {} }] },
  ])('fails negation for missing or malformed declarations $tools', async (config) => {
    const provider = new GoogleLiveProvider('gemini', { config });
    expect(await grade(provider, liveOutput, rome, true)).toMatchObject({
      pass: false,
      score: 0,
    });
  });
});

it.each(['false', 'true'])(
  'validates ordered JSON before and after a Google tool call (relaxed=%s)',
  async (relaxed) => {
    resetAjv();
    await cliState.withEnv({ PROMPTFOO_DISABLE_AJV_STRICT_MODE: relaxed }, async () => {
      const value = {
        type: 'object',
        required: ['city'],
        properties: { city: { type: 'string' } },
        property_ordering: ['city'],
      };
      const json = (type: 'is-json' | 'contains-json', output: string) =>
        runAssertion({
          assertion: { type, value },
          test: {},
          providerResponse: { output },
        });
      expect((await json('is-json', '{"city":"Paris"}')).pass).toBe(true);
      expect((await json('is-json', '{"city":1}')).pass).toBe(false);
      expect((await grade(live, liveOutput)).pass).toBe(true);
      expect((await json('contains-json', 'Answer: {"city":"Paris"}')).pass).toBe(true);
      expect((await json('contains-json', 'Answer: {"city":1}')).pass).toBe(false);
    });
  },
);
