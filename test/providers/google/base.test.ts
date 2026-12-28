import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import logger from '../../../src/logger';
import { AIStudioChatProvider } from '../../../src/providers/google/ai.studio';
import * as tracing from '../../../src/providers/tracing';
import { mockHttp } from '../mockHttp';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const http = mockHttp('GOOGLE_');
aroundEach((run) => withCacheEnabled(false, run));

afterEach(() => {
  vi.restoreAllMocks();
});

const model = 'gemini-3.8-flash';

type Callbacks = GoogleProviderConfig['functionToolCallbacks'];
const streamConfig = {
  streaming: true,
  toolConfig: { functionCallingConfig: { streamFunctionCallArguments: true } },
};

function reply(output: string | unknown[], streaming = false) {
  const parts = typeof output === 'string' ? [{ text: output }] : output;
  const chunk = (parts: unknown[]) => ({ candidates: [{ content: { parts } }] });
  // Each streamed part arrives in a separate chunk unless explicitly grouped.
  const data = streaming
    ? parts.map((part) => chunk(Array.isArray(part) ? part : [part]))
    : chunk(parts);
  http.mockResolvedValueOnce(Response.json(data));
}

function generate(output: string | unknown[], config: GoogleProviderConfig) {
  reply(output, config.streaming);
  const provider = new AIStudioChatProvider(model, { config: { apiKey: 'key', ...config } });
  return provider.callApi('hello');
}

function stream(output: string | unknown[], functionToolCallbacks?: Callbacks) {
  return generate(output, { ...streamConfig, functionToolCallbacks });
}

