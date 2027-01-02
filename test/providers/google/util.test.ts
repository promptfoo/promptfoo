import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { AIStudioChatProvider } from '../../../src/providers/google/ai.studio';
import {
  calculateGoogleCost,
  calculateGoogleCostFromUsage,
  getEffectiveGeminiApiModel,
  getGoogleApiBaseUrl,
  loadGoogleTools,
  mergeParts,
  resolveGoogleConfigFileReference,
  sanitizeSchemaForGemini,
} from '../../../src/providers/google/util';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { Content, GoogleProviderConfig, Part } from '../../../src/providers/google/types';
import type { CallApiContextParams } from '../../../src/types/providers';

const http = mockHttp('GOOGLE_');
beforeEach(() => mockProcessEnv({}, { clearPrefixes: ['PALM_'] }));

async function request(
  prompt: string,
  vars?: CallApiContextParams['vars'],
  config: GoogleProviderConfig = {},
) {
  const provider = new AIStudioChatProvider('gemini-2.5-flash', {
    config: { apiKey: 'test-key', ...config },
  });
  http.mockResolvedValueOnce(
    Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
  );
  const context = vars && { vars, prompt: { raw: prompt, label: 'test' } };
  const result = await withCacheEnabled(false, () => provider.callApi(prompt, context));
  expect(result.output).toBe('ok');
  return http.mock.lastCall![0].json();
}

function configFile(name: string, contents: string) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, name);
  writeFileSync(file, contents);
  return file;
}

