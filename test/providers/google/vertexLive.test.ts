import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import { GoogleLiveProvider } from '../../../src/providers/google/live';
import { VertexLiveProvider } from '../../../src/providers/google/vertexLive';
import { loadApiProvider } from '../../../src/providers/index';
import { TestProviderRequestSchema } from '../../../src/types/api/providers';
import { TestSuiteConfigSchema } from '../../../src/types/index';
import { ProviderOptionsSchema } from '../../../src/validators/providers';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mixedUsage, mockLiveSocket, outputTranscript } from './liveSocket';

import type { ProviderOptions } from '../../../src/types/index';

vi.mock('ws');
describe('VertexLiveProvider', () => {
  const model = 'gemini-live-2.5-flash-native-audio';
  const extendedModel = 'gemini-3.8-live-extended-thinking';
  const mockAuth = vi.fn();
  const getRequestHeaders = vi.fn();
  let ws: ReturnType<typeof mockLiveSocket>;
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({
      GOOGLE_API_KEY: 'gemini-key-must-not-be-used',
      VERTEX_API_KEY: 'vertex-key-must-not-be-used',
      VERTEX_PROJECT_ID: '',
      GOOGLE_PROJECT_ID: '',
      GOOGLE_CLOUD_PROJECT: '',
      VERTEX_REGION: '',
      VERTEX_API_VERSION: '',
      GOOGLE_CLOUD_LOCATION: '',
    });
    vi.resetAllMocks();
    vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockImplementation(mockAuth);
    getRequestHeaders.mockResolvedValue(
      new Headers({ authorization: 'Bearer oauth-token', 'x-goog-user-project': 'quota-project' }),
    );
    mockAuth.mockResolvedValue({ client: { getRequestHeaders }, projectId: 'adc-project' });
    ws = mockLiveSocket();
  });

  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  const vertex = (options: ProviderOptions = {}) => new VertexLiveProvider(model, options);
  const turnComplete = { serverContent: { turnComplete: true } };
  const pcm = { mimeType: 'audio/pcm;rate=16000', data: 'AQACAA==' };
  const clientText = (text: string, turnComplete: boolean) => ({
    clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete },
  });

  it('uses ADC and its quota project for a Vertex text turn with billed audio output', async () => {
    const provider = vertex();
    expect(provider.id()).toBe(`vertex:live:${model}`);
    expect(provider.toString()).toBe(`[Vertex Live Provider ${model}]`);
    ws.respond(
      outputTranscript('Answer: '),
      {},
      { futureMessage: {} },
      { usageMetadata: mixedUsage },
      {
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } }],
          },
          outputTranscription: { text: 'Paris.' },
          turnComplete: true,
        },
      },
    );
    const response = await provider.callApi('Capital of France?');
    expect(WebSocket).toHaveBeenCalledWith(
      'wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent',
      { headers: { authorization: 'Bearer oauth-token', 'x-goog-user-project': 'quota-project' } },
    );
    const [setup, ...input] = ws.sent();
    expect(setup.setup).toMatchObject({
      model: `projects/adc-project/locations/us-central1/publishers/google/models/${model}`,
      generationConfig: { responseModalities: ['AUDIO'] },
      outputAudioTranscription: {},
    });
    expect(input).toEqual([clientText('Capital of France?', true)]);
    expect(response).toMatchObject({
      output: { text: 'Answer: Paris.' },
      audio: { transcript: 'Answer: Paris.' },
      tokenUsage: { prompt: 1000, completion: 500, total: 1500 },
    });
    expect(Buffer.from(response.audio!.data!, 'base64').subarray(44)).toEqual(
      Buffer.from([1, 0, 2, 0]),
    );
    expect(response.cost).toBeCloseTo(0.003, 12);
    expect(ws.close).toHaveBeenCalled();
  });

  it('sends Gemini 4 Live Translate recordings to the global endpoint with an explicit stream end', async () => {
    const provider = new VertexLiveProvider('gemini-4-live-translate', {
      config: { generationConfig: { translationConfig: { targetLanguageCode: 'es' } } },
    });
    ws.respond(outputTranscript('Buenas.', { turnComplete: true }));
    const result = await provider.callApi(
      JSON.stringify([{ role: 'user', parts: [{ inlineData: pcm }] }]),
    );
    expect(WebSocket).toHaveBeenCalledWith(
      expect.stringContaining('wss://aiplatform.googleapis.com/'),
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer oauth-token' }),
      }),
    );
    const [{ setup }, ...input] = ws.sent();
    expect(setup.model).toBe(
      'projects/adc-project/locations/global/publishers/google/models/gemini-4-live-translate',
    );
    expect(input).toEqual([
      { realtimeInput: { audio: pcm } },
      { realtimeInput: { audioStreamEnd: true } },
    ]);
    expect(result.output.text).toBe('Buenas.');
  });

  it('uses realtime text on standard 3.8 Live', async () => {
    ws.respond(outputTranscript('Answer', { turnComplete: true }));
    const result = await new VertexLiveProvider('gemini-3.8-live', {}).callApi('Question');
    expect(ws.sent()[1]).toEqual({ realtimeInput: { text: 'Question' } });
    expect(result.output.text).toBe('Answer');
  });

  it.each([
    ['gemini-robotics-er-2-streaming-preview', 'v1', {}, 'Locate the cup'],
    [
      'gemini-3.5-live-translate-preview',
      'v1beta1',
      { translationConfig: { targetLanguageCode: 'en' } },
      JSON.stringify([{ role: 'user', parts: [{ inlineData: pcm }] }]),
    ],
  ] as const)(
    'accepts the Cloud API version for %s',
    async (modelName, apiVersion, generationConfig, prompt) => {
      ws.respond(turnComplete);
      const provider = new VertexLiveProvider(modelName, {
        config: { apiVersion, generationConfig },
      });
      expect((await provider.callApi(prompt)).error).toBeUndefined();
      expect(ws.sent()[0].setup.model).toContain(`/models/${modelName}`);
      expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain(`aiplatform.${apiVersion}.`);
    },
  );

  const aliases = {
    GOOGLE_PROJECT_ID: 'google-env',
    GOOGLE_CLOUD_PROJECT: 'cloud-env',
    GOOGLE_CLOUD_LOCATION: 'us-west1',
  };
  it('selects file aliases ahead of process settings and sends the model to that region', async () => {
    mockProcessEnv({ VERTEX_PROJECT_ID: 'ambient', VERTEX_REGION: 'us-west1' });
    ws.respond(turnComplete);
    await cliState.withEnvFileOverrides(
      { GOOGLE_CLOUD_PROJECT: 'file', GOOGLE_CLOUD_LOCATION: 'europe-west2' },
      () => vertex().callApi('hello'),
    );
    expect(ws.sent()[0].setup.model).toContain('projects/file/locations/europe-west2/');
    expect(new URL(String(vi.mocked(WebSocket).mock.calls[0][0])).host).toBe(
      'europe-west2-aiplatform.googleapis.com',
    );
  });
  const vertexEnv = { ...aliases, VERTEX_PROJECT_ID: 'vertex-env', VERTEX_REGION: 'us-east4' };
  it.each([
    [{ env: aliases }, 'google-env', 'us-west1', 'us-west1-aiplatform.googleapis.com'],
    [
      { env: { VERTEX_PROJECT_ID: '', VERTEX_REGION: '' } },
      'adc-project',
      'us-central1',
      'us-central1-aiplatform.googleapis.com',
    ],
    [{ env: vertexEnv }, 'vertex-env', 'us-east4', 'us-east4-aiplatform.googleapis.com'],
    [
      { env: vertexEnv, config: { projectId: 'explicit', region: 'global' } },
      'explicit',
      'global',
      'aiplatform.googleapis.com',
    ],
  ])(
    'connects with the effective project and location for %j',
    async (options, project, region, host) => {
      ws.respond(turnComplete);
      // Prove scope outranks alias order even with a competing Vertex-specific setting.
      const scope = { VERTEX_PROJECT_ID: 'suite', VERTEX_REGION: 'us-east1' };
      await cliState.withEnv(scope, () => vertex(options).callApi('Hello'));
      expect(ws.sent()[0].setup.model).toBe(
        `projects/${project}/locations/${region}/publishers/google/models/${model}`,
      );
      expect(new URL(String(vi.mocked(WebSocket).mock.calls[0][0])).host).toBe(host);
    },
  );

  it('uses effective prompt config and forwards service-account auth options', async () => {
    const authOptions = {
      credentials: '{"type":"service_account"}',
      keyFilename: '/test/key.json',
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      googleAuthOptions: { quotaProjectId: 'billing-project' },
    };
    ws.respond(turnComplete);
    await vertex({ config: { projectId: 'base-project', region: 'global' } }).callApi('Hello', {
      prompt: {
        raw: 'Hello',
        label: 'Hello',
        config: { projectId: 'override-project', region: 'us-east4', ...authOptions },
      },
      vars: {},
    });
    expect(mockAuth).toHaveBeenCalledWith(authOptions);
    expect(ws.sent()[0].setup.model).toContain('projects/override-project/locations/us-east4/');
    expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain(
      'wss://us-east4-aiplatform.googleapis.com/',
    );
  });

  it.each(['provider', 'suite', 'provider-test request'])(
    'preserves Google Cloud aliases through parsed %s config and provider loading',
    async (source) => {
      const id = `vertex:live:${model}`;
      const env = {
        GOOGLE_CLOUD_PROJECT: 'parsed-project',
        GOOGLE_CLOUD_LOCATION: 'europe-west4',
        VERTEX_API_VERSION: 'v1beta1',
      };
      const options =
        source === 'provider'
          ? ProviderOptionsSchema.parse({ id, env })
          : source === 'provider-test request'
            ? TestProviderRequestSchema.parse({ providerOptions: { id, env } }).providerOptions
            : {};
      const suiteEnv =
        source === 'suite'
          ? TestSuiteConfigSchema.parse({ prompts: ['Hello'], providers: [id], env }).env
          : undefined;
      const competing = { VERTEX_PROJECT_ID: 'other-project', VERTEX_REGION: 'us-east1' };
      const provider = await loadApiProvider(id, { options, env: suiteEnv ?? competing });
      ws.respond(turnComplete);
      await provider.callApi('Hello');
      const { setup } = ws.sent()[0];
      expect(setup.model).toBe(
        `projects/parsed-project/locations/europe-west4/publishers/google/models/${model}`,
      );
      expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain(
        'wss://europe-west4-aiplatform.googleapis.com/',
      );
      expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain('aiplatform.v1beta1.');
    },
  );

  it('does not fall back to API keys when ADC is unavailable', async () => {
    mockAuth.mockRejectedValue(new Error('credential details must not be exposed'));
    await expect(
      new VertexLiveProvider(model, { config: { apiKey: 'explicit-key' } }).callApi('Hello'),
    ).rejects.toThrow('Vertex Live requires Google Cloud OAuth credentials');
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it('requires a project ID', async () => {
    mockAuth.mockResolvedValue({ client: { getRequestHeaders }, projectId: undefined });
    await expect(new VertexLiveProvider(model, {}).callApi('Hello')).rejects.toThrow(
      'requires a project ID',
    );
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it.each(['expired', 'missing'])('reports %s OAuth tokens before connecting', async (reason) => {
    if (reason === 'expired') {
      getRequestHeaders.mockRejectedValue(new Error('refresh_token=secret'));
    } else {
      getRequestHeaders.mockResolvedValue(new Headers());
    }
    await expect(new VertexLiveProvider(model, {}).callApi('Hello')).rejects.toThrow(
      'could not obtain an OAuth access token',
    );
    expect(WebSocket).not.toHaveBeenCalled();
  });

  const call = { toolCall: { functionCalls: [{ id: '1', name: 'lookup', args: {} }] } };
  const reply = {
    toolResponse: {
      functionResponses: [{ id: '1', name: 'lookup', response: { answer: 'ORCHID' } }],
    },
  };

  it('waits for fresh IDLE after a Vertex Extended Thinking tool before sending the next turn', async () => {
    const tool = createDeferred<{ answer: string }>();
    const provider = new VertexLiveProvider(extendedModel, {
      config: {
        tools: [{ function_declarations: [{ name: 'lookup' }] }],
        functionToolCallbacks: { lookup: () => tool.promise },
      },
    });
    const { response } = await ws.start(
      provider,
      JSON.stringify([
        { role: 'user', content: 'Look up the name.' },
        { role: 'user', content: 'Repeat it.' },
      ]),
    );
    expect(ws.sent()[0].setup).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
      tools: [{ functionDeclarations: [{ name: 'lookup', behavior: 'NON_BLOCKING' }] }],
    });
    await ws.emit(call);
    await ws.emit({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
    tool.resolve({ answer: 'ORCHID' });
    await ws.emit(outputTranscript('ORCHID. ', { turnComplete: true }));
    expect(ws.sent().slice(1)).toEqual([{ realtimeInput: { text: 'Look up the name.' } }, reply]);
    await ws.emit({ interactionStatus: 'IDLE' });
    expect(ws.sent()[3]).toEqual({ realtimeInput: { text: 'Repeat it.' } });
    await ws.emit(outputTranscript('ORCHID.', { interactionStatus: 'IDLE' }));
    expect((await response).output.text).toBe('ORCHID. ORCHID.');
  });

  it('rejects blocking tools in aliased Vertex declarations', async () => {
    const response = await new VertexLiveProvider(extendedModel, {
      config: { tools: [{ function_declarations: [{ name: 'lookup', behavior: 'BLOCKING' }] }] },
    }).callApi('Hello');
    expect(response.error).toContain('requires NON_BLOCKING');
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it('sends the tool reply before consuming queued bookkeeping and final Vertex turns', async () => {
    const tool = createDeferred<{ answer: string }>();
    const { response } = await ws.start(
      vertex({ config: { functionToolCallbacks: { lookup: () => tool.promise } } }),
    );
    await ws.emit(call);
    await ws.emit({ serverContent: { generationComplete: true } });
    await ws.emit(turnComplete);
    await ws.emit(outputTranscript('ORCHID', { turnComplete: true }));
    tool.resolve({ answer: 'ORCHID' });
    expect((await response).output.text).toBe('ORCHID');
    expect(ws.sent().slice(2)).toEqual([reply]);
  });

  const recording = [
    { realtimeInput: { activityStart: {} } },
    { realtimeInput: { audio: pcm } },
    { realtimeInput: { activityEnd: {} } },
  ];
  it.each([
    ['PCM alone', [{ inlineData: pcm }], recording],
    [
      'context before PCM',
      [{ inlineData: pcm }, { text: 'Identify the city.' }],
      [clientText('Identify the city.', false), ...recording],
    ],
  ])('sends explicit activity boundaries for %s', async (_, parts, messages) => {
    ws.respond(turnComplete);
    await vertex().callApi(JSON.stringify([{ role: 'user', parts }]));
    expect(ws.sent()[0].setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: { disabled: true },
    });
    expect(ws.sent().slice(1)).toEqual(messages);
  });

  it('ends the Vertex image turn with its text prompt', async () => {
    const image = { mimeType: 'image/jpeg', data: 'AQID' };
    ws.respond(turnComplete);
    await vertex().callApi(
      JSON.stringify([
        { role: 'user', parts: [{ text: 'Identify the city.' }, { inlineData: image }] },
      ]),
    );
    expect(ws.sent().slice(1)).toEqual([
      { realtimeInput: { video: image } },
      clientText('Identify the city.', true),
    ]);
  });

  it('surfaces the code and explanation of a quota failure', async () => {
    ws.respond({ error: { code: 429, message: 'Quota exhausted' } });
    const result = await vertex().callApi('Hello');
    expect(result.error).toContain('429');
    expect(result.error).toContain('Quota exhausted');
    expect(result.output).toBeUndefined();
    expect(ws.close).toHaveBeenCalled();
  });

  it('does not expose socket authentication headers in connection errors', async () => {
    const log = vi.spyOn(logger, 'error');
    const { response } = await ws.start(vertex());
    ws.onerror?.({
      message: 'Unexpected server response: 403',
      target: { headers: { authorization: 'Bearer secret-token' } },
    } as unknown as WebSocket.ErrorEvent);
    const result = await response;
    expect(result.error).toContain('403');
    expect(result.error).not.toContain('secret-token');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-token');
  });

  it('reports unexpected close and model availability errors', async () => {
    const { response } = await ws.start(vertex());
    ws.onclose?.({ code: 1008, reason: 'Publisher model is not found' } as WebSocket.CloseEvent);
    expect((await response).error).toContain('Publisher model is not found');
  });
  it.each([
    [{ env: { VERTEX_API_VERSION: 'v1beta1' } }, 'v1', 'v1beta1'],
    [{}, 'v1beta1', 'v1beta1'],
    [{ config: { apiVersion: 'v1' }, env: { VERTEX_API_VERSION: 'v1beta1' } }, 'v1beta1', 'v1'],
    [{ env: { VERTEX_API_VERSION: '' } }, 'v1beta1', 'v1'],
  ] as const)(
    'resolves the API version from %j with process version %s',
    async (options, processVersion, apiVersion) => {
      const restoreVersion = mockProcessEnv({ VERTEX_API_VERSION: processVersion });
      try {
        const { response: result } = await ws.start(
          new VertexLiveProvider(model, options as ProviderOptions),
        );
        expect(vi.mocked(WebSocket).mock.calls[0][0]).toBe(
          `wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.${apiVersion}.LlmBidiService/BidiGenerateContent`,
        );
        await ws.emit(turnComplete);
        expect((await result).error).toBeUndefined();
      } finally {
        restoreVersion();
      }
    },
  );
  it('uses the Vertex multi-region endpoint for Gemini Live in the EU', async () => {
    const { response: result } = await ws.start(
      new VertexLiveProvider('gemini-3.8-live', { config: { region: 'eu' } }),
    );
    expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain(
      'wss://aiplatform.eu.rep.googleapis.com/',
    );
    expect(ws.sent()[0].setup.model).toContain('/locations/eu/');
    await ws.emit(turnComplete);
    await result;
  });

  describe('Live speech recognition', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const liveTranscribe = 'gemini-3.5-transcribe-live';
    const liveTranscribe1 = 'gemini-transcribe-live-1';
    const recording = JSON.stringify([
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=16000', data: 'AAAAAA==' } }],
      },
    ]);

    it.each([
      [
        'google',
        'generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.',
        `models/${liveTranscribe}`,
      ],
      [
        'vertex',
        'aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.',
        `projects/adc-project/locations/global/publishers/google/models/${liveTranscribe}`,
      ],
    ] as const)('grades only committed speech on %s', async (prefix, endpoint, modelId) => {
      const config = {
        generationConfig: { inputAudioTranscription: { languageCodes: ['en-US'] } },
      };
      const provider =
        prefix === 'vertex'
          ? new VertexLiveProvider(liveTranscribe, { config })
          : new GoogleLiveProvider(liveTranscribe, { config: { ...config, apiKey: 'test-key' } });
      const { response: result } = await ws.start(provider, recording);
      expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain(endpoint);
      expect(ws.sent()).toEqual([
        {
          setup: {
            model: modelId,
            generationConfig: { responseModalities: ['TEXT'] },
            inputAudioTranscription: { languageCodes: ['en-US'] },
          },
        },
        { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AAAAAA==' } } },
        { realtimeInput: { audioStreamEnd: true } },
      ]);
      await ws.emit({ serverContent: { interimInputTranscription: { text: 'draft' } } });
      await ws.emit({ serverContent: { inputTranscription: { text: 'First segment.' } } });
      await ws.emit({
        serverContent: {
          inputTranscription: { text: 'Second segment.' },
          turnComplete: prefix === 'vertex',
        },
        usageMetadata: { promptTokenCount: 100, responseTokenCount: 10, totalTokenCount: 110 },
      });
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(result).resolves.toMatchObject({
        output: { text: 'First segment.\nSecond segment.' },
        cost: expect.closeTo((3.5 * 100 + 21 * 10) / 1e6, 10),
      });
    });

    it.each([
      [
        'google',
        'generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.',
        'models/',
      ],
      [
        'vertex',
        'aiplatform.us.rep.googleapis.com/ws/google.cloud.aiplatform.v1.',
        'projects/adc-project/locations/us/publishers/google/models/',
      ],
    ])(
      'grades final Transcribe Live 1 segments on %s at 8 kHz',
      async (prefix, endpoint, modelPrefix) => {
        const provider =
          prefix === 'vertex'
            ? new VertexLiveProvider(liveTranscribe1, {})
            : new GoogleLiveProvider(liveTranscribe1, { config: { apiKey: 'test-key' } });
        const { response } = await ws.start(provider, recording.replace('16000', '8000'));
        expect(vi.mocked(WebSocket).mock.calls[0][0]).toContain(endpoint);
        expect(ws.sent()).toEqual([
          {
            setup: {
              model: modelPrefix + liveTranscribe1,
              generationConfig: { responseModalities: ['TEXT'] },
              inputAudioTranscription: {},
            },
          },
          { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=8000', data: 'AAAAAA==' } } },
          { realtimeInput: { audioStreamEnd: true } },
        ]);
        await ws.emit(
          { serverContent: { inputTranscription: { text: 'First.' } } },
          { serverContent: { interimInputTranscription: { text: 'Draft' } } },
          {
            serverContent: { inputTranscription: { text: 'Second.' }, turnComplete: true },
            usageMetadata: { promptTokenCount: 100, responseTokenCount: 10, totalTokenCount: 110 },
          },
        );
        await vi.advanceTimersByTimeAsync(4_000);
        await expect(response).resolves.toMatchObject({
          output: { text: 'First.\nSecond.' },
          cost: expect.closeTo((2.5 * 100 + 15 * 10) / 1e6, 10),
        });
      },
    );

    it.each(['First. Second.', undefined])(
      'replaces SMART transcripts across turns with %s',
      async (text) => {
        const inputAudioTranscription = { mode: 'SMART', sourceText: 'Draft' };
        const provider = new VertexLiveProvider(liveTranscribe1, {
          config: { region: 'eu', generationConfig: { inputAudioTranscription } },
        });
        const twoRecordings = JSON.stringify([...JSON.parse(recording), ...JSON.parse(recording)]);
        const { response } = await ws.start(provider, twoRecordings);
        expect(ws.sent()[0].setup).toMatchObject({
          model: expect.stringContaining('/locations/eu/'),
          realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
          inputAudioTranscription,
        });
        const turn = [
          { realtimeInput: { activityStart: {} } },
          { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AAAAAA==' } } },
          { realtimeInput: { activityEnd: {} } },
        ];
        expect(ws.sent().slice(1)).toEqual(turn);
        await ws.emit({ serverContent: { inputTranscription: { text: 'First.' } } });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(ws.sent().slice(4)).toEqual(turn);
        await ws.emit(
          { serverContent: { interimInputTranscription: { text: 'Edit' } } },
          { serverContent: { inputTranscription: { text }, turnComplete: true } },
        );
        await vi.advanceTimersByTimeAsync(4_000);
        await expect(response).resolves.toMatchObject({ output: { text: text ?? '' } });
      },
    );

    it('requires a supported Vertex multi-region for Transcribe Live 1', async () => {
      const provider = new VertexLiveProvider(liveTranscribe1, { config: { region: 'global' } });
      await expect(provider.callApi(recording)).rejects.toThrow(
        'Vertex gemini-transcribe-live-1 requires region "us" or "eu".',
      );
      expect(mockAuth).not.toHaveBeenCalled();
      expect(WebSocket).not.toHaveBeenCalled();
    });

    it.each([
      [liveTranscribe1, '24000', ' or audio/pcm;rate=8000'],
      [liveTranscribe, '8000', ''],
    ])('rejects unsupported PCM rates for %s', async (model, rate, extra) => {
      const provider = new GoogleLiveProvider(model, { config: { apiKey: 'test-key' } });
      await expect(provider.callApi(recording.replace('16000', rate))).resolves.toEqual({
        error: `Gemini Live transcription requires raw 16-bit mono PCM audio at audio/pcm;rate=16000${extra}.`,
      });
      expect(WebSocket).not.toHaveBeenCalled();
    });

    describe.each(['google', 'vertex'])('%s Live transcription', (prefix) => {
      const startTranscription = (prompt = recording) =>
        ws.start(
          prefix === 'vertex'
            ? new VertexLiveProvider(liveTranscribe, {})
            : new GoogleLiveProvider(liveTranscribe, { config: { apiKey: 'test-key' } }),
          prompt,
        );
      const twoRecordings = JSON.stringify([...JSON.parse(recording), ...JSON.parse(recording)]);
      const turnComplete = { serverContent: { turnComplete: true, interactionStatus: 'IDLE' } };
      const interim = { serverContent: { interimInputTranscription: { text: 'draft' } } };
      const transcript = (text: string) => ({ serverContent: { inputTranscription: { text } } });

      it.each([0, 1, 2])(
        'retains all speech when turnComplete follows %i segments',
        async (after) => {
          const { response: result } = await startTranscription();
          const frames: object[] = [transcript('First segment.'), transcript('Second segment.')];
          frames.splice(after, 0, turnComplete);
          await ws.emit(...frames);
          await vi.advanceTimersByTimeAsync(4_000);
          await expect(result).resolves.toMatchObject({
            output: { text: 'First segment.\nSecond segment.' },
          });
          expect(ws.close).toHaveBeenCalledTimes(1);
        },
      );

      it.each(['silence', 'trailing speech'])(
        'waits for %s before sending the next recording',
        async (first) => {
          const { response: result } = await startTranscription(twoRecordings);
          await ws.emit(turnComplete);
          expect(ws.sent()).toHaveLength(3);
          if (first === 'trailing speech') {
            await ws.emit(transcript('First recording.'));
          }
          await vi.advanceTimersByTimeAsync(4_000);
          expect(ws.sent().slice(3)).toEqual([
            { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AAAAAA==' } } },
            { realtimeInput: { audioStreamEnd: true } },
          ]);
          await ws.emit(turnComplete);
          await ws.emit(transcript('Second recording.'));
          await vi.advanceTimersByTimeAsync(4_000);
          const text =
            first === 'silence' ? 'Second recording.' : 'First recording.\nSecond recording.';
          await expect(result).resolves.toMatchObject({ output: { text } });
          expect(ws.sent()).toHaveLength(5);
          expect(ws.close).toHaveBeenCalledTimes(1);
        },
      );

      it.each([
        { frames: [interim, turnComplete], final: 'Final speech.' },
        { frames: [turnComplete, interim], final: 'Final speech.' },
        { frames: [interim, turnComplete], final: '' },
      ])("waits for final transcript '$final' after $frames", async ({ frames, final }) => {
        const { response: result } = await startTranscription();
        await ws.emit(...frames);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(ws.close).not.toHaveBeenCalled();
        await ws.emit(turnComplete);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(ws.close).not.toHaveBeenCalled();
        await ws.emit(transcript(final));
        await vi.advanceTimersByTimeAsync(4_000);
        await expect(result).resolves.toMatchObject({ output: { text: final } });
      });

      it('extends the completion grace for trailing finalized speech', async () => {
        const { response: result } = await startTranscription();
        await ws.emit(turnComplete);
        await vi.advanceTimersByTimeAsync(3_000);
        await ws.emit(transcript('Final speech.'));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(ws.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(result).resolves.toMatchObject({ output: { text: 'Final speech.' } });
      });

      it.each([
        { scenario: 'speech', frames: [transcript('Hello'), turnComplete], expected: 'Hello' },
        {
          scenario: 'trailing speech',
          frames: [turnComplete, transcript('Hello')],
          expected: 'Hello',
        },
        { scenario: 'silence', frames: [turnComplete], expected: '' },
      ])(
        'finishes $scenario when the peer closes normally during the grace period',
        async ({ frames, expected }) => {
          const { response: result } = await startTranscription();
          // A socket may deliver several frames and close before their async handlers run.
          for (const frame of frames) {
            void ws.emit(frame);
          }
          Object.assign(ws, { readyState: WebSocket.CLOSED });
          ws.onclose?.({ code: 1000, wasClean: true } as WebSocket.CloseEvent);
          await expect(result).resolves.toMatchObject({ output: { text: expected } });
          expect(ws.close).not.toHaveBeenCalled();
        },
      );

      it('requires a completion marker for the last recording on a normal close', async () => {
        const { response: result } = await startTranscription(twoRecordings);
        await ws.emit(turnComplete);
        await vi.advanceTimersByTimeAsync(4_000);
        await ws.emit(transcript('Second recording.'));
        ws.onclose?.({ code: 1000, wasClean: true } as WebSocket.CloseEvent);
        await expect(result).resolves.toMatchObject({
          error: expect.stringContaining('closed unexpectedly'),
        });
      });

      it.each([
        {
          scenario: 'missing completion',
          frames: [transcript('Hello')],
          code: 1000,
          prompt: recording,
        },
        {
          scenario: 'unfinished speech',
          frames: [turnComplete, interim],
          code: 1000,
          prompt: recording,
        },
        { scenario: 'unsent recording', frames: [turnComplete], code: 1000, prompt: twoRecordings },
        { scenario: 'server error', frames: [turnComplete], code: 1011, prompt: recording },
      ])('reports a peer close with $scenario', async ({ frames, code, prompt }) => {
        const { response: result } = await startTranscription(prompt);
        await ws.emit(...frames);
        ws.onclose?.({ code, wasClean: true } as WebSocket.CloseEvent);
        await expect(result).resolves.toMatchObject({
          error: expect.stringContaining('closed unexpectedly'),
        });
      });
    });

    it.each([
      [
        {},
        'hello',
        'Gemini Live transcription requires raw 16-bit mono PCM audio at audio/pcm;rate=16000.',
      ],
      [
        { generationConfig: { responseModalities: ['AUDIO'] } },
        recording,
        'Gemini Live transcription requires the TEXT response modality.',
      ],
      [
        { generationConfig: { outputAudioTranscription: {} } },
        recording,
        'Gemini Live transcription produces text. Remove output audio transcription and speech settings.',
      ],
      [
        { systemInstruction: 'translate' },
        recording,
        'Gemini Live transcription accepts audio without tools or system instructions.',
      ],
      [
        { passthrough: { service_tier: 'flex' } },
        recording,
        'Gemini Live transcription supports only the Standard service tier.',
      ],
      [
        { apiVersion: 'v1alpha' },
        recording,
        'Gemini Live transcription requires apiVersion v1beta.',
      ],
    ])(
      'rejects unsupported transcription settings before opening a socket',
      async (config, prompt, error) => {
        const provider = new GoogleLiveProvider(liveTranscribe, {
          config: { apiKey: 'test-key', ...(config as ProviderOptions['config']) },
        });
        await expect(provider.callApi(prompt as string)).resolves.toEqual({ error });
        expect(WebSocket).not.toHaveBeenCalled();
      },
    );
  });

  const invalidApiVersion = 'Vertex Live apiVersion must be v1 or v1beta1.';
  it.each([
    [{ config: { apiVersion: 'v1alpha' } }, '', invalidApiVersion],
    [{ config: { apiVersion: 'v1beta' } }, '', invalidApiVersion],
    [
      { config: { region: 'example.com/path' } },
      '',
      'Vertex Live region must be a Google Cloud location ID.',
    ],
    [{ env: { VERTEX_API_VERSION: 'v1alpha' } }, '', invalidApiVersion],
    [{}, 'v1beta', invalidApiVersion],
  ] as const)(
    'rejects invalid endpoint options %j with process version %s before requesting credentials',
    async (options, processVersion, message) => {
      const restoreVersion = mockProcessEnv({ VERTEX_API_VERSION: processVersion });
      try {
        const provider = new VertexLiveProvider(model, options);
        await expect(provider.callApi('Hello')).rejects.toThrow(message);
        expect(mockAuth).not.toHaveBeenCalled();
        expect(WebSocket).not.toHaveBeenCalled();
      } finally {
        restoreVersion();
      }
    },
  );
});