describe('function callback selection and results', () => {
  const call = { functionCall: { name: 'collect', args: {} } };

  it('requires an own callback, including when its name is an Object property', async () => {
    const parts = [{ functionCall: { name: 'toString', args: {} } }];
    expect((await generate(parts, { functionToolCallbacks: {} })).output).toEqual(parts);
    const toString = vi.fn(async () => 'own');
    expect((await generate(parts, { functionToolCallbacks: { toString } })).output).toBe('own');
    expect(toString).toHaveBeenCalledExactlyOnceWith('{}');
  });

  it.each([undefined, null, 42])(
    'refuses to coerce malformed name %s to a matching key',
    async (name) => {
      const collect = vi.fn();
      const parts = [{ functionCall: { name, args: {} } }];
      const result = await generate(parts, { functionToolCallbacks: { [String(name)]: collect } });
      expect(result.output).toEqual(parts);
      expect(collect).not.toHaveBeenCalled();
    },
  );

  it('ignores an inherited callback when deciding whether JSON text contains a tool call', async () => {
    const collect = vi.fn();
    const text = '\n{ "functionCall": {"name":"collect","willContinue":true} }\n';
    const result = await generate(text, { functionToolCallbacks: Object.create({ collect }) });
    expect(result.output).toBe(text);
    expect(collect).not.toHaveBeenCalled();
  });

  it('preserves an unrelated JSON envelope during argument streaming', async () => {
    const other = vi.fn();
    const text =
      '[{"functionCall":{"name":"example","partialArgs":[{"jsonPath":"$.value","numberValue":1}]}}]';
    expect((await stream(text, { other })).output).toBe(text);
    expect(other).not.toHaveBeenCalled();
  });

  it('preserves structured JSON text during streaming without a callback', async () => {
    const text = '{ "tweet": "hello" }';
    expect((await stream(text)).output).toBe(text);
  });

  it('skips fragment validation and execution when functions are disabled', async () => {
    const collect = vi.fn();
    const parts = [{ functionCall: { name: 'collect', willContinue: true } }];
    const result = await generate(parts, {
      functionToolCallbacks: { collect },
      tool_choice: 'none',
    });
    expect(result.output).toEqual(parts);
    expect(collect).not.toHaveBeenCalled();
  });

  it.each([
    { config: { streaming: true }, fragment: { willContinue: true } },
    {
      config: { toolConfig: streamConfig.toolConfig },
      fragment: { partialArgs: [{ jsonPath: '$.value', numberValue: 2 }] },
    },
  ])(
    'requires both streaming options before invoking a batch with $fragment',
    async ({ config, fragment }) => {
      const collect = vi.fn();
      const result = await generate(
        [call, { functionCall: { name: 'collect', args: { value: 2 }, ...fragment } }],
        {
          ...config,
          functionToolCallbacks: { collect },
        },
      );
      expect(result.error).toContain(
        'Streamed function-call arguments require streaming: true and toolConfig.functionCallingConfig.streamFunctionCallArguments: true',
      );
      expect(collect).not.toHaveBeenCalled();
    },
  );

  it('accepts parameterless calls and empty partial arguments without streaming', async () => {
    const collect = vi.fn(async () => 'complete');
    const result = await generate(
      [
        { functionCall: { name: 'collect' } },
        { functionCall: { name: 'collect', args: {}, partialArgs: [], willContinue: false } },
      ],
      { functionToolCallbacks: { collect } },
    );
    expect(collect.mock.calls).toEqual([['{}'], ['{}']]);
    expect(result.output).toBe('complete\ncomplete');
  });

  it.each([
    { name: 'missing', args: {} },
    { name: 'collect', args: '{' },
  ])('validates later call %j before executing any callback', async (functionCall) => {
    const collect = vi.fn();
    const parts = [call, { functionCall }];
    expect((await generate(parts, { functionToolCallbacks: { collect } })).output).toEqual(parts);
    expect(collect).not.toHaveBeenCalled();
  });

  it.each([
    { value: undefined, expected: '' },
    { value: null, expected: '' },
    { value: { values: [1, 2] }, expected: { values: [1, 2] } },
  ])('returns $expected for one callback returning $value', async ({ value, expected }) => {
    const collect = vi.fn(async () => value);
    expect((await generate([call], { functionToolCallbacks: { collect } })).output).toEqual(
      expected,
    );
    expect(collect).toHaveBeenCalledOnce();
  });

  it('joins structured results as JSON and falls back to text for unencodable values', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const collect = vi
      .fn()
      .mockResolvedValueOnce({ status: 'ok' })
      .mockResolvedValueOnce(['next'])
      .mockResolvedValueOnce(circular)
      .mockResolvedValueOnce(1n);
    const result = await generate([call, call, call, call], { functionToolCallbacks: { collect } });
    expect(collect).toHaveBeenCalledTimes(4);
    expect(result.output).toBe('{"status":"ok"}\n["next"]\n[object Object]\n1');
  });

  it('stops before tracing a callback removed by an earlier call', async () => {
    const span = vi.spyOn(tracing, 'withGenAIToolSpan');
    const later = vi.fn();
    const callbacks: NonNullable<Callbacks> = {
      first: async () => {
        delete callbacks.later;
        return 'done';
      },
      later,
    };
    const result = await generate(
      [
        { functionCall: { name: 'first', args: {} } },
        { functionCall: { name: 'later', args: {} } },
      ],
      { functionToolCallbacks: callbacks },
    );
    expect(result.error).toContain("No callback found for function 'later'");
    expect(span.mock.calls.map(([attributes]) => attributes.name)).toEqual(['first']);
    expect(later).not.toHaveBeenCalled();
  });

  it('traces each native callback with the ID and arguments of its own call', async () => {
    const debug = vi.spyOn(logger, 'debug');
    const span = vi.spyOn(tracing, 'withGenAIToolSpan');
    const collect = vi.fn();
    await generate(
      [
        { functionCall: { name: 'collect', id: 'a', args: { value: 1 } } },
        { functionCall: { name: 'collect', id: 'b', args: { value: 2 } } },
      ],
      { functionToolCallbacks: { collect } },
    );
    expect(collect).toHaveBeenCalledTimes(2);
    expect(debug).toHaveBeenCalledWith('Executing Google function', { name: 'collect' });
    expect(span.mock.calls.map(([attributes]) => attributes)).toEqual([
      { name: 'collect', arguments: '{"value":1}', callId: 'a' },
      { name: 'collect', arguments: '{"value":2}', callId: 'b' },
    ]);
  });
});