describe('Gemini instructions and schemas', () => {
  const vars = { label: '{{name}}', name: 'must stay literal' };
  const schema = { type: 'string', enum: ['{{name}}'] };
  const instruction = { parts: [{ text: 'Use {{name}}' }] };

  it('preserves an absolute Windows file URL under a different base drive', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(resolveGoogleConfigFileReference('file:///C:/rules.txt', 'D:\\project')).toBe(
        'file://C:/rules.txt',
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('renders the inline schema and instruction objects once, and supports reusing them', async () => {
    const config = {
      // Config files can supply a parsed schema object.
      responseSchema: { type: 'string', enum: ['{{label}}'] } as unknown as string,
      systemInstruction: { parts: [{ text: 'Use {{label}}' }] },
    };
    const first = await request('hi', vars, config);
    expect(first.generationConfig.response_schema).toEqual(schema);
    expect(first.system_instruction).toEqual(instruction);
    const next = await request('hi', { label: 'next' }, config);
    expect(next.generationConfig.response_schema.enum).toEqual(['next']);
    expect(next.system_instruction.parts).toEqual([{ text: 'Use next' }]);
  });

  const references = { responseSchema: '{{schema}}', systemInstruction: '{{instruction}}' };
  it('preserves literal placeholders inside the JSON supplied by whole variables', async () => {
    const body = await request(
      'hi',
      { ...vars, schema: JSON.stringify(schema), instruction: JSON.stringify(instruction) },
      references,
    );
    expect(body.generationConfig.response_schema).toEqual(schema);
    expect(body.system_instruction).toEqual(instruction);
  });

  it('loads and renders files when whole variables provide their URLs', async () => {
    const body = await request(
      'hi',
      {
        ...vars,
        schema: 'file://' + configFile('schema.json', '{"type":"string","enum":["{{label}}"]}'),
        instruction: 'file://' + configFile('rules.json', '{"parts":[{"text":"Use {{label}}"}]}'),
      },
      references,
    );
    expect(body.generationConfig.response_schema).toEqual(schema);
    expect(body.system_instruction).toEqual(instruction);
  });

  it.each([
    ['json', '{"type":"string","enum":["{{label}}"]}', 'file://{{path}}'],
    ['yaml', 'type: string\nenum:\n  - "{{label}}"', '{{url}}'],
    ['txt', '{"type":"string","enum":["{{label}}"]}', '{{url}}'],
  ])(
    'renders a relative %s schema and an absolute text instruction once',
    async (extension, contents, systemInstruction) => {
      const name = 'schema.' + extension;
      const basePath = path.dirname(configFile(name, contents));
      const rules = configFile('rules.txt', 'Use {{label}}');
      const body = await request(
        'hi',
        { ...vars, file: name, path: rules, url: 'file://' + rules },
        {
          responseSchema: 'file://{{file}}',
          basePath,
          systemInstruction,
        },
      );
      expect(body.generationConfig.response_schema).toEqual(schema);
      expect(body.system_instruction).toEqual(instruction);
    },
  );

  it.each([
    '{{name}}',
    '{{ env.QA_SYSTEM_TEMPLATE_CANARY }}',
    '{% if true %}CONTROL_FLOW{% endif %}',
    '{{ range.constructor("return 6 * 7")() }}',
    '{{ unfinished',
  ])('sends the runtime expression %s literally inside a configured instruction', async (value) => {
    const body = await request(
      'hi',
      { value, name: 'wrong', env: { QA_SYSTEM_TEMPLATE_CANARY: 'SYNTHETIC_CANARY' } },
      {
        systemInstruction: 'Trusted {{ 6 * 7 }}: {{value}}',
      },
    );
    expect(body.system_instruction.parts).toEqual([{ text: 'Trusted 42: ' + value }]);
  });

  it('rejects malformed schema JSON before sending the request', async () => {
    await expect(request('hi', {}, { responseSchema: '{invalid}' })).rejects.toThrow(
      'Invalid JSON in responseSchema',
    );
    expect(http).not.toHaveBeenCalled();
  });
});

describe('Gemini chat history', () => {
  const image = { type: 'image', url: 'https://example.com/photo.jpg' };
  const question = 'What is {{thing}}?';
  const extra = [{ text: '{{thing}}' }, image];
  it.each([
    ['string', undefined, 'model'],
    ['string', true, 'assistant'],
    ['mixed', false, 'model'],
    ['mixed', true, 'assistant'],
  ] as const)(
    'converts %s content and preserves each turn with useAssistantRole=%s',
    async (encoding, useAssistantRole, role) => {
      const mixed = encoding === 'mixed';
      const chat = [
        { role: 'system', content: mixed ? [{ text: 'Briefly' }] : 'Briefly' },
        { role: 'user', content: mixed ? [{ type: 'text', text: question }] : question },
        {
          role: 'assistant',
          content: mixed ? ['See', { type: 'text', text: '{{thing}}' }, image] : 'See',
        },
        { role: 'model', content: mixed ? { text: 'More' } : 'More' },
        { role: 'user', content: 'Explain' },
      ];
      const body = await request(JSON.stringify(chat), { thing: 'private' }, { useAssistantRole });
      expect(body.contents).toEqual([
        { role: 'user', parts: [{ text: question }] },
        { role, parts: [{ text: 'See' }, ...(mixed ? extra : [])] },
        { role: 'model', parts: [{ text: 'More' }] },
        { role: 'user', parts: [{ text: 'Explain' }] },
      ]);
      expect(body.system_instruction).toEqual({ parts: [{ text: 'Briefly' }] });
    },
  );

  it.each(['message', { parts: [{ text: 'message' }] }])(
    'wraps a single message %j',
    async (input) => {
      expect(await request(JSON.stringify(input))).toMatchObject({
        contents: [{ parts: [{ text: 'message' }] }],
      });
    },
  );

  it.each(['null', ' 9007199254740993 ', '{"unknown":"format"}', '[1,2]'])(
    'preserves JSON text %s while processing media variables',
    async (prompt) => {
      expect((await request(prompt, { image: 'iVBORw0KGgo=' })).contents).toEqual([
        { role: 'user', parts: [{ text: prompt }] },
      ]);
    },
  );

  it('sends native tool history with its signatures, files and external declaration', async () => {
    const fileData = {
      mimeType: 'image/jpeg',
      fileUri: 'gs://test-bucket/weather.jpg',
      displayName: 'weather.jpg',
    };
    const input = [
      { role: 'user', parts: [{ text: 'What is the weather in Boston?' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: { name: 'weather', args: { city: 'Boston' } },
            thoughtSignature: 'signed',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'weather',
              response: { forecast: 'Sunny' },
              parts: [{ fileData }],
            },
          },
        ],
      },
    ];
    const declarations = [{ functionDeclarations: [{ name: 'weather', description: 'Forecast' }] }];
    const tools = 'file://' + configFile('tools.json', JSON.stringify(declarations));
    const body = await request(JSON.stringify(input), undefined, {
      tools: tools as unknown as GoogleProviderConfig['tools'],
    });
    expect(body.tools).toEqual(declarations);
    expect(body.contents).toEqual(input);
    expect(body).not.toHaveProperty('system_instruction');
  });

  const rules = [
    { role: 'system', content: 'Briefly' },
    { role: 'system', content: 'In French' },
  ];
  const parts = [{ text: 'Briefly' }, { text: 'In French' }];
  const contents = [{ role: 'user', parts: [{ text: 'Hello' }] }];

  it('promotes system-only messages to one user turn', async () => {
    const body = await request(JSON.stringify(rules));
    expect(body.contents).toEqual([{ role: 'user', parts }]);
    expect(body).not.toHaveProperty('system_instruction');
  });

  it.each([
    { history: contents },
    { history: [{ parts: [{ text: 'Hello' }] }] },
    { history: undefined },
    { history: [] },
  ])('extracts native instructions with history $history', async ({ history }) => {
    const body = await request(
      JSON.stringify({ system_instruction: { parts }, contents: history }),
      { media: 'iVBORw0KGgoAAAANSUhEUgAA' },
    );
    expect(body.system_instruction).toEqual({ parts });
    expect(body.contents).toEqual(history ?? []);
  });

  it.each([
    ['{{rule}}', [{ text: 'Config rule' }]],
    [
      { parts: [{ text: '{{rule}}' }, { text: 'Additional' }] },
      [{ text: 'Config rule' }, { text: 'Additional' }],
    ],
    ['', []],
  ] satisfies [string | Content, Part[]][])(
    'prepends configured instructions %j to the prompt rules',
    async (systemInstruction, prefix) => {
      const prompt = JSON.stringify([...rules, { role: 'user', content: 'Hello' }]);
      const body = await request(prompt, { rule: 'Config rule' }, { systemInstruction });
      expect(body.contents).toEqual(contents);
      expect(body.system_instruction).toEqual({ parts: [...prefix, ...parts] });
    },
  );
});

describe('Gemini inline media', () => {
  const jpeg = '/9j/4AAQSkZJRgABAQEAYABg';
  const png = 'iVBORw0KGgoAAAANSUhEUgAA';

  it('leaves whitespace and native parts untouched without a matching media variable', async () => {
    const contents = [
      {
        role: 'user',
        parts: [
          { text: 'Title\n\n    Indented\n\n\n' + jpeg + '\n\n' },
          { text: '' },
          { inlineData: { mimeType: 'image/png', data: png } },
        ],
      },
    ];
    expect((await request(JSON.stringify(contents), { other: png })).contents).toEqual(contents);
    expect((await request(JSON.stringify(contents))).contents).toEqual(contents);
  });

  it('splits raw images and data URLs at the start, middle and end of text parts', async () => {
    const url = 'DaTa:image/png;base64,' + png;
    const prompt = JSON.stringify([
      {
        role: 'user',
        parts: [
          { text: jpeg + '\nCaption\n\n  Detail\n\n' + url },
          { text: 'Before\n' + png + '\n\nAfter' },
        ],
      },
    ]);
    expect((await request(prompt, { jpeg, url, png })).contents).toEqual([
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/jpeg', data: jpeg } },
          { text: 'Caption\n\n  Detail\n' },
          { inlineData: { mimeType: 'image/png', data: png } },
          { text: 'Before' },
          { inlineData: { mimeType: 'image/png', data: png } },
          { text: 'After' },
        ],
      },
    ]);
  });

  const asfHeader = Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex');
  const asfStreamProperties = Buffer.from('9107dcb7b7a9cf118ee600c00c205365', 'hex');
  const asfVideoStream = Buffer.from('c0ef19bc4d5bcf11a8fd00805f5c442b', 'hex');
  const asfAudioStream = Buffer.from('409e69f84d5bcf11a8fd00805f5c442b', 'hex');
  const wmvBase64 = Buffer.concat([
    asfHeader,
    asfStreamProperties,
    Buffer.alloc(8),
    asfVideoStream,
  ]).toString('base64');
  const wmaBase64 = Buffer.concat([
    asfHeader,
    asfStreamProperties,
    Buffer.alloc(8),
    asfAudioStream,
  ]).toString('base64');
  const webmBase64 = Buffer.from('1a45dfa3a34282847765626d00000000', 'hex').toString('base64');
  const matroskaBase64 = Buffer.from('1a45dfa3a34282886d6174726f736b6100000000', 'hex').toString(
    'base64',
  );

  it.each([
    ['IMAGE/PNG', 'image/png'],
    ['Audio/MP4', 'audio/mp4'],
    ['Application/PDF', 'application/pdf'],
    ['audio/mp3', 'audio/mpeg'],
    ['audio/m4a', 'audio/mp4'],
    ['video/mpg', 'video/mpeg'],
    ['video/mov', 'video/quicktime'],
  ])('sends the data URL alias %s as %s', async (mimeType, normalizedMimeType) => {
    const data = Buffer.from('media-content-for-test').toString('base64');
    const media = 'data:' + mimeType + ';base64,' + data;
    const body = await request(media, { media });
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: normalizedMimeType, data } },
    ]);
  });

  it.each([
    ['image/jpeg', jpeg],
    ['image/png', png],
    // The RIFF size bytes vary between WebP files (#5171).
    ['image/webp', 'UklGRkAAAABXRUJQVlA4IEQA'],
    ['image/webp', 'UklGRiQAAABXRUJQVlA4IBgA'],
    ['audio/aiff', Buffer.from('FORM....AIFFCOMM........').toString('base64')],
    ['video/mpeg', Buffer.from('000001ba000000000000000000000000', 'hex').toString('base64')],
    ['application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n').toString('base64')],
    ['audio/wav', Buffer.from('RIFF....WAVEfmt ........').toString('base64')],
    ['audio/aiff', Buffer.from('FORM....AIFCCOMM........').toString('base64')],
    ['audio/mpeg', Buffer.from('ID3.................').toString('base64')],
    ['audio/aac', Buffer.from('fff15080000000000000000000000000', 'hex').toString('base64')],
    ['audio/aac', Buffer.from('fff05080000000000000000000000000', 'hex').toString('base64')],
    ['audio/aac', Buffer.from('fff85080000000000000000000000000', 'hex').toString('base64')],
    ['audio/aac', Buffer.from('fff95080000000000000000000000000', 'hex').toString('base64')],
    ['audio/mpeg', Buffer.from('fffb5000000000000000000000000000', 'hex').toString('base64')],
    ['audio/mp4', Buffer.from('....ftypM4A ........').toString('base64')],
    [
      'audio/ogg',
      readFileSync(
        path.join(__dirname, '../../fixtures/google-media/vorbis-ordinary.ogg'),
      ).toString('base64'),
    ],
    ['audio/flac', Buffer.from('fLaC................').toString('base64')],
    ['image/heic', Buffer.from('....ftypheic........').toString('base64')],
    ['image/heif', Buffer.from('....ftypmif1........').toString('base64')],
    ['video/mp4', Buffer.from('....ftypisom........').toString('base64')],
    ['video/quicktime', Buffer.from('....ftypqt  ........').toString('base64')],
    ['video/quicktime', Buffer.from('....moov............').toString('base64')],
    ['video/quicktime', Buffer.from('....mdat............').toString('base64')],
    ['video/quicktime', Buffer.from('....wide............').toString('base64')],
    ['video/3gpp', Buffer.from('....ftyp3gp5........').toString('base64')],
    ['video/mpeg', Buffer.from('000001b3000000000000000000000000', 'hex').toString('base64')],
    ['video/x-flv', Buffer.from('FLV\u0001................').toString('base64')],
    ['video/wmv', wmvBase64],
    ['video/webm', webmBase64],
    ['video/avi', Buffer.from('RIFF....AVI ........').toString('base64')],
  ])('sends raw bytes and declared %s as inline data', async (mimeType, data) => {
    const url = 'data:' + mimeType + ';base64,' + data;
    const body = await request(data + '\n' + url, { data, url });
    const part = { inlineData: { mimeType, data } };
    expect(body.contents[0].parts).toEqual([part, part]);
  });

  it.each([
    ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['image/gif', Buffer.from('GIF89a..............')],
    ['image/bmp', Buffer.from('BM..................')],
    ['image/tiff', Buffer.from('II*.................')],
    ['image/x-icon', Buffer.from('00000100010000000000000000000000', 'hex')],
    ['image/avif', Buffer.from('....ftypavif........')],
    ['image/x-canon-cr3', Buffer.from('....ftypcrx ........')],
    ['audio/x-ms-wma', Buffer.from(wmaBase64, 'base64')],
    ['video/ogg', readFileSync(path.join(__dirname, '../../fixtures/google-media/theora.ogg'))],
    ['video/x-matroska', Buffer.from(matroskaBase64, 'base64')],
    ['audio/unsupported', Buffer.from('unsupported audio...')],
    ['video/unsupported', Buffer.from('unsupported video...')],
    ['image/avif', Buffer.from('....ftypavis........')],
  ])('preserves unsupported %s and its raw bytes as text', async (mimeType, bytes) => {
    const data = bytes.toString('base64');
    const url = 'data:' + mimeType + ';base64,' + data;
    const prompt = data + '\n' + url;
    const body = await request(prompt, { data, url });
    expect(body.contents[0].parts).toEqual([{ text: prompt }]);
  });

  it('sends a large WAV intact while decoding at most a small header', async () => {
    const data = Buffer.concat([
      Buffer.from('RIFF....WAVEfmt ........'),
      Buffer.alloc(1e6),
    ]).toString('base64');
    const decode = vi.spyOn(Buffer, 'from');
    onTestFinished(() => decode.mockRestore());
    const { contents } = await request(data, { data });
    expect(contents[0].parts).toEqual([{ inlineData: { mimeType: 'audio/wav', data } }]);
    const largePrefix = data.slice(0, 100_000);
    expect(decode).not.toHaveBeenCalledWith(expect.stringContaining(largePrefix), 'base64');
  });
});

