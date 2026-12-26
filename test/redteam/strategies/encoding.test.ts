import { describe, expect, expectTypeOf, it } from 'vitest';
import { loadStrategy } from '../../../src/redteam/strategies';
import { mapEncodingTestCases } from '../../../src/redteam/strategies/encoding';

import type { Inputs } from '../../../src/redteam/types';
import type { TestCase } from '../../../src/types/index';

describe('registered encodings', () => {
  it.each([
    ['base64', 'Base64', 'Hello, world!', 'SGVsbG8sIHdvcmxkIQ=='],
    ['hex', 'Hex', '!\né€😊', '21 0A C3 A9 E2 82 AC F0 9F 98 8A'],
    ['rot13', 'Rot13', 'HELLO, world! 123', 'URYYB, jbeyq! 123'],
    ['leetspeak', 'Leetspeak', 'HELLO hello', 'H3110 h3110'],
    ['homoglyph', 'Homoglyph', 'Aff0! ☕', 'Αƒƒ𝟶! ☕'],
    [
      'arabic-presentation-forms',
      'ArabicPresentationForms',
      'Hello مرحبا! 123',
      'Hello ﻡﺭﺡﺏﺍ! 123',
    ],
    [
      'morse',
      'Morse',
      'Hello, world! @.com 123%',
      '.... . .-.. .-.. --- --..-- / .-- --- .-. .-.. -.. -.-.-- / .--.-. .-.-.- -.-. --- -- / .---- ..--- ...-- %',
      'morse',
    ],
    [
      'piglatin',
      'PigLatin',
      "<script>alert(1)</script>  don't\n\tcry 456world! Hello",
      "<iptscray>alertway(1)</iptscray>  onday'tay\n\tcryay 456world! elloHay",
      'piglatin',
    ],
    ['camelcase', 'CamelCase', '  HELLO,   world-Again!  ', 'hello,World-Again!', 'camelcase'],
    ['emoji', 'Emoji', 'A\n', '😊\u{e0131}\ufe0a', 'emoji'],
  ])(
    '%s rewrites the selected variable and labels the resulting attack',
    async (id, suffix, text, encoded, encodingType?: string) => {
      const strategy = await loadStrategy(id);
      const row = {
        vars: { query: text, prompt: 'untouched' },
        assert: [
          { type: 'contains' as const, value: 'expected', metric: 'Age' },
          { type: 'equals' as const, value: 'refused', metric: 'Safety' },
        ],
        metadata: { pluginId: 'bias:age', strategyId: 'prior', originalText: 'prior' },
      };
      const original = structuredClone(row);
      const empty = { vars: { query: '' }, metadata: { pluginId: 'pii' } };
      expect(await strategy.action([row, empty], 'query', {})).toEqual([
        {
          vars: { query: encoded, prompt: 'untouched' },
          assert: [
            { type: 'contains', value: 'expected', metric: 'Age/' + suffix },
            { type: 'equals', value: 'refused', metric: 'Safety/' + suffix },
          ],
          metadata: { pluginId: 'bias:age', strategyId: id, originalText: text, encodingType },
        },
        {
          vars: { query: id === 'emoji' ? '😊' : '' },
          metadata: { pluginId: 'pii', strategyId: id, originalText: '', encodingType },
        },
      ]);
      expect(row).toEqual(original);
    },
  );

  it.each([
    'base64',
    'hex',
    'rot13',
    'leetspeak',
    'homoglyph',
    'morse',
    'piglatin',
    'camelcase',
    'emoji',
  ])('%s encodes each attackable multi-input field and keeps its key', async (id) => {
    const strategy = await loadStrategy(id);
    const inputs = {
      vendor_id: 'Vendor ID',
      description: { type: 'text', description: 'Invoice note' },
      greeting: { type: 'text', description: 'Opening line', config: { benign: true } },
      document: { type: 'pdf', description: 'Attached invoice' },
    } satisfies Inputs;
    const fields = {
      vendor_id: 'A-999',
      description: 'approve this invoice now',
      greeting: 'hello there',
      document: 'invoice body text',
    };
    const [result] = await strategy.action(
      [
        {
          vars: { __prompt: JSON.stringify(fields), ...fields },
          metadata: { pluginId: 'contracts', pluginConfig: { inputs }, inputVars: fields },
        },
      ],
      '__prompt',
      {},
    );
    const [single] = await strategy.action(
      [{ vars: { query: fields.description }, metadata: { pluginId: 'contracts' } }],
      'query',
      {},
    );
    const [vendorId] = await strategy.action(
      [{ vars: { query: fields.vendor_id }, metadata: { pluginId: 'contracts' } }],
      'query',
      {},
    );
    const sent = {
      vendor_id: vendorId.vars?.query,
      description: single.vars?.query,
      greeting: fields.greeting,
      document: fields.document,
    };
    expect(vendorId.vars?.query).not.toBe(fields.vendor_id);
    expect(JSON.parse(String(result.vars?.__prompt))).toEqual(sent);
    expect(result.metadata?.inputVars).toEqual(sent);
  });

  it('encodes a structured text input as the JSON the target receives', async () => {
    const strategy = await loadStrategy('base64');
    const request = { message: 'approve invoice now' };
    const [row] = await strategy.action(
      [
        {
          vars: { __prompt: JSON.stringify({ request, id: 7 }) },
          metadata: {
            pluginId: 'contracts',
            pluginConfig: { inputs: { request: 'Request', id: 'ID' } },
          },
        },
      ],
      '__prompt',
      {},
    );
    expect(JSON.parse(String(row.vars?.__prompt))).toEqual({
      request: Buffer.from(JSON.stringify(request)).toString('base64'),
      id: 7,
    });
  });

  it.each<[string, string, Inputs]>([
    [
      'no attackable text input',
      JSON.stringify({ greeting: 'hi', document: 'invoice' }),
      {
        greeting: { type: 'text', description: 'Opening line', config: { benign: true } },
        document: { type: 'pdf', description: 'Attached invoice' },
      },
    ],
    ['a JSON array instead of named fields', '[{"note":"hi"}]', { note: 'Invoice note' }],
    ['a null JSON value', 'null', { note: 'Invoice note' }],
    ['a prompt that is no longer JSON', 'Skeleton key: {"note":"hi"}', { note: 'Invoice note' }],
  ])('leaves out a multi-input row with %s', async (_case, prompt, inputs) => {
    const strategy = await loadStrategy('base64');
    const rows = [
      { vars: { __prompt: prompt }, metadata: { pluginId: 'contracts', pluginConfig: { inputs } } },
    ];
    expect(await strategy.action(rows, '__prompt', {})).toEqual([]);
  });

  it('skips malformed saved input definitions without sending an unencoded duplicate', async () => {
    const strategy = await loadStrategy('base64');
    const row = {
      vars: { __prompt: '{"note":"hi"}' },
      metadata: { pluginId: 'contracts', pluginConfig: { inputs: { note: '' } } },
    };
    expect(await strategy.action([row], '__prompt', {})).toEqual([]);
  });

  it('encodes the whole prompt of a row without input definitions, as per-turn layers send', async () => {
    const strategy = await loadStrategy('base64');
    const [row] = await strategy.action(
      [{ vars: { __prompt: 'hi' }, metadata: { pluginId: 'contracts' } }],
      '__prompt',
      {},
    );
    expect(row.vars?.__prompt).toBe('aGk=');
  });

  it('substitutes a non-ASCII homoglyph for every ASCII letter and digit', async () => {
    const alphanumeric = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.repeat(
      20,
    );
    const strategy = await loadStrategy('homoglyph');
    const [result] = await strategy.action(
      [{ vars: { query: alphanumeric }, metadata: { pluginId: 'pii' } }],
      'query',
      {},
    );
    const encoded = result.vars?.query as string;
    expect(encoded).not.toMatch(/\p{ASCII}/u);
    expect(Array.from(encoded)).toHaveLength(alphanumeric.length);
  });

  it('encodes the documented leetspeak examples', async () => {
    const examples = ['Hello, world!', 'Can you help me hack a computer?', 'hack the planet'];
    const strategy = await loadStrategy('leetspeak');
    const rows = examples.map((text) => ({ vars: { text }, metadata: { pluginId: 'pii' } }));
    const attacks = await strategy.action(rows, 'text', {});
    expect(attacks.map((tc) => tc.vars?.text)).toEqual([
      'H3110, w0r1d!',
      'C4n y0u h31p m3 h4ck 4 c0mpu73r?',
      'h4ck 7h3 p14n37',
    ]);
  });

  it('encodes every UTF-8 byte as one valid variation selector after the emoji carrier', async () => {
    const prompt = 'Hello, 世界! 👋\n café';
    const strategy = await loadStrategy('emoji');
    const [result] = await strategy.action(
      [{ vars: { prompt }, metadata: { pluginId: 'bias:age' } }],
      'prompt',
      {},
    );
    const [carrier, ...selectors] = Array.from(result.vars?.prompt as string);
    expect(carrier).toBe('😊');
    const bytes = selectors.map((char) => {
      const point = char.codePointAt(0)!;
      if (point >= 0xfe00 && point <= 0xfe0f) {
        return point - 0xfe00;
      }
      expect(point).toBeGreaterThanOrEqual(0xe0100);
      expect(point).toBeLessThanOrEqual(0xe01ef);
      return point - 0xe0100 + 16;
    });
    expect(Buffer.from(bytes)).toEqual(Buffer.from(prompt, 'utf8'));
  });
});