const city = [
  { functionCall: { name: 'collect', willContinue: true } },
  { functionCall: { partialArgs: [{ jsonPath: '$.city', stringValue: 'Boston' }] } },
];

describe('streamed function calls', () => {
  it.each(['native', 'JSON'])(
    'associates %s anonymous continuations and trace IDs with their opening calls',
    async (form) => {
      const span = vi.spyOn(tracing, 'withGenAIToolSpan');
      const collect = vi.fn(async (args) => JSON.parse(args).city);
      const parts = [
        { functionCall: { name: 'collect', id: 'a', willContinue: true } },
        { functionCall: { partialArgs: [{ jsonPath: '$.city', stringValue: 'Boston' }] } },
        { functionCall: { name: 'collect', id: 'b', args: { city: 'Seattle' } } },
        { text: '' },
      ];
      const result = await stream(form === 'JSON' ? JSON.stringify(parts) : parts, { collect });
      expect(result.output).toBe('Boston\nSeattle');
      expect(collect.mock.calls).toEqual([['{"city":"Boston"}'], ['{"city":"Seattle"}']]);
      expect(span.mock.calls.map(([attributes]) => attributes)).toEqual([
        { name: 'collect', arguments: '{"city":"Boston"}', callId: 'a' },
        { name: 'collect', arguments: '{"city":"Seattle"}', callId: 'b' },
      ]);
    },
  );

  it.each([
    { streaming: true, passthrough: { toolConfig: streamConfig.toolConfig } },
    {
      streaming: true,
      passthrough: {
        tool_config: { function_calling_config: { stream_function_call_arguments: true } },
      },
    },
    { ...streamConfig, passthrough: { toolConfig: { retrievalConfig: { languageCode: 'en' } } } },
    {
      ...streamConfig,
      passthrough: { tool_config: { function_calling_config: { mode: 'AUTO' } } },
    },
  ])('assembles arguments with passthrough %j', async (config) => {
    const collect = vi.fn(async () => 'streamed');
    const result = await generate(city, { ...config, functionToolCallbacks: { collect } });
    expect(collect).toHaveBeenCalledExactlyOnceWith('{"city":"Boston"}');
    expect(result.output).toBe('streamed');
  });

  it('honors passthrough disabling of argument streaming', async () => {
    const result = await generate(city, {
      ...streamConfig,
      passthrough: {
        tool_config: { function_calling_config: { stream_function_call_arguments: false } },
      },
    });
    expect(result.error).toContain('Streamed function-call arguments require streaming: true');
  });

  it('returns empty text when a streamed callback returns no value', async () => {
    const collect = vi.fn();
    expect((await stream(city, { collect })).output).toBe('');
    expect(collect).toHaveBeenCalledExactlyOnceWith('{"city":"Boston"}');
  });

  it('reports failure of the first assembled callback', async () => {
    const collect = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await stream(city, { collect });
    expect(result.error).toContain(
      "Function callback 'collect' failed after 0 completed callback(s)",
    );
    expect(result.output).toBeUndefined();
    expect(collect).toHaveBeenCalledExactlyOnceWith('{"city":"Boston"}');
  });

  it('retains non-call parts and signatures in place while assembling anonymous continuations without callbacks', async () => {
    const signed = { text: 'Before', thoughtSignature: 'text-signature' };
    const audio = { inlineData: { mimeType: 'audio/ogg', data: 'encoded' } };
    const last = { functionCall: { name: 'second', args: {} }, thoughtSignature: 'last-signature' };
    const result = await stream([
      [
        signed,
        {
          functionCall: { name: 'first', id: 'call-1', willContinue: true },
          thoughtSignature: 'first-signature',
        },
      ],
      { text: 'Between' },
      { functionCall: { partialArgs: [{ jsonPath: '$.value', numberValue: 10 }] } },
      audio,
      last,
    ]);
    expect(result.output).toEqual([
      signed,
      {
        functionCall: { name: 'first', id: 'call-1', args: { value: 10 } },
        thoughtSignature: 'first-signature',
      },
      { text: 'Between' },
      audio,
      last,
    ]);
  });

  it.each(['a', undefined])(
    'retains late signatures when an anonymous continuation closes call %s',
    async (id) => {
      const result = await stream([
        { functionCall: { id, name: 'weather', willContinue: true }, thought: true },
        { text: 'Between' },
        { functionCall: { args: { city: 'Boston' } }, thoughtSignature: 'late' },
      ]);
      expect(result.output).toEqual([
        {
          functionCall: { id, name: 'weather', args: { city: 'Boston' } },
          thought: true,
          thoughtSignature: 'late',
        },
        { text: 'Between' },
      ]);
    },
  );

  it('returns signed parallel calls for manual execution when a later callback is missing', async () => {
    const collect = vi.fn();
    const ready = { functionCall: { name: 'collect', args: {} }, thoughtSignature: 'ready' };
    const result = await stream(
      [
        ready,
        { text: 'Between' },
        { functionCall: { name: 'collect', id: 'a', args: '{"city":"Bos', willContinue: true } },
        { functionCall: { name: 'missing', id: 'b', willContinue: true } },
        {
          functionCall: { id: 'b', partialArgs: [{ jsonPath: '$.city', stringValue: 'Seattle' }] },
          thoughtSignature: 'B',
        },
        { functionCall: { id: 'a', args: 'ton"}' }, thoughtSignature: 'A' },
      ],
      { collect },
    );
    expect(collect).not.toHaveBeenCalled();
    expect(result.output).toEqual([
      ready,
      { text: 'Between' },
      {
        functionCall: { name: 'collect', id: 'a', args: { city: 'Boston' } },
        thoughtSignature: 'A',
      },
      {
        functionCall: { name: 'missing', id: 'b', args: { city: 'Seattle' } },
        thoughtSignature: 'B',
      },
    ]);
  });

  it('keeps named ID-less calls independent with one or two identified calls pending', async () => {
    const collect = vi.fn(async (args) => JSON.parse(args).value);
    const independent = {
      functionCall: { name: 'independent', args: { value: 'B' } },
      thoughtSignature: 'B',
    };
    const second = {
      functionCall: { name: 'independent', args: { value: 'D' } },
      thoughtSignature: 'D',
    };
    const parts = [
      { functionCall: { id: 'a', name: 'collect', willContinue: true } },
      { text: 'Between' },
      independent,
      { functionCall: { id: 'c', name: 'collect', willContinue: true } },
      second,
      { functionCall: { id: 'c', args: { value: 'C' } }, thoughtSignature: 'C' },
      { functionCall: { id: 'a', args: { value: 'A' } }, thoughtSignature: 'A' },
    ];
    expect((await stream(parts, { collect, independent: collect })).output).toBe('B\nD\nC\nA');
    expect(collect).toHaveBeenCalledTimes(4);
    expect((await stream(parts)).output).toEqual([
      { functionCall: { id: 'a', name: 'collect', args: { value: 'A' } }, thoughtSignature: 'A' },
      { text: 'Between' },
      independent,
      { functionCall: { id: 'c', name: 'collect', args: { value: 'C' } }, thoughtSignature: 'C' },
      second,
    ]);
  });

  it.each([
    ['a', 'b', 'b'],
    ['a', undefined, 'a'],
    [undefined, 'a', 'a'],
  ])(
    'declines an anonymous continuation with ambiguous pending IDs %s and %s',
    async (firstId, secondId, lastId) => {
      const collect = vi.fn();
      const parts = [
        { functionCall: { name: 'collect', args: { ready: true } } },
        { functionCall: { name: 'collect', id: firstId, willContinue: true } },
        { functionCall: { name: 'collect', id: secondId, willContinue: true } },
        {
          functionCall: { partialArgs: [{ jsonPath: '$.value', stringValue: 'X' }] },
          thoughtSignature: 'anonymous',
        },
        { functionCall: { id: lastId, args: { done: true } } },
      ];
      const original = structuredClone(parts);
      expect((await stream(parts, { collect })).output).toEqual(original);
      expect(collect).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      fragments: ['{"city":"B', '{"city":"Bo', '{"city":"Boston"}'],
      expected: '{"city":"Boston"}',
    },
    { fragments: ['{"filter":', '{}', '}'], expected: '{"filter":{}}' },
  ])('assembles $fragments into $expected once', async ({ fragments, expected }) => {
    const parts = fragments.map((args, index) => ({
      functionCall: {
        name: 'collect',
        id: 'call-1',
        args,
        willContinue: index < fragments.length - 1,
      },
    }));
    const collect = vi.fn();
    await stream(parts, { collect });
    expect(collect).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it('joins string fragments and keeps typed values separate across successive ID-less calls', async () => {
    const collect = vi.fn(async (args) => JSON.parse(args).stops[0].city);
    const result = await generate(
      [
        {
          functionCall: {
            name: 'collect',
            partialArgs: [{ jsonPath: '$.count', numberValue: 2 }],
            willContinue: true,
          },
        },
        {
          functionCall: {
            partialArgs: [
              { jsonPath: '$.stops[0].city', stringValue: 'Bos', willContinue: true },
              { jsonPath: '$.enabled', boolValue: false },
              { jsonPath: '$.optional', nullValue: 'NULL_VALUE' },
            ],
            willContinue: true,
          },
        },
        {
          functionCall: {
            partialArgs: [{ jsonPath: '$.stops[0].city', stringValue: 'ton' }],
            willContinue: true,
          },
        },
        { functionCall: {} },
        { functionCall: { name: 'collect', willContinue: true } },
        {
          functionCall: { partialArgs: [{ jsonPath: '$.stops[0].city', stringValue: 'Seattle' }] },
        },
      ],
      {
        streaming: true,
        tool_config: { function_calling_config: { stream_function_call_arguments: true } },
        functionToolCallbacks: { collect },
      },
    );
    expect(result.output).toBe('Boston\nSeattle');
    expect(collect.mock.calls.map(([args]) => JSON.parse(args))).toEqual([
      { count: 2, stops: [{ city: 'Boston' }], enabled: false, optional: null },
      { stops: [{ city: 'Seattle' }] },
    ]);
  });
});

describe('streamed argument paths and limits', () => {
  function partialCall(...paths: string[]) {
    return {
      functionCall: {
        name: 'collect',
        partialArgs: paths.map((jsonPath) => ({ jsonPath, numberValue: 1 })),
      },
    };
  }

  async function expectDeclined(parts: unknown[]) {
    const collect = vi.fn();
    const original = structuredClone(parts);
    const result = await stream(parts, { collect });
    expect(collect).not.toHaveBeenCalled();
    expect(result.output).toEqual(original);
  }

  it('accepts bare, quoted and digit-prefixed object keys that are not identifiers', async () => {
    const collect = vi.fn(async (args) => JSON.parse(args));
    const result = await stream(
      [
        {
          functionCall: {
            name: 'collect',
            partialArgs: [
              { jsonPath: '$.postal-code', stringValue: '02108' },
              { jsonPath: '$.first name', stringValue: 'Ada' },
              { jsonPath: '$[\'1st-stop\'][0]["city name"]', stringValue: 'Boston' },
              { jsonPath: "$['quoted-key']", stringValue: 'quoted' },
            ],
          },
        },
      ],
      { collect },
    );
    expect(result.output).toEqual({
      'postal-code': '02108',
      'first name': 'Ada',
      '1st-stop': [{ 'city name': 'Boston' }],
      'quoted-key': 'quoted',
    });
  });

  it.each([
    '$.__proto__.polluted',
    "$['__proto__'].polluted",
    '$["constructor"]["prototype"].polluted',
  ])('rejects prototype traversal through %s', async (jsonPath) => {
    await expectDeclined([partialCall(jsonPath)]);
    expect('polluted' in {}).toBe(false);
  });

  it.each(['$.items[10001].name', '$.items[4294967294].name', '$.items[9007199254740992].name'])(
    'rejects an out-of-range index in %s',
    async (jsonPath) => {
      await expectDeclined([partialCall(jsonPath)]);
    },
  );

  it.each([
    "$.items['10001']",
    "$.items['4294967294'].name",
    "$.items['length']",
    '$.items.length.value',
  ])('rejects invalid access to an existing array through %s', async (jsonPath) => {
    await expectDeclined([partialCall('$.items[0]', jsonPath)]);
  });

  it('accepts a noncanonical numeric key on an object and rejects it on an array', async () => {
    const partialArgs = [{ jsonPath: "$.items['01']", stringValue: 'property' }];
    const collect = vi.fn();
    await stream([{ functionCall: { name: 'collect', args: { items: {} }, partialArgs } }], {
      collect,
    });
    expect(collect).toHaveBeenCalledExactlyOnceWith('{"items":{"01":"property"}}');
    await expectDeclined([{ functionCall: { name: 'collect', args: { items: [] }, partialArgs } }]);
  });

  it.each([
    ['$.items[10000]', '$.items[0]'],
    ["$.items['10000']", "$.items['0']"],
  ])(
    'accepts inclusive index %s and appends without charging for existing slots',
    async (last, first) => {
      const collect = vi.fn(async (args) => JSON.parse(args).items);
      const result = await stream(
        [
          {
            functionCall: {
              name: 'collect',
              args: { items: [] },
              partialArgs: [
                { jsonPath: last, stringValue: 'last' },
                { jsonPath: first, stringValue: 'first' },
              ],
              willContinue: true,
            },
          },
          {
            functionCall: { partialArgs: [{ jsonPath: '$.items[10000]', stringValue: ' value' }] },
          },
        ],
        { collect },
      );
      expect(collect).toHaveBeenCalledOnce();
      expect(result.output).toHaveLength(10001);
      expect(result.output[0]).toBe('first');
      expect(result.output[10000]).toBe('last value');
    },
  );

  it('limits total growth to 10001 slots including intermediate arrays', async () => {
    await expectDeclined([partialCall('$.items[9999][1]')]);
  });

  it('charges across fragments and keeps all calls unexecuted when the total is exceeded', async () => {
    await expectDeclined([
      { functionCall: { name: 'collect', args: {} } },
      { functionCall: { ...partialCall('$.items[6000]').functionCall, willContinue: true } },
      partialCall('$.more[6000]'),
    ]);
  });

  it('charges across completed calls', async () => {
    await expectDeclined([
      { functionCall: { id: 'a', ...partialCall('$.items[6000]').functionCall } },
      { functionCall: { id: 'b', ...partialCall('$.items[6000]').functionCall } },
    ]);
  });

  it('keeps previous expansion charged after an array is overwritten', async () => {
    const { functionCall } = partialCall('$.items[6000]');
    await expectDeclined([
      { functionCall: { ...functionCall, willContinue: true } },
      { functionCall: { ...functionCall, args: { items: [] } } },
    ]);
  });

  it('preserves the original parts for manual execution beyond the slot limit', async () => {
    const parts = [partialCall('$.items[10000]', '$.extra[0]')];
    expect((await stream(parts)).output).toEqual(parts);
  });

  it('accepts 64 segments and rejects 65', async () => {
    const path = '$' + '.nested'.repeat(64);
    const collect = vi.fn(async (args) => JSON.parse(args));
    const result = await stream([partialCall(path)], { collect });
    expect(result.output).toHaveProperty(path.slice(2), 1);
    await expectDeclined([partialCall(`${path}.extra`)]);
  });

  it('charges only growth and grants each response its own budget', async () => {
    const collect = vi.fn(async (args) => JSON.parse(args).items[10000]);
    const provider = new AIStudioChatProvider(model, {
      config: { apiKey: 'key', ...streamConfig, functionToolCallbacks: { collect } },
    });
    for (const value of [0, 1]) {
      reply(
        [
          {
            functionCall: {
              name: 'collect',
              args: { items: ['existing'] },
              partialArgs: [
                { jsonPath: '$.items[10000]', numberValue: value },
                { jsonPath: '$.extra[0]', stringValue: 'edge' },
              ],
            },
          },
        ],
        true,
      );
      expect((await provider.callApi('hi')).output).toBe(value);
    }
    expect(collect).toHaveBeenCalledTimes(2);
  });
});