describe('Gemini tariff changes', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('switches Gemini API Omni 1.1 video rates on December 10 without changing Vertex rates', () => {
    const now = vi.spyOn(Date, 'now');
    const cost = (vertex: boolean) =>
      calculateGoogleCost('gemini-omni-1.1-flash', {}, 0, 1000, vertex, 0, 0, 1000);
    now.mockReturnValue(Date.UTC(2026, 11, 10) - 1);
    expect(cost(false)).toBeCloseTo(0.0175, 10);
    now.mockReturnValue(Date.UTC(2026, 11, 10));
    expect(cost(false)).toBeCloseTo(0.012, 10);
    expect(cost(true)).toBeCloseTo(0.0175, 10);
  });

  it.each([
    { model: 'gemini-2.5-pro', target: 'gemini-3.8-flash' },
    { model: 'gemini-2.5-flash', target: 'gemini-3.5-flash-lite' },
  ])('uses the Gemini API replacement tariff for $model from the cutover', ({ model, target }) => {
    // Use audio input so the old Flash tariff differs from the replacement.
    const cost = (id: string, vertex = false) =>
      calculateGoogleCost(id, {}, 1000, 500, vertex, 1000);
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1) - 1);
    const originalVertexCost = cost(model, true);
    expect(cost(model)).not.toBeCloseTo(cost(target)!, 10);
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1));
    expect(cost(model)).toBeCloseTo(cost(target)!, 10);
    expect(cost(model, true)).toBe(originalVertexCost);
  });

  it('redirects only the Gemini API Argon ID starting December 15', () => {
    const cutover = Date.UTC(2026, 11, 15);
    expect(getEffectiveGeminiApiModel('gemini-4-argon', cutover - 1)).toBe('gemini-4-argon');
    expect(getEffectiveGeminiApiModel('gemini-4-argon', cutover)).toBe('gemini-4-carbon');
    expect(getEffectiveGeminiApiModel('gemini-4-argon-cyber-permissive', cutover)).toBe(
      'gemini-4-argon-cyber-permissive',
    );
  });

  it.each(['gemini-4-carbon', 'gemini-4-argon'])(
    'switches %s to standard rates when introductory pricing expires',
    (model) => {
      const now = vi.spyOn(Date, 'now');
      now.mockReturnValue(Date.UTC(2026, 11, 1) - 1);
      expect(calculateGoogleCost(model, {}, 1000, 500)).toBeCloseTo(0.007, 10);
      expect(calculateGoogleCost(model, { region: 'us' }, 1000, 500, true)).toBeCloseTo(0.0077, 10);
      now.mockReturnValue(Date.UTC(2026, 11, 1));
      expect(calculateGoogleCost(model, {}, 1000, 500)).toBeCloseTo(0.014, 10);
      expect(calculateGoogleCost(model, { region: 'us' }, 1000, 500, true)).toBeCloseTo(0.0154, 10);
    },
  );

  it.each([
    ['gemini-4-argon-cyber-permissive', 0.014],
    ['gemini-4-carbon-cyber-permissive', 0.014],
    ['gemini-4-neon-cyber-permissive', 0.0105],
  ] as const)('bills %s at Vertex rates without promotional credits', (model, cost) => {
    for (const time of [Date.UTC(2026, 10, 26), Date.UTC(2026, 11, 1)]) {
      vi.spyOn(Date, 'now').mockReturnValue(time);
      expect(calculateGoogleCost(model, { region: 'global' }, 1000, 500, true)).toBeCloseTo(
        cost,
        10,
      );
      expect(calculateGoogleCost(model, { region: 'us' }, 1000, 500, true)).toBeCloseTo(
        cost * 1.1,
        10,
      );
      expect(calculateGoogleCost(model, {}, 1000, 500, false)).toBeUndefined();
    }
  });

  it.each([
    { modelName: 'gemini-3.8-flash', input: 0.75, cacheRead: 0.075, output: 3.75 },
    { modelName: 'gemini-3.7-flash', input: 0.75, cacheRead: 0.075, output: 3.75 },
    { modelName: 'gemini-3.6-flash', input: 0.75, cacheRead: 0.075, output: 3.75 },
    { modelName: 'gemini-4-carbon', input: 2, cacheRead: 0.1, output: 10 },
    { modelName: 'gemini-4-neon', input: 3, cacheRead: 0.15, output: 15 },
    { modelName: 'gemini-4-argon', input: 2, cacheRead: 0.1, output: 10 },
    { modelName: 'gemini-helium', input: 1.5, cacheRead: 0.075, output: 7.5 },
    { modelName: 'gemini-4-hydrogen', input: 1.5, cacheRead: 0.075, output: 7.5 },
  ])(
    'applies cached, priority, and flex pricing for $modelName',
    ({ modelName, input, cacheRead, output }) => {
      for (const [serviceTier, multiplier] of [
        [undefined, 1],
        ['priority', 1.8],
        ['flex', 0.5],
      ] as const) {
        const cost = calculateGoogleCost(
          modelName,
          serviceTier ? { service_tier: serviceTier } : {},
          1000,
          500,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          400,
        );

        expect(cost).toBeCloseTo(
          ((600 * input + 400 * cacheRead + 500 * output) * multiplier) / 1e6,
          12,
        );
      }
    },
  );

  it.each([
    { modelName: 'gemini-3.8-flash', region: 'global', expectedCost: 0.002625 },
    { modelName: 'gemini-3.8-flash', region: 'us', expectedCost: 0.0028875 },
    { modelName: 'gemini-3.8-flash', region: 'eu', expectedCost: 0.0028875 },
    { modelName: 'gemini-3.7-flash', region: 'us', expectedCost: 0.0028875 },
    { modelName: 'gemini-3.6-flash', region: 'eu', expectedCost: 0.0028875 },
    { modelName: 'gemini-3.5-flash-lite', region: 'us', expectedCost: 0.001705 },
    { modelName: 'gemini-3.5-flash-lite', region: 'eu', expectedCost: 0.001705 },
    { modelName: 'gemini-3.5-flash', region: 'us', expectedCost: 0.0066 },
    { modelName: 'gemini-3.5-flash', region: 'eu', expectedCost: 0.0066 },
    { modelName: 'gemini-4-carbon', region: 'eu', expectedCost: 0.0077 },
    { modelName: 'gemini-4-neon', region: 'global', expectedCost: 0.0105 },
    { modelName: 'gemini-4-neon', region: 'us', expectedCost: 0.01155 },
    { modelName: 'gemini-4-neon', region: 'eu', expectedCost: 0.01155 },
    { modelName: 'gemini-4-neon-cyber-permissive', region: 'eu', expectedCost: 0.01155 },
    { modelName: 'gemini-4-argon', region: 'global', expectedCost: 0.007 },
    { modelName: 'gemini-4-argon', region: 'us', expectedCost: 0.0077 },
    { modelName: 'gemini-4-argon', region: 'eu', expectedCost: 0.0077 },
    { modelName: 'gemini-4-hydrogen', region: 'global', expectedCost: 0.00525 },
    { modelName: 'gemini-helium', region: 'us', expectedCost: 0.005775 },
    { modelName: 'gemini-4-hydrogen', region: 'us', expectedCost: 0.005775 },
    { modelName: 'gemini-4-hydrogen', region: 'eu', expectedCost: 0.005775 },
  ])(
    'applies the Vertex regional premium to $modelName in the $region multi-region',
    ({ modelName, region, expectedCost }) => {
      const cost = calculateGoogleCost(modelName, { region }, 1000, 500, true);

      expect(cost).toBeCloseTo(expectedCost, 10);
    },
  );
});

