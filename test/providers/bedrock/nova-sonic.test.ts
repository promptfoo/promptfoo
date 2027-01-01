import { once } from 'node:events';
import http2 from 'node:http2';
import { devNull } from 'node:os';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { fromSSO } from '@aws-sdk/credential-provider-sso';
import { NodeHttp2Handler } from '@smithy/node-http-handler';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { NovaSonicProvider } from '../../../src/providers/bedrock/nova-sonic';
import { mockProcessEnv } from '../../util/utils';

vi.mock('@aws-sdk/credential-provider-sso', () => ({ fromSSO: vi.fn() }));

const sonic = 'amazon.nova-sonic-v1:0';
const sonic2 = 'amazon.nova-2-sonic-v1:0';
const sonic25 = 'amazon.nova-2-5-sonic';
const endTurn = { contentEnd: { stopReason: 'END_TURN' } };
const text = (content: string) => ({ textOutput: { role: 'ASSISTANT', content } });
const inference = { maxTokens: 1024, temperature: 0.7, topP: 0.9 };
const turnDetection = { endpointingSensitivity: 'MEDIUM' } as const;
const pcm = {
  audioType: 'SPEECH',
  mediaType: 'audio/lpcm',
  encoding: 'base64',
  sampleSizeBits: 16,
  channelCount: 1,
} as const;

it('warns about the retired Sonic ID without changing the requested model', () => {
  const warn = vi.spyOn(logger, 'warn');
  expect(new NovaSonicProvider(sonic).modelName).toBe(sonic);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('bedrock:amazon.nova-2-5-sonic'));
  warn.mockRestore();
});

const marshaller = new BedrockRuntimeClient({}).config.eventStreamMarshaller;
const connect = http2.connect;
const server = http2.createServer();
const sessions = new Map<http2.ServerHttp2Session, Promise<unknown>>();
server.on('session', (session) => sessions.set(session, once(session, 'close')));
let local: string;
let restoreEnv: () => void;

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as import('node:net').AddressInfo;
  local = 'http://127.0.0.1:' + address.port;
});
afterAll(async () => {
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  restoreEnv = mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'ambient',
      AWS_SECRET_ACCESS_KEY: 'secret',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      AWS_EC2_METADATA_DISABLED: 'true',
    },
    { clearPrefixes: ['AWS_'] },
  );
  vi.mocked(fromSSO).mockReset();
  // Redirect after signing so regional and custom endpoints reach the same local server.
  vi.spyOn(http2, 'connect').mockImplementation(() => connect(local));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(async () => {
  for (const [session, closed] of sessions) {
    session.destroy();
    await closed;
  }
  sessions.clear();
  server.removeAllListeners('stream');
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreEnv();
});

const malformed = {};
function reply(events: object[]) {
  return marshaller.serialize(Readable.from(events), (event) => ({
    headers: {
      ':message-type': { type: 'string', value: 'event' },
      ':event-type': { type: 'string', value: 'chunk' },
    },
    body: Buffer.from(
      JSON.stringify({
        bytes: Buffer.from(event === malformed ? 'invalid' : JSON.stringify({ event })).toString(
          'base64',
        ),
      }),
    ),
  }));
}

async function decodeRequest(signed: Buffer) {
  // Each SigV4 frame wraps an event in a 12-byte prelude, headers and a CRC32.
  const frames: Buffer[] = [];
  while (signed.length) {
    const size = signed.readUInt32BE();
    const payloadStart = 12 + signed.readUInt32BE(4);
    if (size < payloadStart + 4 || size > signed.length) {
      throw new Error('Invalid signed event stream frame');
    }
    frames.push(signed.subarray(payloadStart, size - 4));
    signed = signed.subarray(size);
  }
  const decoded = marshaller.deserialize(Readable.from(frames), async ({ chunk }) => {
    const { bytes } = JSON.parse(Buffer.from(chunk.body).toString());
    return JSON.parse(Buffer.from(bytes, 'base64').toString()).event;
  });
  const events = [];
  for await (const event of decoded) {
    events.push(event);
  }
  return events;
}

