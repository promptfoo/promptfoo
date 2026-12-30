import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  createXAIVoiceProvider,
  XAI_VOICE_DEFAULT_WS_URL,
  XAI_VOICES,
  type XAIVoiceOptions,
} from '../../../src/providers/xai/voice';
import { mockProcessEnv } from '../../util/utils';

vi.mock('ws');

describe('xAI voice', () => {
  let handlers: Record<string, (...args: unknown[]) => unknown>;
  let restoreEnv: () => void;
  const send = vi.fn();
  const close = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    restoreEnv = mockProcessEnv({ XAI_API_KEY: undefined, XAI_API_BASE_URL: undefined });
    handlers = {};
    vi.mocked(WebSocket).mockImplementation(function () {
      return {
        on: (event: string, handler: (...args: unknown[]) => unknown) => {
          handlers[event] = handler;
        },
        send,
        close,
      } as unknown as WebSocket;
    });
  });

  afterEach(() => {
    restoreEnv();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  const receive = (event: Record<string, unknown>) =>
    handlers.message(Buffer.from(JSON.stringify(event)));
  const sentEvents = () => send.mock.calls.map(([event]) => JSON.parse(event));
  const start = async (config: XAIVoiceOptions = {}, model = '') => {
    const provider = createXAIVoiceProvider(`xai:voice:${model}`, {
      config: { apiKey: 'test-key', ...config },
    });
    const response = provider.callApi('Hello');
    await handlers.open();
    return { provider, response };
  };

  it('requires a key before opening a connection', async () => {
    const provider = createXAIVoiceProvider('xai:voice:');
    expect((await provider.callApi('Hello')).error).toContain('XAI_API_KEY');
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it('sends the default model, session settings and text input', async () => {
    const { provider, response } = await start();

    expect(provider.id()).toBe('xai:voice:grok-voice-think-fast-2.0');
    expect(String(provider)).toContain('xAI Voice Provider grok-voice-think-fast-2.0');
    expect(XAI_VOICE_DEFAULT_WS_URL).toBe('wss://api.x.ai/v1/realtime');
    expect(WebSocket).toHaveBeenCalledWith(
      'wss://api.x.ai/v1/realtime?model=grok-voice-think-fast-2.0',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }),
    );
    const pcm = { format: { type: 'audio/pcm', rate: 24000 } };
    expect(sentEvents()).toMatchObject([
      {
        type: 'session.update',
        session: {
          voice: 'ara',
          turn_detection: { type: 'server_vad' },
          audio: { input: pcm, output: pcm },
        },
      },
      {
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      },
      { type: 'response.create', response: { modalities: ['text', 'audio'] } },
    ]);
    await receive({ type: 'response.output_audio_transcript.delta', delta: 'Hello back' });
    await receive({ type: 'response.done' });
    expect(await response).toMatchObject({ output: 'Hello back' });
    expect(close).toHaveBeenCalledOnce();
  });

  const region = { region: 'eu-west-1' };
  const base = { ...region, apiBaseUrl: 'http://proxy.example/v2///' };
  const host = { ...base, apiHost: 'host.example' };
  const socket = 'ws://socket.example/path?mode=a&session=b';
  const envUrl = 'https://env.example/v1';
  const scopedUrl = 'https://scoped.example/v1';

  it.each([
    [region, undefined, undefined, 'wss://eu-west-1.api.x.ai/v1/realtime?model=grok-3%3Afast'],
    [{}, envUrl, '', 'wss://api.x.ai/v1/realtime?model=grok-3%3Afast'],
    [region, envUrl, undefined, 'wss://env.example/v1/realtime?model=grok-3%3Afast'],
    [region, envUrl, scopedUrl, 'wss://scoped.example/v1/realtime?model=grok-3%3Afast'],
    [base, envUrl, scopedUrl, 'ws://proxy.example/v2/realtime?model=grok-3%3Afast'],
    [host, undefined, undefined, 'wss://host.example/v1/realtime?model=grok-3%3Afast'],
    [{ ...host, websocketUrl: socket }, undefined, undefined, socket],
  ] as const)(
    'connects using config %j, process URL %s and scoped URL %s',
    async (config, processUrl, scoped, expected) => {
      mockProcessEnv({ XAI_API_BASE_URL: processUrl, XAI_API_KEY: 'process-key' });
      const provider = createXAIVoiceProvider('xai:voice:grok-3:fast', {
        config,
        env: { XAI_API_BASE_URL: scoped, XAI_API_KEY: 'scoped-key' },
      });
      const response = provider.callApi('Hello');
      expect(provider.id()).toBe('xai:voice:grok-3:fast');
      expect(WebSocket).toHaveBeenCalledWith(
        expected,
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer scoped-key' }),
        }),
      );
      await handlers.open();
      await receive({ type: 'response.done' });
      await response;
    },
  );

  it('exports the legacy voice tuple', () => {
    expect(XAI_VOICES).toEqual(['Ara', 'Rex', 'Sal', 'Eve', 'Leo']);
  });

  it.each([
    ['Ara', 'ara'],
    ['Rex', 'rex'],
    ['eve', 'eve'],
    ['TenantVoiceA', 'TenantVoiceA'],
    ['a1b2c3d4', 'a1b2c3d4'],
    ['voice_custom_123', 'voice_custom_123'],
  ])('sends voice %s and reports its normalized identity', async (voice, expected) => {
    const { response } = await start({ voice });
    expect(sentEvents()[0].session.voice).toBe(expected);
    await receive({ type: 'response.done' });
    expect((await response).metadata?.voice).toBe(expected);
  });

  it('uses the configured instructions, tools, manual turn detection, effort and modalities', async () => {
    const session = {
      instructions: 'Read numbers aloud.',
      reasoning: { effort: 'high' as const },
      turn_detection: null,
      tools: [
        { type: 'x_search' as const, allowed_x_handles: ['xai'] },
        { type: 'web_search' as const },
      ],
    };
    const { response } = await start({ ...session, modalities: ['text'] });
    expect(sentEvents()[0].session).toMatchObject(session);
    expect(sentEvents()[2].response.modalities).toEqual(['text']);
    await receive({ type: 'response.done' });
    await response;
  });

  it.each(['response.output_audio', 'response.audio'])(
    'joins transcript and audio from %s events',
    async (prefix) => {
      const { response } = await start();
      await receive({ type: `${prefix}.delta`, delta: Buffer.alloc(48000).toString('base64') });
      await receive({ type: `${prefix}_transcript.delta`, delta: 'Hello ' });
      await receive({ type: `${prefix}_transcript.delta`, delta: 'back' });
      await receive({ type: `${prefix}_transcript.done`, transcript: 'Hello back' });
      await receive({ type: `${prefix}.done` });
      await receive({ type: 'response.done' });
      const result = await response;
      expect(result).toMatchObject({
        output: 'Hello back',
        audio: { transcript: 'Hello back', format: 'wav' },
      });
      expect(Buffer.from(result.audio!.data!, 'base64').readUInt32LE(24)).toBe(24000);
      expect(result.cost).toBeUndefined();
    },
  );

  it('uses the requested output rate for PCM audio and preserves both chunks', async () => {
    const audio = {
      input: { format: { type: 'audio/pcm', rate: 32000 } },
      output: { format: { type: 'audio/pcm', rate: 16000 } },
    } as const;
    const turn_detection = {
      type: 'server_vad' as const,
      threshold: 0.75,
      silence_duration_ms: 500,
      prefix_padding_ms: 250,
    };
    const { response } = await start({ audio, turn_detection });
    expect(sentEvents()[0].session).toMatchObject({ audio, turn_detection });
    vi.setSystemTime(20000);
    const first = Buffer.alloc(16000, 1);
    const second = Buffer.alloc(16000, 2);
    await receive({ type: 'response.output_audio.delta', delta: first.toString('base64') });
    await receive({ type: 'response.audio.delta', delta: second.toString('base64') });
    await receive({ type: 'response.done' });

    const result = await response;
    const wav = Buffer.from(result.audio!.data!, 'base64');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.subarray(44).equals(Buffer.concat([first, second]))).toBe(true);
    expect(result.metadata).toMatchObject({ durationMs: 20000, hasAudio: true });
    expect(result.cost).toBeUndefined();
  });

  it.each([
    { type: 'audio/pcmu' as const, samples: [-32124, 32124] },
    { type: 'audio/pcma' as const, samples: [-5504, 5504] },
  ])(
    'returns playable PCM WAV from $type output without inferring billing duration',
    async ({ type, samples }) => {
      const { response } = await start({ audio: { output: { format: { type } } } });
      vi.setSystemTime(20000);
      await receive({
        type: 'response.audio.delta',
        delta: Buffer.alloc(8000, Buffer.from([0, 128])).toString('base64'),
      });
      await receive({ type: 'response.done' });

      const result = await response;
      expect(result.cost).toBeUndefined();
      expect(result.metadata).toMatchObject({ durationMs: 20000, hasAudio: true });
      expect(result.audio?.format).toBe('wav');
      const wav = Buffer.from(result.audio!.data!, 'base64');
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wav.readUInt16LE(20)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(8000);
      expect(wav.readUInt16LE(34)).toBe(16);
      expect(wav.readUInt32LE(40)).toBe(16000);
      expect([wav.readInt16LE(44), wav.readInt16LE(46)]).toEqual(samples);
    },
  );

  it('keeps legacy cost unknown without billing duration', async () => {
    const { response } = await start({}, 'grok-voice-think-fast-1.0');
    vi.setSystemTime(15000);
    await receive({ type: 'response.done' });
    expect((await response).cost).toBeUndefined();
  });

  const weatherTool = {
    type: 'function' as const,
    name: 'weather',
    description: 'Get weather',
    parameters: { type: 'object' as const, properties: { city: { type: 'string' } } },
  };
  const weatherCall = {
    type: 'response.function_call_arguments.done',
    name: 'weather',
    call_id: 'call-1',
    arguments: '{"city":"Paris"}',
  };

  it('exposes the parsed function call for assertions when no handler is configured', async () => {
    const { response } = await start({ tools: [weatherTool] });
    expect(sentEvents()[0].session.tools).toEqual([weatherTool]);
    await receive(weatherCall);
    await receive({ type: 'response.done' });
    expect((await response).output.functionCalls).toEqual([
      { name: 'weather', arguments: { city: 'Paris' } },
    ]);
  });

  it('sends a tool result before requesting the continuation', async () => {
    const handler = vi.fn().mockResolvedValue('Sunny');
    const { response } = await start({ tools: [weatherTool], functionCallHandler: handler });
    await receive(weatherCall);
    await receive({ type: 'response.done' });
    expect(handler.mock.contexts[0]).toMatchObject({ functionCallHandler: handler });
    expect(handler).toHaveBeenCalledWith('weather', '{"city":"Paris"}');
    expect(sentEvents().slice(-2)).toMatchObject([
      {
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: 'call-1', output: 'Sunny' },
      },
      { type: 'response.create' },
    ]);
    await receive({ type: 'response.output_audio_transcript.delta', delta: 'It is sunny.' });
    await receive({ type: 'response.done' });

    expect((await response).output).toEqual({
      text: 'It is sunny.',
      functionCalls: [{ name: 'weather', arguments: { city: 'Paris' }, result: 'Sunny' }],
    });
  });

  it.each([
    [undefined, 30000],
    [500, 500],
  ] as const)('closes a stalled request with timeout %s', async (websocketTimeout, deadline) => {
    const { response } = await start({ websocketTimeout });
    vi.advanceTimersByTime(deadline - 1);
    expect(close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(close).toHaveBeenCalledOnce();
    expect((await response).error).toContain('timed out');
  });

  it('returns provider errors without an estimated cost', async () => {
    const { response } = await start();
    await receive({ type: 'error', error: { message: 'Unsupported reasoning effort' } });

    expect(await response).toEqual({ error: 'xAI Voice error: Unsupported reasoning effort' });
    expect(close).toHaveBeenCalledOnce();
  });
});