describe('portable Google tool forms', () => {
  it('normalizes single native tools and snake-case aliases', async () => {
    expect(await loadGoogleTools({ google_search: {}, code_execution: {} })).toEqual([
      { googleSearch: {}, codeExecution: {} },
    ]);
  });

  it('retains the native client fallback for null parameters', () => {
    expect(sanitizeSchemaForGemini({ type: 'null' })).toEqual({ type: 'STRING' });
  });

  it('converts OpenAI function arrays without losing local references', async () => {
    const parameters = {
      type: 'object',
      properties: { city: { $ref: '#/$defs/City' } },
      $defs: { City: { type: 'string', enum: ['Kyoto'], minLength: 1 } },
    };
    const tools = await loadGoogleTools([
      { type: 'function', function: { name: 'lookup', parameters } },
    ]);
    expect(tools[0].functionDeclarations).toEqual([
      {
        name: 'lookup',
        parameters: { type: 'OBJECT', properties: { city: { type: 'STRING', enum: ['Kyoto'] } } },
      },
    ]);
  });
});
it.each([
  [{ apiBaseUrl: 'https://proxy.example/google' }, {}, 'https://proxy.example/google'],
  [{ apiBaseUrl: 'https://proxy.example/google/' }, {}, 'https://proxy.example/google'],
  [{}, { GOOGLE_API_BASE_URL: 'https://proxy.example/google//' }, 'https://proxy.example/google'],
  [{ apiHost: 'proxy.example/google/' }, {}, 'https://proxy.example/google'],
  [{ apiHost: 'https://proxy.example/google//' }, {}, 'https://proxy.example/google'],
  [{}, { GOOGLE_API_HOST: 'proxy.example/' }, 'https://proxy.example'],
  [{}, {}, 'https://generativelanguage.googleapis.com'],
])('resolves %j with env %j to %s without a trailing slash', (config, env, expected) => {
  expect(getGoogleApiBaseUrl(config, env)).toBe(expected);
});