async function stream(
  provider: NovaSonicProvider,
  response: object[] = [],
  prompt = 'AQI=',
  systemPrompt?: string,
) {
  let headers!: http2.IncomingHttpHeaders;
  let maxConcurrentStreams: number | undefined;
  let request!: Promise<Buffer>;
  server.once('stream', (channel: http2.ServerHttp2Stream, received: http2.IncomingHttpHeaders) => {
    headers = received;
    maxConcurrentStreams = channel.session?.remoteSettings.maxConcurrentStreams;
    request = buffer(channel);
    channel.respond({ ':status': 200, 'content-type': 'application/vnd.amazon.eventstream' });
    // END_TURN asks the provider to close its input. Read both terminators before EOF.
    reply([...response, endTurn]).pipe(channel, { end: false });
    channel.on('end', () => channel.end());
  });
  const result = await provider.callApi(prompt, {
    prompt: { raw: prompt, label: 'Sonic' },
    vars: {},
    test: { metadata: { systemPrompt } },
  });
  expect(headers?.authorization, result.error).toMatch(/^AWS4-HMAC-SHA256 /);
  const events = await decodeRequest(await request);
  return { headers, events, result, maxConcurrentStreams };
}

it('signs the default stream with ambient IAM despite inherited and ambient bearer keys', async () => {
  mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'ambient-bearer' });
  const transfer = vi.spyOn(NodeHttp2Handler.prototype, 'handle');
  const provider = new NovaSonicProvider(undefined, {
    config: { region: 'us-west-2', apiKey: 'inherited' },
  });
  const { headers, events, result } = await stream(provider, [
    text('Hello'),
    { audioOutput: { content: 'AQI=' } },
  ]);
  expect(headers[':path']).toBe('/model/amazon.nova-2-5-sonic/invoke-with-bidirectional-stream');
  expect(headers.authorization).toMatch(/Credential=ambient\/\d+\/us-west-2\/bedrock\//);
  const transport = transfer.mock.contexts[0] as NodeHttp2Handler;
  expect(transport.httpHandlerConfigs()).toMatchObject({
    requestTimeout: 300000,
    sessionTimeout: 300000,
  });
  const promptName = events[1].promptStart.promptName;
  const contentName = events[5].contentStart.contentName;
  expect(promptName).toBeTruthy();
  expect(contentName).toBeTruthy();
  expect(events[0]).toEqual({ sessionStart: { inferenceConfiguration: inference } });
  expect(events[1].promptStart).toEqual({
    promptName,
    textOutputConfiguration: { mediaType: 'text/plain' },
    audioOutputConfiguration: { ...pcm, sampleRateHertz: 16000, voiceId: 'tiffany' },
  });
  expect(events[3]).toMatchObject({ textInput: { content: '' } });
  expect(events.slice(5)).toEqual([
    {
      contentStart: {
        promptName,
        contentName,
        type: 'AUDIO',
        role: 'USER',
        interactive: true,
        audioInputConfiguration: { ...pcm, sampleRateHertz: 8000 },
      },
    },
    { audioInput: { promptName, contentName, content: 'AQI=' } },
    { contentEnd: { promptName, contentName } },
    { promptEnd: { promptName } },
    { sessionEnd: {} },
  ]);
  expect(result.error).toBeUndefined();
  expect(result.tokenUsage).toEqual({ numRequests: 1 });
  expect(result).toMatchObject({
    output: 'Hello\n',
    audio: {
      format: 'wav',
      transcript: 'Hello\n',
      data: 'UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAABAg==',
    },
    cached: false,
    metadata: { functionCallOccurred: false },
  });
});

it.each([sonic2, sonic25])(
  'signs a custom %s endpoint outside its published regions with the explicit session',
  async (model) => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'ambient-bearer' });
    const credentials = {
      accessKeyId: 'override',
      secretAccessKey: 'explicit-secret',
      sessionToken: 'selected',
    };
    const timeouts = { requestTimeout: 120000, sessionTimeout: 600000 };
    const transfer = vi.spyOn(NodeHttp2Handler.prototype, 'handle');
    const send = vi.spyOn(BedrockRuntimeClient.prototype, 'send');
    const provider = new NovaSonicProvider(model, {
      config: {
        endpoint: 'https://custom.example',
        region: 'eu-west-1',
        apiKey: 'inherited',
        profile: 'team',
        ...credentials,
        ...timeouts,
      },
    });
    const { headers, maxConcurrentStreams } = await stream(provider);
    expect(maxConcurrentStreams).toBe(1);
    expect(headers[':path']).toBe(
      '/model/' + encodeURIComponent(model) + '/invoke-with-bidirectional-stream',
    );
    expect(headers.authorization).toMatch(/Credential=override\/\d+\/eu-west-1\/bedrock\//);
    expect(headers['x-amz-security-token']).toBe('selected');
    expect(new URL(vi.mocked(http2.connect).mock.calls[0][0]).origin).toBe(
      'https://custom.example',
    );
    const transport = transfer.mock.contexts[0] as NodeHttp2Handler;
    expect(transport.httpHandlerConfigs()).toMatchObject(timeouts);
    const client = send.mock.contexts[0] as BedrockRuntimeClient;
    expect(await client.config.credentials()).toMatchObject(credentials);
  },
);

