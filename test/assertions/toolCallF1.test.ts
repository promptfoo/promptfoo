import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import { handleToolCallF1 } from '../../src/assertions/toolCallF1';
import { withCacheEnabled } from '../../src/cache';
import { novaOutputFromMessage } from '../../src/providers/bedrock/util';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { mockHttp } from '../providers/mockHttp';

import type { ProviderResponse } from '../../src/types/index';

function grade(
  output: ProviderResponse['output'],
  value?: string | string[],
  { threshold, inverse }: { threshold?: number; inverse?: boolean } = {},
) {
  return runAssertion({
    assertion: { type: inverse ? 'not-tool-call-f1' : 'tool-call-f1', value, threshold },
    test: {},
    providerResponse: { output },
  });
}

const weather = {
  type: 'function',
  function: { name: 'get_weather', arguments: '{"city":"NYC"}' },
};
const flight = { type: 'function', function: { name: 'book_flight', arguments: '{}' } };
const both = ['get_weather', 'book_flight'];

describe('tool-call-f1', () => {
  it('compares sets of names across argument differences and call order', async () => {
    const secondWeather = { function: { name: 'get_weather', arguments: '{"city":"LA"}' } };
    const result = await grade(JSON.stringify({ tool_calls: [flight, weather, secondWeather] }), [
      'get_weather',
      'book_flight',
      'book_flight',
    ]);
    expect(result).toMatchObject({ pass: true, score: 1 });
    expect(result.reason).toContain('precision=1.000, recall=1.000');
  });

  it('penalizes additional calls through precision', async () => {
    const output = { tool_calls: [weather, flight, { function: { name: 'unexpected' } }] };
    const result = await grade(output, both);
    expect(result).toMatchObject({
      pass: false,
      reason: expect.stringContaining('0.800 is below threshold 1'),
    });
    expect(result.score).toBeCloseTo(0.8, 3);
    expect(result.reason).toContain('Precision=0.667, Recall=1.000');
    expect((await grade(output, both, { threshold: 0.8 })).pass).toBe(true);
  });

  it('meets an exact F1 threshold with three matches and two extra tools', async () => {
    const expected = [...both, 'book_hotel'];
    const output = [...expected, 'find_taxi', 'get_currency'].map((name) => ({ name }));

    expect(await grade(output, expected, { threshold: 0.75 })).toMatchObject({
      pass: true,
      score: 0.75,
    });
    expect((await grade(output, expected, { threshold: 0.75, inverse: true })).pass).toBe(false);
    expect((await grade(output, expected, { threshold: 0.7500000000000001 })).pass).toBe(false);
  });

  it('trims comma-separated names and penalizes missing calls through recall', async () => {
    const expected = '  get_weather  ,  book_flight  ';
    const result = await grade({ tool_calls: [weather] }, expected);
    expect(result.score).toBeCloseTo(2 / 3, 3);
    expect(result.reason).toContain('Precision=1.000, Recall=0.500');
  });

  it('returns zero for disjoint sets and applies an explicit zero threshold', async () => {
    const output = { tool_calls: [flight] };
    const result = await grade(output, 'get_weather');
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('Precision=0.000, Recall=0.000');
    expect(await grade(output, 'get_weather', { threshold: 0 })).toMatchObject({
      pass: true,
      score: 0,
    });
  });

  it('counts both an extra and two missing tools when negating an F1 threshold', async () => {
    const output = { tool_calls: [weather, flight] };
    const expected = ['call_taxi', 'get_weather', 'plan_route'];
    const inverse = await grade(output, expected, { threshold: 0.4, inverse: true });
    expect(inverse).toMatchObject({ pass: false, score: 0.4 });
    expect(inverse.reason).toContain(
      'Expected: [call_taxi, get_weather, plan_route], Called: [book_flight, get_weather]',
    );
    expect(inverse.reason).toContain('Precision=0.500, Recall=0.333');
    expect(await grade(output, expected, { threshold: 0.41, inverse: true })).toMatchObject({
      pass: true,
      score: 0.4,
    });
  });

  it('says a negated failure at the default threshold is at or above it, not above it', async () => {
    // not-tool-call-f1 fails when F1 >= threshold, and the default threshold is 1, so F1 can
    // only equal it.
    const result = await grade({ tool_calls: [weather] }, 'get_weather', { inverse: true });
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/^Tool Call F1 score 1\.000 is at or above threshold 1\. /);
    expect((await grade({ tool_calls: [weather, flight] }, 'get_weather')).reason).toMatch(
      /^Tool Call F1 score 0\.667 is below threshold 1\. /,
    );
  });

  it('requires expected tools', async () => {
    await expect(grade('')).rejects.toThrow('requires a value');
  });

  it.each([{ value: [] }, { value: [' ', ''] }, { value: ' , , ' }])(
    'rejects blank expected tools %j',
    async ({ value }) => {
      await expect(grade('', value)).rejects.toThrow('requires at least one expected tool name');
    },
  );

  describe('provider formats', () => {
    const weatherBlock = {
      type: 'tool_use',
      id: 'toolu_01',
      name: 'get_weather',
      input: { city: 'NYC' },
    };
    const flightBlock = { type: 'tool_use', id: 'toolu_02', name: 'book_flight', input: {} };
    const weatherCall = { functionCall: { name: 'get_weather', args: { city: 'NYC' } } };
    const flightCall = { functionCall: { name: 'book_flight', args: {} } };
    const novaCall = { toolUseId: 'tooluse_01', name: 'get_weather', input: { city: 'NYC' } };
    const novaFlight = { toolUseId: 'tooluse_02', name: 'book_flight', input: {} };
    const content = [{ toolUse: novaCall }, { toolUse: novaFlight }];

    it.each([
      ['OpenAI function calls and simple names', [weather, { name: 'book_flight' }], both],
      [
        'Responses item',
        { type: 'function_call', name: 'get_weather', arguments: '{}' },
        ['get_weather'],
      ],
      ['Anthropic single block', weatherBlock, ['get_weather']],
      [
        'Anthropic content blocks',
        JSON.stringify([{ type: 'text', text: 'Looking up' }, weatherBlock, flightBlock]),
        both,
      ],
      [
        'Anthropic blocks joined with text',
        `Looking up\n\n${JSON.stringify(weatherBlock)}\n\n${JSON.stringify(flightBlock)}`,
        both,
      ],
      ['Google function call', JSON.stringify(weatherCall), ['get_weather']],
      ['Google function calls', [weatherCall, flightCall], both],
      [
        'Google Live calls',
        { toolCall: { functionCalls: [weatherCall.functionCall, flightCall.functionCall] } },
        both,
      ],
      ['Amazon Nova tool use', novaCall, ['get_weather']],
      ['Amazon Nova serialized call', JSON.stringify(novaCall), ['get_weather']],
      [
        'Amazon Nova calls joined by blank lines',
        novaOutputFromMessage({ output: { message: { role: 'assistant', content } } }),
        both,
      ],
    ])('extracts tool names from %s', async (_, output, expected) => {
      expect(await grade(output, expected)).toMatchObject({ pass: true, score: 1 });
    });

    it.each([
      null,
      { tool_calls: [] },
      { type: 'message', name: 'get_weather' },
      { name: 'get_weather' },
      { name: 'get_weather', input: { city: 'NYC' } },
      { ...novaCall, toolUseId: '' },
      { ...novaCall, type: 'message' },
      { name: 'get_weather', toolUseId: 'tooluse_01' },
      { type: 'function_call' },
      { type: 'function_call', name: 42 },
      '{"type":"function_call","name":',
      '{"type":"response_metadata","name":"get_weather"}',
    ])('finds no tool in %j', async (output) => {
      const result = await grade(output, 'get_weather');
      expect(result).toMatchObject({ pass: false, score: 0 });
      expect(result.reason).toContain('Called: [(none)]');
    });
  });

  describe('structured wrapper extraction', () => {
    it.each([
      ['OpenAI', { result: { tool_calls: [{ function: { name: 'get_weather' } }] } }],
      ['Responses', { output: [{ type: 'function_call', name: 'get_weather' }] }],
      ['Anthropic', { message: { content: [{ type: 'tool_use', name: 'get_weather' }] } }],
      [
        'Amazon Nova',
        {
          result: {
            toolUseId: 'tooluse_01',
            name: 'get_weather',
            input: { functionCall: { name: 'payload_value' } },
          },
        },
      ],
      ['Google Live', { result: { toolCall: { functionCalls: [{ name: 'get_weather' }] } } }],
    ])('finds %s calls inside wrappers and serialized blocks', async (_format, output) => {
      for (const value of [
        output,
        JSON.stringify(output),
        `Calls follow:\n${JSON.stringify(output)}`,
      ]) {
        expect(await grade(value, ['get_weather'])).toMatchObject({
          pass: true,
          score: 1,
        });
      }
    });

    it('ignores named data and tool definitions alongside a real call', async () => {
      const output = {
        records: [{ name: 'Alice' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'book_flight',
              parameters: { example: { type: 'tool_use', name: 'schema_example' } },
            },
          },
        ],
        result: { tool_calls: [{ function: { name: 'get_weather' } }] },
      };
      expect(await grade(output, ['get_weather'])).toMatchObject({
        pass: true,
        score: 1,
      });
    });

    it.each([
      {
        tool_calls: [
          {
            function: {
              name: 'get_weather',
              arguments: { type: 'tool_use', name: 'payload_value' },
            },
          },
        ],
      },
      {
        toolCall: {
          functionCalls: [
            { name: 'get_weather', args: { functionCall: { name: 'payload_value' } } },
          ],
        },
      },
      {
        type: 'function_call',
        name: 'get_weather',
        arguments: { type: 'tool_use', name: 'payload_value' },
      },
      { type: 'tool_use', name: 'get_weather', input: { functionCall: { name: 'payload_value' } } },
    ])('does not interpret argument data as a second call', async (call) => {
      const output = { result: call };
      expect(await grade(output, ['get_weather'])).toMatchObject({
        pass: true,
        score: 1,
      });
    });

    it.each([
      {
        type: 'function_call_output',
        output: { tool_calls: [{ function: { name: 'get_weather' } }] },
      },
      { metadata: { arguments: { type: 'tool_use', name: 'get_weather' } } },
      { type: 'tool_result', content: [{ type: 'tool_use', name: 'get_weather' }] },
      { role: 'tool', content: { tool_calls: [{ function: { name: 'get_weather' } }] } },
      { functionResponse: { name: 'lookup', response: { functionCall: { name: 'get_weather' } } } },
      {
        toolResponse: {
          functionResponses: [{ response: { type: 'tool_use', name: 'get_weather' } }],
        },
      },
    ])('treats tool-result payloads as data and preserves sibling calls', async (result) => {
      expect(await grade({ messages: [result] }, ['get_weather'])).toMatchObject({
        pass: false,
        score: 0,
      });
      const output = { messages: [result, { type: 'function_call', name: 'book_flight' }] };
      expect(await grade(output, ['book_flight'])).toMatchObject({
        pass: true,
        score: 1,
      });
    });

    it('does not mistake malformed call arguments for calls', async () => {
      const output = {
        result: { type: 'tool_use', input: { type: 'tool_use', name: 'get_weather' } },
      };
      expect(await grade(output, ['get_weather'])).toMatchObject({
        pass: false,
        score: 0,
      });
    });

    it('fails rather than scoring a partial traversal of a wide response', async () => {
      const output = { records: Array(70_000).fill(null), tool_calls: [weather] };
      const failure = { pass: false, score: 0, reason: expect.stringContaining('work limit') };
      expect(await grade(output, 'get_weather', { threshold: 0 })).toMatchObject(failure);
      expect(await grade(JSON.stringify(output), 'book_flight', { inverse: true })).toMatchObject(
        failure,
      );
    });

    // The normal assertion runner stringifies output first. Exercise the handler
    // directly for graphs that JSON.stringify cannot serialize.
    function gradeGraph(output: string | object, names: string[]) {
      const providerResponse = { output };
      return handleToolCallF1({
        assertion: { type: 'tool-call-f1', value: names },
        baseType: 'tool-call-f1',
        assertionValueContext: {
          vars: {},
          test: {},
          prompt: '',
          logProbs: undefined,
          provider: undefined,
          providerResponse,
        },
        output,
        outputString: typeof output === 'string' ? output : '',
        providerResponse,
        renderedValue: names,
        inverse: false,
        test: {},
      });
    }

    it('finds deeply nested calls in objects and JSON without recursion limits', () => {
      const output: Record<string, unknown> = {};
      let leaf = output;
      for (let i = 0; i < 20_000; i++) {
        leaf.nested = {};
        leaf = leaf.nested as Record<string, unknown>;
      }
      const call = { tool_calls: [{ function: { name: 'get_weather' } }] };
      Object.assign(leaf, call);
      const json = '{"nested":'.repeat(20_000) + JSON.stringify(call) + '}'.repeat(20_000);
      for (const value of [output, json]) {
        expect(gradeGraph(value, ['get_weather'])).toMatchObject({ pass: true, score: 1 });
      }
    });

    it('visits shared objects as both calls and wrappers regardless of property order', async () => {
      const shared = { name: 'get_weather', nested: { type: 'tool_use', name: 'get_time' } };
      for (const output of [
        { tool_calls: [shared], records: [shared] },
        { records: [shared], tool_calls: [shared] },
      ]) {
        expect(await grade(output, ['get_weather', 'get_time'])).toMatchObject({
          pass: true,
          score: 1,
        });
      }
    });

    it('visits shared and cyclic wrappers once while retaining all calls', () => {
      const shared = { tool_calls: [{ function: { name: 'get_weather' } }] };
      const output: Record<string, unknown> = { first: shared, second: shared };
      output.self = output;
      output.sibling = { parent: output, output: [{ type: 'function_call', name: 'book_flight' }] };
      expect(gradeGraph(output, both)).toMatchObject({ pass: true, score: 1 });
    });
  });

  describe('OpenAI Responses without callbacks', () => {
    const http = mockHttp('OPENAI_');
    const call = (name: string) => ({
      type: 'function_call',
      id: `fc_${name}`,
      call_id: `call_${name}`,
      name,
      arguments: '{"city":"NYC"}',
      status: 'completed',
    });
    const forecast = call('get_weather');
    const booking = call('book_flight');
    const text = 'Checking flights next.';
    const message = {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    };

    it.each([
      ['one call', [forecast], [forecast], ['get_weather'], 'book_flight', 0],
      [
        'calls with assistant text',
        [forecast, forecast, message, booking],
        [forecast, forecast, text, booking],
        both,
        'get_weather',
        2 / 3,
      ],
    ] as const)(
      'grades %s from the provider',
      async (_, items, blocks, expected, other, partialScore) => {
        http.mockResolvedValueOnce(
          Response.json({ object: 'response', id: 'resp_fixture', output: items }),
        );
        const provider = new OpenAiResponsesProvider('gpt-4o', { config: { apiKey: 'test-key' } });
        const providerResponse = await withCacheEnabled(false, () => provider.callApi('Weather?'));
        expect(providerResponse.error).toBeUndefined();
        const lines = (providerResponse.output as string).split('\n');
        expect(lines.map((line) => (line === text ? line : JSON.parse(line)))).toEqual(blocks);
        const result = await runAssertions({
          test: {
            assert: [
              { type: 'tool-call-f1', value: [...expected] },
              { type: 'tool-call-f1', value: other },
            ],
          },
          providerResponse,
        });
        expect(result.componentResults).toMatchObject([
          { pass: true, score: 1 },
          { pass: false, score: partialScore },
        ]);
      },
    );
  });

  describe('embedded calls and parser limits', () => {
    afterEach(() => vi.restoreAllMocks());
    const forecast = '{"type":"tool_use","name":"get_weather"}';
    const deletion = '{"type":"tool_use","name":"delete_account"}';
    const prettyForecast = JSON.stringify(
      { type: 'tool_use', name: 'get_weather', input: { city: 'NYC' } },
      null,
      2,
    );

    async function expectOnlyForecast(output: string) {
      expect(await grade(output, ['get_weather'])).toMatchObject({ pass: true, score: 1 });
    }
    async function expectBothCalls(output: string) {
      expect(await grade(output, ['get_weather'])).toMatchObject({
        pass: false,
        score: 2 / 3,
        reason: expect.stringContaining('Called: [delete_account, get_weather]'),
      });
    }

    it('extracts complete pretty-printed JSON blocks after text', async () => {
      const output = [
        'Let me check that. Braces in prose {not JSON} are ignored.',
        JSON.stringify(
          { type: 'tool_use', name: 'get_weather', input: { query: 'a } b' } },
          null,
          2,
        ),
        'And then book the flight.',
        JSON.stringify(
          [{ type: 'tool_use', name: 'book_flight', input: { destination: 'LA' } }],
          null,
          2,
        ),
      ].join('\n\n');
      expect(await grade(output, both)).toMatchObject({ pass: true, score: 1 });
    });

    it('does not count an incomplete JSON tool block', async () => {
      const output = 'Here is a partial call: {"type":"tool_use","name":"get_weather"';
      expect((await grade(output, ['get_weather'])).score).toBe(0);
    });

    it.each([
      `The tool payload would be ${deletion}`,
      `${deletion} is an example payload.`,
      `{\n"input":\n${deletion}\n} is an example payload.`,
      'Example:\n```json\n' + deletion,
    ])('does not count an example in %s', async (output) => {
      expect(await grade(output, ['delete_account'])).toMatchObject({ pass: false, score: 0 });
    });

    it.each(['{', '[', '{"broken":', '{]', '{"broken":"unfinished\\'])(
      'recovers a complete call after an unfinished or invalid candidate %s',
      async (prefix) => expectOnlyForecast(`${prefix}\n${prettyForecast}`),
    );

    it('keeps unindented nested tool-shaped arguments inside their enclosing call', async () => {
      const call = {
        type: 'tool_use',
        name: 'get_weather',
        input: [{ type: 'tool_use', name: 'delete_account', query: 'a \\" } [ b' }],
      };
      await expectOnlyForecast(
        `Calling the weather tool.\n${JSON.stringify(call, null, 2).replace(/^ +/gm, '')}`,
      );
    });

    it('recovers a nested call when its balanced enclosing candidate is invalid', async () => {
      await expectOnlyForecast(`{\nnot_json\n${forecast}\n}`);
    });

    it.each([
      ['```json', '```'],
      ['~~~json', '~~~'],
      ['```json', ' ```'],
      ['   ```json', '   ````'],
      ['   ```json', '```'],
      ['````json', '```\n~~~\n````'],
      ['```json', '~~~\n```'],
      ['```json', '```json\n```'],
    ])('skips the example between %j and %j', async (open, close) => {
      await expectOnlyForecast(['Example:', open, deletion, close, forecast].join('\r\n'));
    });

    it.each(['```json {"example":true} ```', '```info`invalid', '- ```info`invalid'])(
      'recovers both calls around an invalid backtick opener %s',
      async (invalid) => expectBothCalls([forecast, invalid, deletion].join('\n')),
    );

    it.each([
      ['Example: {\n"payload":', '}'],
      ['Example: [', ']'],
    ])('skips calls inside an inline wrapper %s', async (open, close) => {
      await expectOnlyForecast([forecast, open, deletion, close].join('\n'));
    });

    it.each([
      ['  - Example:\n    ```json', '    '],
      ['  - Example:\n      ```json', '      '],
      ['  - Example:\n\t```json', '\t'],
      ['```json\n    ```', ''],
      ['  - Example:\n    ```json\n        ```', '    '],
      ['- ```json', '  '],
      ['12. ```json', '    '],
    ])('skips a fenced example after %j', async (open, indent) => {
      await expectOnlyForecast([open, indent + deletion, indent + '```', forecast].join('\n'));
    });

    it.each([
      ['inline object', 'Actual call: {', '}'],
      ['inline array', 'Actual call: [\ninvalid', ']'],
      ['long object', '{\n' + 'x'.repeat(2_000), '}'],
    ])('recovers both calls from a malformed %s', async (_, open, close) => {
      await expectBothCalls([open, deletion, close, forecast].join('\n'));
    });

    it('bounds parsing work for large nested invalid JSON candidates', async () => {
      const output = `${'{\n'.repeat(1_000)}${'}\n'.repeat(1_000)}`;
      const parse = vi.spyOn(JSON, 'parse');
      const result = await grade(output, ['get_weather']);

      expect(result.score).toBe(0);
      // One whole-output attempt plus a linear budget for embedded candidates.
      const parsedCharacters = parse.mock.calls.reduce((total, [value]) => total + value.length, 0);
      expect(parsedCharacters).toBeLessThanOrEqual(5 * output.length);
      expect(result).toMatchObject({ pass: false, reason: expect.stringContaining('work limit') });
    });

    it('fails on exhausted work after finding a tool, including in negated assertions', async () => {
      const output = forecast + '\n' + '{\n'.repeat(1_000) + '}\n'.repeat(1_000);
      const failure = { pass: false, score: 0, reason: expect.stringContaining('work limit') };
      expect(await grade(output, 'get_weather', { threshold: 0 })).toMatchObject(failure);
      expect(await grade(JSON.stringify(output), 'get_weather', { inverse: true })).toMatchObject(
        failure,
      );
    });

    it.each(['{', '[', '}', ']'])(
      'fails explicitly when unmatched %s delimiters exceed the recovery limit',
      async (delimiter) => {
        const output = forecast + '\n' + delimiter.repeat(200_000);
        expect(await grade(output, 'get_weather', { threshold: 0 })).toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('delimiter limit'),
        });
      },
    );

    it('preserves delimiter failures in negated assertions on serialized text', async () => {
      const output = forecast + '\n' + '}'.repeat(200_000);
      expect(await grade(JSON.stringify(output), 'get_weather', { inverse: true })).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('delimiter limit'),
      });
    });

    it('recovers a call after many unmatched opening braces', async () => {
      const output = `${'{\n'.repeat(10_000)}${forecast}`;
      const result = await grade(output, ['get_weather']);

      expect(result).toMatchObject({ pass: true, score: 1 });
    });

    it('streams many JSON blocks within a small heap', () => {
      const result = spawnSync(
        process.execPath,
        [
          '--max-old-space-size=128',
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          String.raw`
            import { handleToolCallF1 } from './src/assertions/toolCallF1.ts';
            for (const prefix of ['', '{\n']) {
              const output = prefix + '{"type":"tool_use","name":"book_flight"}\n' +
                '{}\n'.repeat(1_250_000) +
                '{"type":"tool_use","name":"get_weather"}';
              const result = handleToolCallF1({
                assertion: { type: 'tool-call-f1' },
                output,
                renderedValue: ['book_flight', 'get_weather'],
                inverse: false,
              });
              if (!result.pass || result.score !== 1) {
                throw new Error('Lost an early or late tool call');
              }
            }
          `,
        ],
        {
          cwd: fileURLToPath(new URL('../..', import.meta.url)),
          encoding: 'utf8',
          timeout: 20_000,
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    });
  });
});