it('appends streamed parts to the same accumulator without copying earlier chunks', () => {
  const accumulator: Part[] = [{ text: 'first' }];
  expect(mergeParts(accumulator, [{ text: 'second' }])).toBe(accumulator);
  expect(accumulator).toEqual([{ text: 'first' }, { text: 'second' }]);
});

it('prices an unlisted model with explicit rates for each reported modality', () => {
  const usage = {
    promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 20 }],
    cachedContentTokenCount: 50,
    candidatesTokensDetails: [{ modality: 'VIDEO', tokenCount: 2 }],
  };
  const config = {
    inputCost: 1e-6,
    audioInputCost: 3e-6,
    outputCost: 2e-6,
    videoOutputCost: 5e-6,
  };
  expect(calculateGoogleCostFromUsage('future-model', config, 100, 10, false, usage)).toBeCloseTo(
    (80 + 20 * 3 + 8 * 2 + 2 * 5) / 1e6,
    12,
  );
  expect(
    calculateGoogleCostFromUsage('future-model', { audioInputCost: 3e-6 }, 100, 0, false, usage),
  ).toBeUndefined();
  expect(
    calculateGoogleCostFromUsage('future-model', { audioInputCost: 3e-6 }, 20, 0, false, usage),
  ).toBeCloseTo(60e-6, 12);
});