it('signs with the selected SSO profile despite a bearer key and ambient IAM', async () => {
  mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'ambient-bearer' });
  vi.mocked(fromSSO).mockReturnValue(async () => ({
    accessKeyId: 'team-key',
    secretAccessKey: 'team-secret',
  }));
  const { headers } = await stream(
    new NovaSonicProvider(sonic, { config: { apiKey: 'inherited', profile: 'team' } }),
  );
  expect(fromSSO).toHaveBeenCalledWith({ profile: 'team' });
  expect(headers.authorization).toContain('Credential=team-key/');
});

it.each([
  [
    sonic25,
    { region: 'eu-west-1' },
    'Supported Regions: us-east-1, us-west-2, eu-north-1, ap-northeast-1',
  ],
  [
    sonic2,
    { region: 'eu-west-1' },
    'Supported Regions: us-east-1, us-west-2, eu-north-1, ap-northeast-1',
  ],
  [
    sonic,
    { turnDetectionConfiguration: turnDetection },
    'turnDetectionConfiguration is only supported by amazon.nova-2-sonic-v1:0',
  ],
] as const)(
  'rejects unsupported %s configuration before opening a stream',
  async (model, config, error) => {
    const provider = new NovaSonicProvider(model, { config });
    await expect(provider.callApi('AQI=')).rejects.toThrow(error);
    expect(http2.connect).not.toHaveBeenCalled();
    expect(provider['sessions'].size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

const customInference = { maxTokens: 241, temperature: 0.4, topP: 0.8 };
const zero = { maxTokens: 0, temperature: 0, topP: 0 };
const aliases = { inferenceConfig: customInference, interfaceConfig: customInference };
describe.each([sonic, sonic2, sonic25])('%s inference settings', (model) => {
  it.each([
    [{ inferenceConfiguration: zero, ...aliases }, zero],
    [{ inferenceConfiguration: {}, ...aliases }, inference],
    [
      { inferenceConfiguration: { temperature: 0 }, ...aliases },
      { ...inference, temperature: 0 },
    ],
    [{ inferenceConfig: customInference, interfaceConfig: zero }, customInference],
    [
      { inferenceConfig: { temperature: 0 }, interfaceConfig: customInference },
      { ...inference, temperature: 0 },
    ],
    [{ interfaceConfig: { max_new_tokens: 241, temperature: 0.4, top_p: 0.8 } }, customInference],
    [{ interfaceConfig: { top_p: 0 } }, { ...inference, topP: 0 }],
  ] as const)('sends one inference configuration from %j', async (config, expected) => {
    const turnDetectionConfiguration = model === sonic ? undefined : turnDetection;
    const { events, headers } = await stream(
      new NovaSonicProvider(model, {
        config: { ...config, region: 'us-east-1', turnDetectionConfiguration },
      }),
    );
    expect(headers[':path']).toBe(
      '/model/' + encodeURIComponent(model) + '/invoke-with-bidirectional-stream',
    );
    expect(events[0]).toEqual({
      sessionStart: { inferenceConfiguration: expected, turnDetectionConfiguration },
    });
  });
});

it.each([
  ['Use short answers', undefined, 'Use short answers'],
  [
    [
      { type: 'input_text', text: 'Be concise' },
      { type: 'text', text: 'Use French' },
    ],
    undefined,
    'Be concise\nUse French',
  ],
  ['Use short answers', 'Use full sentences', 'Use full sentences'],
  ['Use short answers', '', ''],
] as const)(
  'sends system content %j with override %j before history and audio',
  async (content, override, expected) => {
    const prompt = JSON.stringify([
      { role: 'system', content },
      { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'user', content: [{ type: 'audio', text: 'YXVkaW8=' }] },
    ]);
    const { events, result } = await stream(
      new NovaSonicProvider(),
      [text('Ok')],
      prompt,
      override,
    );
    expect(result.error).toBeUndefined();
    expect(events.filter((e) => e.contentStart).map((e) => e.contentStart.role)).toEqual([
      'SYSTEM',
      'USER',
      'ASSISTANT',
      'USER',
    ]);
    expect(events.filter((e) => e.textInput).map((e) => e.textInput.content)).toEqual([
      expected,
      'Hello',
      'Hi',
    ]);
    expect(events.filter((e) => e.audioInput).map((e) => e.audioInput.content)).toEqual([
      'YXVkaW8=',
    ]);
  },
);

it('keeps system and history roles separate and sends the complete final audio on the next turn', async () => {
  const audioInputConfiguration = { ...pcm, sampleRateHertz: 16000 };
  const audioOutputConfiguration = { ...pcm, sampleRateHertz: 24000, voiceId: 'matthew' };
  const config = {
    region: 'us-east-1',
    interfaceConfig: {
      ...customInference,
      topP: 0,
      max_new_tokens: 13,
      top_p: 0.2,
      top_k: 20,
      stopSequences: ['STOP'],
    },
    turnDetectionConfiguration: turnDetection,
    audioInputConfiguration,
    audioOutputConfiguration,
  };
  const provider = new NovaSonicProvider(sonic2, { config });
  const first = await stream(provider, [
    { textOutput: { role: 'USER', content: 'What day?' } },
    text('Today'),
    text('is Monday'),
    { audioOutput: { content: 'AQIDBAUG' } },
    { audioOutput: { content: 'BwgJCgsM' } },
  ]);
  expect(first.events[0]).toEqual({
    sessionStart: {
      inferenceConfiguration: { ...customInference, topP: 0 },
      turnDetectionConfiguration: turnDetection,
    },
  });
  expect(first.events[1].promptStart.audioOutputConfiguration).toEqual(audioOutputConfiguration);
  expect(first.result).toMatchObject({
    output: 'Today\nis Monday\n',
    metadata: { userTranscript: 'What day?\n' },
    audio: {
      format: 'wav',
      transcript: 'Today\nis Monday\n',
      // Six 16-bit mono samples at 24 kHz, bytes 01 through 0C.
      data: 'UklGRjAAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQwAAAABAgMEBQYHCAkKCww=',
    },
  });
  const audio = 'AQID'.repeat(256) + 'BAUGBwgJ';
  const turns = [
    { role: 'user', content: [{ text: first.result.metadata?.userTranscript }] },
    { role: 'assistant', content: [{ text: first.result.output }] },
    { role: 'user', content: [{ text: audio }] },
  ];
  const { events, result } = await stream(
    provider,
    [text('Next')],
    JSON.stringify(turns),
    'Be brief',
  );
  expect(
    events.filter((e) => e.contentStart).map((e) => [e.contentStart.type, e.contentStart.role]),
  ).toEqual([
    ['TEXT', 'SYSTEM'],
    ['TEXT', 'USER'],
    ['TEXT', 'ASSISTANT'],
    ['AUDIO', 'USER'],
  ]);
  expect(events.filter((e) => e.textInput).map((e) => e.textInput.content)).toEqual([
    'Be brief',
    'What day?\n',
    'Today\nis Monday\n',
  ]);
  expect(
    events.find((e) => e.contentStart?.type === 'AUDIO').contentStart.audioInputConfiguration,
  ).toEqual(audioInputConfiguration);
  expect(
    events
      .filter((e) => e.audioInput)
      .map((e) => e.audioInput.content)
      .join(''),
  ).toBe(audio);
  expect(result.output).toBe('Next\n');
});

it.each([
  [sonic, '{"city":"Lima"}'],
  [sonic2, 'malformed arguments'],
])('ends %s at the first unsupported tool request', async (model, content) => {
  const toolConfig = {
    tools: [
      {
        toolSpec: {
          name: 'weather',
          inputSchema: {
            json: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        },
      },
      { toolSpec: { name: 'time', inputSchema: { json: '{"type":"object"}' } } },
    ],
  };
  const toolUseOutputConfiguration = { mediaType: 'application/json' };
  const config = {
    region: 'us-east-1',
    toolConfig,
    toolUseOutputConfiguration,
    inferenceConfiguration: customInference,
  };
  const provider = new NovaSonicProvider(model, { config });
  const toolUse = { toolName: 'weather', toolUseId: 'tool-1', content };
  const { events, result } = await stream(provider, [
    text('Checking'),
    { toolUse },
    text('Invented forecast'),
  ]);
  expect(events[0].sessionStart.inferenceConfiguration).toEqual(customInference);
  const { promptName } = events[1].promptStart;
  expect(events[1].promptStart).toMatchObject({
    toolConfiguration: {
      tools: [
        {
          toolSpec: {
            name: 'weather',
            inputSchema: { json: JSON.stringify(toolConfig.tools[0].toolSpec.inputSchema.json) },
          },
        },
        { toolSpec: { name: 'time', inputSchema: { json: '{"type":"object"}' } } },
      ],
    },
    toolUseOutputConfiguration,
  });
  expect(
    events.some(
      (e) => e.toolResult || e.contentStart?.type === 'TOOL' || e.contentStart?.role === 'TOOL',
    ),
  ).toBe(false);
  expect(events.slice(-2)).toEqual([{ promptEnd: { promptName } }, { sessionEnd: {} }]);
  expect(result).toMatchObject({
    error: 'Tool execution is not supported by the Nova Sonic provider.',
    metadata: { functionCallOccurred: true, toolCalls: [toolUse] },
    output: 'Checking\n',
  });
  expect(provider['sessions'].size).toBe(0);
});

describe('stream errors', () => {
  async function fail(error: unknown) {
    vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockRejectedValue(error);
    return new NovaSonicProvider().callApi('');
  }

  const guidance = {
    connection: 'Failed to connect to AWS Bedrock. Check your network and AWS configuration.',
    timeout: 'Request timed out. The operation took too long to complete.',
    session: 'Session error. The bidirectional stream session may have been invalidated.',
    parsing: 'Failed to parse response from Bedrock. The response format was unexpected.',
    api: 'AWS authentication error. Check your credentials and permissions.',
    unknown: 'Some random error occurred in the system',
  };

  it.each([
    ['connect ECONNREFUSED 127.0.0.1:443', 'connection'],
    ['getaddrinfo ENOTFOUND bedrock.us-east-1.amazonaws.com', 'connection'],
    ['Request timeout after 30000ms', 'timeout'],
    ['Connection timed out', 'timeout'],
    ['Request aborted', 'timeout'],
    ['Session closed', 'session'],
    ['Invalid JSON', 'parsing'],
    ['Failed to parse response', 'parsing'],
    ['Access denied to bedrock:InvokeModel', 'api'],
    ['Invalid credential provided', 'api'],
    ['Authentication failed', 'api'],
    ['Some random error occurred in the system', 'unknown'],
  ] as const)('reports "%s" as %s', async (message, type) => {
    expect(await fail(new Error(message))).toMatchObject({
      error: guidance[type],
      metadata: { errorType: type },
    });
  });

  it.each([
    ['string error', 'string error'],
    [null, 'null'],
  ])('reports a thrown value of %j', async (error, message) => {
    expect(await fail(error)).toMatchObject({ error: message, metadata: { errorType: 'unknown' } });
  });
});

it('returns final transcripts after audio END_TURN and retains padded audio chunks', async () => {
  const start = (contentId: string, generationStage: string) => ({
    contentStart: {
      contentId,
      role: 'ASSISTANT',
      type: 'TEXT',
      additionalModelFields: JSON.stringify({ generationStage }),
    },
  });
  const word = (contentId: string, content: string) => ({
    textOutput: { contentId, role: 'ASSISTANT', content },
  });
  const close = (contentId: string, stopReason: string) => ({
    contentEnd: { contentId, stopReason },
  });
  const early = [
    { completionStart: { completionId: 'completion' } },
    start('preview', 'SPECULATIVE'),
    word('preview', 'Unspoken preview'),
    close('preview', 'PARTIAL_TURN'),
    start('interrupt', 'FINAL'),
    word('interrupt', '{"interrupted":true}'),
    close('interrupt', 'INTERRUPTED'),
    { audioOutput: { content: 'AQI=' } },
    { audioOutput: { content: 'AwQFBg==' } },
    { contentEnd: { contentId: 'audio', type: 'AUDIO', stopReason: 'END_TURN' } },
  ];
  const final = [
    start('spoken', 'FINAL'),
    word('spoken', 'Actual '),
    word('spoken', 'speech'),
    close('spoken', 'END_TURN'),
    { completionEnd: { stopReason: 'END_TURN' } },
  ];
  let flushed = false;
  const events: object[] = [];
  const request = (async () => {
    const [channel] = (await once(server, 'stream')) as [http2.ServerHttp2Stream];
    channel.respond({ ':status': 200, 'content-type': 'application/vnd.amazon.eventstream' });
    reply(early).pipe(channel, { end: false });
    // The service flushes the last text block after it receives promptEnd.
    let pending = Buffer.alloc(0);
    for await (const chunk of channel) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= pending.readUInt32BE()) {
        const length = pending.readUInt32BE();
        const [event] = await decodeRequest(pending.subarray(0, length));
        pending = pending.subarray(length);
        if (!event) {
          continue;
        }
        events.push(event);
        if ('promptEnd' in event && !flushed) {
          flushed = true;
          reply(final).pipe(channel, { end: false });
        }
      }
    }
    channel.end();
  })();
  const provider = new NovaSonicProvider(sonic25, {
    config: {
      region: 'us-east-1',
      audioOutputConfiguration: {
        ...pcm,
        sampleRateHertz: 48000,
        sampleSizeBits: 24,
        channelCount: 2,
      },
    },
  });
  const result = await provider.callApi('AA==');
  await request;
  expect(events.filter((event) => 'promptEnd' in event)).toHaveLength(1);
  expect(events.at(-1)).toEqual({ sessionEnd: {} });
  expect(result.error).toBeUndefined();
  expect(result.output).toBe('Actual speech\n');
  expect(result.audio?.transcript).toBe('Actual speech\n');
  const wav = Buffer.from(result.audio!.data!, 'base64');
  expect(wav.readUInt16LE(22)).toBe(2);
  expect(wav.readUInt32LE(24)).toBe(48_000);
  expect(wav.readUInt32LE(28)).toBe(288_000);
  expect(wav.readUInt16LE(32)).toBe(6);
  expect(wav.readUInt16LE(34)).toBe(24);
  expect(wav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  expect(provider['sessions'].size).toBe(0);
});

const count = (input: number, output: number) => ({
  usageEvent: { totalInputTokens: input, totalOutputTokens: output, totalTokens: input + output },
});
const billed = { prompt: 20, completion: 10, total: 30, numRequests: 1 };
it.each([sonic2, sonic25])(
  'retains the latest cumulative usage without summing duplicate events for %s',
  async (model) => {
    const latest = {
      usageEvent: {
        ...count(20, 10).usageEvent,
        details: {
          delta: {
            input: { speechTokens: 5, textTokens: 5 },
            output: { speechTokens: 6, textTokens: 2 },
          },
          total: {
            input: { speechTokens: 15, textTokens: 5 },
            output: { speechTokens: 8, textTokens: 2 },
          },
        },
      },
    };
    const { events, result } = await stream(new NovaSonicProvider(model), [
      count(10, 2),
      latest,
      latest,
      { usageEvent: { totalInputTokens: -1, totalOutputTokens: 'invalid', totalTokens: null } },
      text('Answer'),
    ]);
    expect(result.output).toBe('Answer\n');
    expect(result.tokenUsage).toEqual(billed);
    expect(result.cost).toBeUndefined();
    expect(events.filter((event) => event.sessionEnd)).toHaveLength(1);
  },
);

it.each([true, false])(
  'preserves reported usage on a failed stream (usage reported: %s)',
  async (reported) => {
    const provider = new NovaSonicProvider();
    let authorization: string | undefined;
    server.once(
      'stream',
      (channel: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
        authorization = headers.authorization;
        channel.respond({ ':status': 200, 'content-type': 'application/vnd.amazon.eventstream' });
        // A malformed response aborts the upload, so the server may never see request EOF.
        channel.resume();
        reply(reported ? [count(20, 10), malformed] : [malformed]).pipe(channel);
      },
    );
    const result = await provider.callApi('AQI=');
    expect(authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(result.error).toContain('Failed to parse response');
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage).toEqual(reported ? billed : { numRequests: 1 });
    expect(result.cost).toBeUndefined();
    expect(provider['sessions'].size).toBe(0);
  },
);

it('keeps cumulative usage isolated between concurrent calls and preserves reported zero counts', async () => {
  let index = 0;
  server.on('stream', (channel: http2.ServerHttp2Stream) => {
    channel.respond({ ':status': 200, 'content-type': 'application/vnd.amazon.eventstream' });
    const response = index++ === 0 ? [count(20, 10), text('Billed')] : [count(0, 0), text('Free')];
    reply([...response, endTurn]).pipe(channel, { end: false });
    channel.resume();
    channel.on('end', () => channel.end());
  });
  const provider = new NovaSonicProvider();
  const results = await Promise.all([provider.callApi('AA=='), provider.callApi('AQ==')]);
  expect(sessions.size).toBe(2);
  expect(results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ output: 'Billed\n', tokenUsage: billed }),
      expect.objectContaining({
        output: 'Free\n',
        tokenUsage: { prompt: 0, completion: 0, total: 0, numRequests: 1 },
      }),
    ]),
  );
  expect(provider['sessions'].size).toBe(0);
});