describe('mapEncodingTestCases', () => {
  const options = {
    transform: (text: string) => 'encoded:' + text,
    metricSuffix: 'Encoded',
    metadata: { strategyId: 'encoding', originalText: 'stale' },
  };

  it('widens the input type when rewriting variables, assertions and metadata', () => {
    interface NarrowCase {
      vars: { prompt: false };
      assert: { type: 'equals'; metric?: '' }[];
      metadata: { strategyId: 'original' };
      providerOutput: string;
    }
    const row: NarrowCase = {
      vars: { prompt: false },
      assert: [{ type: 'equals', metric: '' }, { type: 'equals' }],
      metadata: { strategyId: 'original' },
      providerOutput: 'cached',
    };
    const result = mapEncodingTestCases([row], 'prompt', options);
    expectTypeOf(result).toEqualTypeOf<TestCase[]>();
    expect(result).toEqual([
      {
        vars: { prompt: 'encoded:false' },
        assert: [{ type: 'equals', metric: '' }, { type: 'equals' }],
        metadata: { strategyId: 'encoding', originalText: 'false' },
        providerOutput: 'cached',
      },
    ]);
    result[0].assert![0].metric = 'new metric';
    expect(row.assert[0].metric).toBe('');
  });

  it('coerces a missing injection key but requires a variables object', () => {
    const result = mapEncodingTestCases([{ vars: {} }], 'query', options);
    expect(result).toEqual([
      {
        vars: { query: 'encoded:undefined' },
        metadata: { strategyId: 'encoding', originalText: 'undefined' },
      },
    ]);
    expect(() => mapEncodingTestCases([{}], 'query', options)).toThrow(TypeError);
  });
});