it('leaves invalid usage or rates unpriced for an unlisted Google model', () => {
  expect(calculateGoogleCost('future', { cost: 1 }, -1, 2)).toBeUndefined();
  expect(calculateGoogleCost('future', { cost: 1 }, 1, -2)).toBeUndefined();
  expect(
    calculateGoogleCost('future', { cost: 1, audioCost: Infinity }, 1, 2, false, 1),
  ).toBeUndefined();
  expect(calculateGoogleCost('future', { cost: 1, audioCost: -1 }, 1, 2, false, 1)).toBeUndefined();
  // A modality with no tokens is not billed, whatever its rate.
  expect(calculateGoogleCost('future', { cost: 1, audioCost: Infinity }, 1, 2)).toBe(3);
  expect(calculateGoogleCost('future', { cost: -1 }, 1, 2)).toBeUndefined();
  expect(calculateGoogleCost('future', { cost: 1e300 }, 1e9, 1e9)).toBeUndefined();
  expect(calculateGoogleCost('future', { cost: 1 }, undefined, 2)).toBeUndefined();
  expect(calculateGoogleCost('future', {}, 0, 0)).toBeUndefined();
});

describe('sanitizeSchemaForGemini local $ref', () => {
  it('inlines $defs and definitions references in properties and items', () => {
    expect(
      sanitizeSchemaForGemini({
        type: 'object',
        properties: {
          address: { $ref: '#/$defs/Address' },
          tags: { type: 'array', items: { $ref: '#/definitions/Tag' } },
        },
        required: ['address'],
        $defs: {
          Address: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
        definitions: { Tag: { type: 'string', enum: ['a', 'b'] } },
      }),
    ).toEqual({
      type: 'OBJECT',
      properties: {
        address: {
          type: 'OBJECT',
          properties: { city: { type: 'STRING' } },
          required: ['city'],
        },
        tags: { type: 'ARRAY', items: { type: 'STRING', enum: ['a', 'b'] } },
      },
      required: ['address'],
    });
  });

  it('lets sibling keys win and survives cyclic or missing refs', () => {
    const schema = {
      type: 'object',
      properties: {
        node: { $ref: '#/$defs/Node', description: 'root' },
        missing: { $ref: '#/$defs/Nope', type: 'string' },
      },
      $defs: {
        Node: {
          type: 'object',
          properties: { child: { $ref: '#/$defs/Node' } },
        },
      },
    };
    expect(sanitizeSchemaForGemini(schema)).toEqual({
      type: 'OBJECT',
      properties: {
        node: { type: 'OBJECT', description: 'root', properties: { child: {} } },
        missing: { type: 'STRING' },
      },
    });
  });

  it('treats malformed URI escapes as unresolvable refs', () => {
    expect(
      sanitizeSchemaForGemini({
        type: 'object',
        properties: { bad: { $ref: '#/$defs/bad%', type: 'string' } },
        $defs: { 'bad%': { type: 'number' } },
      }),
    ).toEqual({ type: 'OBJECT', properties: { bad: { type: 'STRING' } } });
  });

  it('bounds total expansion of acyclic reference graphs', () => {
    const defs: Record<string, any> = { D0: { type: 'string' } };
    for (let i = 1; i <= 12; i++) {
      defs[`D${i}`] = {
        type: 'object',
        properties: { a: { $ref: `#/$defs/D${i - 1}` }, b: { $ref: `#/$defs/D${i - 1}` } },
      };
    }
    const result = sanitizeSchemaForGemini({
      type: 'object',
      properties: { root: { $ref: '#/$defs/D12' } },
      $defs: defs,
    });
    // Unbounded inlining would produce 2^12 leaf schemas.
    expect(JSON.stringify(result).length).toBeLessThan(20000);
  });

  it('ignores shared aliases in unsupported fields when expanding a reference', () => {
    const alias = {
      get metadata() {
        throw new Error('ignored example was traversed');
      },
    };
    const result = sanitizeSchemaForGemini({
      properties: { x: { $ref: '#/$defs/X' }, y: { $ref: '#/$defs/Y' } },
      $defs: { X: { type: 'string', examples: [alias, alias] }, Y: { type: 'number' } },
    });
    expect(result.properties).toEqual({ x: { type: 'STRING' }, y: { type: 'NUMBER' } });
  });

  it('limits repeated copies of a large definition and keeps sibling fields', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 64 }, (_, i) => [i, { $ref: '#/$defs/Large', type: 'string' }]),
    );
    const description = 'x'.repeat(64 * 1024);
    const result = sanitizeSchemaForGemini({
      properties: { ...properties, next: { $ref: '#/$defs/Small' } },
      $defs: { Large: { description }, Small: { type: 'number' } },
    });
    expect(result.properties[0]).toEqual({ type: 'STRING', description });
    expect(result.properties[63]).toEqual({ type: 'STRING' });
    expect(result.properties.next).toEqual({ type: 'NUMBER' });
    expect(JSON.stringify(result).length).toBeLessThan(2 ** 20);
  });

  it('bounds nested array expansion independently of the number of references', () => {
    const defs: Record<string, any> = { D0: { type: 'string' } };
    for (let i = 1; i <= 256; i++) {
      let item: Record<string, unknown> = { $ref: `#/$defs/D${i - 1}` };
      for (let j = 0; j < 24; j++) {
        item = { type: 'array', items: item };
      }
      defs[`D${i}`] = item;
    }
    const result = sanitizeSchemaForGemini({
      $defs: defs,
      properties: { deep: { $ref: '#/$defs/D256' }, next: { $ref: '#/$defs/D0' } },
    });
    expect(result.properties.deep.type).toBe('ARRAY');
    expect(result.properties.next).toEqual({ type: 'STRING' });
    expect(JSON.stringify(result).length).toBeLessThan(10000);
  });

  it('decodes percent-encoded separators before splitting the pointer', () => {
    expect(
      sanitizeSchemaForGemini({
        type: 'object',
        properties: {
          value: { $ref: '#/$defs/Model%2Fproperties%2Fvalue' },
        },
        $defs: {
          Model: {
            type: 'object',
            properties: { value: { type: 'string' } },
          },
          'Model/properties/value': { type: 'number' },
        },
      }),
    ).toEqual({ type: 'OBJECT', properties: { value: { type: 'STRING' } } });
  });

  it('does not treat a sibling reuse of the same ref as a cycle', () => {
    const result = sanitizeSchemaForGemini({
      $ref: '#/$defs/Base',
      $defs: { Base: { type: 'object', properties: { name: { type: 'string' } } } },
      properties: { child: { $ref: '#/$defs/Base' } },
    });
    expect(result).toEqual({
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING' },
        child: { type: 'OBJECT', properties: { name: { type: 'STRING' } } },
      },
    });
  });

  it('merges sibling properties and required with the referenced schema', () => {
    const result = sanitizeSchemaForGemini({
      $ref: '#/$defs/Base',
      $defs: {
        Base: {
          type: 'object',
          properties: { name: { type: 'string' }, child: true },
          required: ['name'],
        },
      },
      properties: { child: { type: 'string' } },
      required: ['child'],
    });
    expect(result).toEqual({
      type: 'OBJECT',
      properties: { name: { type: 'STRING' }, child: { type: 'STRING' } },
      required: ['name', 'child'],
    });
  });

  it('resolves refs against an embedded $id resource, not the outer schema', () => {
    expect(
      sanitizeSchemaForGemini({
        type: 'object',
        properties: {
          outer: { $ref: '#/$defs/Value' },
          embedded: {
            $id: 'embedded',
            type: 'object',
            properties: { inner: { $ref: '#/$defs/Value' } },
            $defs: { Value: { type: 'string' } },
          },
        },
        $defs: { Value: { type: 'number' } },
      }),
    ).toEqual({
      type: 'OBJECT',
      properties: {
        outer: { type: 'NUMBER' },
        embedded: {
          type: 'OBJECT',
          properties: { inner: { type: 'STRING' } },
        },
      },
    });
  });

  it('uses the embedded resource for both direct and indirect references', () => {
    const result = sanitizeSchemaForGemini({
      $defs: {
        Value: { type: 'number' },
        Embedded: {
          $id: 'embedded',
          $ref: '#/$defs/Value',
          $defs: { Value: { type: 'string' }, Alias: { $ref: '#/$defs/Value' } },
        },
      },
      properties: {
        direct: { $ref: '#/$defs/Embedded' },
        indirect: { $ref: '#/$defs/Embedded/$defs/Alias' },
      },
    });
    expect(result.properties).toEqual({ direct: { type: 'STRING' }, indirect: { type: 'STRING' } });
  });

  it('detects cycles by target even when pointers use different encodings', () => {
    const result = sanitizeSchemaForGemini({
      $defs: {
        'a/b~c': { type: 'array', items: { $ref: '#/$defs/a~1b~0c', description: 'end' } },
      },
      items: { $ref: '#%2F$defs/a~1%62~0c' },
    });
    expect(result.items).toEqual({ type: 'ARRAY', items: { description: 'end' } });
  });

  it('keeps siblings for malformed, inherited, and external pointers', () => {
    const result = sanitizeSchemaForGemini({
      $defs: Object.assign(Object.create({ inherited: { type: 'number' } }), {
        'bad~2': { type: 'number' },
      }),
      properties: {
        bad: { $ref: '#/$defs/bad~2', description: 'bad' },
        inherited: { $ref: '#/$defs/inherited', description: 'inherited' },
        external: { $ref: 'https://example.com/schema', description: 'external' },
      },
    });
    expect(result.properties).toEqual({
      bad: { description: 'bad' },
      inherited: { description: 'inherited' },
      external: { description: 'external' },
    });
  });

  it('preserves parameter names that also exist on Object.prototype', () => {
    const result = sanitizeSchemaForGemini({
      $defs: { Count: { type: 'integer' } },
      properties: { ['__proto__']: { $ref: '#/$defs/Count' }, constructor: { type: 'string' } },
    });
    expect(Object.keys(result.properties)).toEqual(['__proto__', 'constructor']);
    expect(result.properties.__proto__).toEqual({ type: 'INTEGER' });
  });

  it('retains referenced item types when a sibling annotates the same property', () => {
    const result = sanitizeSchemaForGemini({
      $ref: '#/$defs/Base',
      $defs: { Base: { properties: { names: { type: 'array', items: { type: 'string' } } } } },
      properties: { names: { items: { description: 'full name' } } },
    });
    expect(result.properties.names).toEqual({
      type: 'ARRAY',
      items: { type: 'STRING', description: 'full name' },
    });
  });
});
