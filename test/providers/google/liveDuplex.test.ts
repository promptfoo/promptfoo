import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { GeminiProviderOptionsInputSchema } from '../../../src/contracts/providerConfig/google';
import { GoogleLiveDuplexProvider } from '../../../src/providers/google/liveDuplex';
import { mockProcessEnv } from '../../util/utils';

vi.mock('ws', () => ({
  default: Object.assign(vi.fn(), { OPEN: 1 }),
}));

const audio = (data: string, mimeType = 'audio/pcm;rate=16000') =>
  JSON.stringify([{ role: 'user', parts: [{ inlineData: { mimeType, data } }] }]);
const prompt = audio('AQI=');
const provider = (config: Record<string, unknown> = {}) =>
  new GoogleLiveDuplexProvider({
    env: { GEMINI_API_KEY: 'scoped-key' },
    config: { timeoutMs: 1200, responseWindowMs: 300, ...config },
  });

class Peer extends EventEmitter {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  send(raw: string, callback?: () => void) {
    this.sent.push(JSON.parse(raw));
    callback?.();
  }
  terminate() {
    this.readyState = 3;
    this.emit('close');
  }
  event(event_type: string, fields = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ event_type, ...fields })));
  }
  expectClosed() {
    expect(this.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  }
  start() {
    this.emit('open');
    this.event('interaction.created', { interaction_id: 'test' });
  }
}

describe('Gemini Live Duplex 1', () => {
  let peer: Peer;
  beforeEach(() => {
    vi.useFakeTimers();
    peer = new Peer();
    vi.mocked(WebSocket).mockImplementation(function () {
      return peer as unknown as WebSocket;
    });
    return mockProcessEnv({}, { clearPrefixes: ['GEMINI_', 'GOOGLE_', 'PALM_'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('paces audio and silence, separates speakers and waits for confirmed completion', async () => {
    const chunk = Buffer.alloc(3200, 1);
    const bytes = Buffer.concat([chunk, Buffer.from([1, 2])]);
    const result = provider({
      responseWindowMs: 500,
      linkedTargetId: 'promptfoo://provider/test',
      systemInstruction: 'Answer briefly.',
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'HIGH' },
        speechConfig: { voiceConfig: { voice: 'Fola' } },
      },
    }).callApi(audio(bytes.toString('base64')), {
      vars: {},
      prompt: {
        raw: 'recording',
        label: 'recording',
        config: { prefix: '', suffix: '', provider: 'echo', responseWindowMs: 300 },
      },
    });
    expect(WebSocket).toHaveBeenCalledWith(
      'wss://generativelanguage.googleapis.com/v1beta/interactions/live',
      expect.objectContaining({
        headers: { 'x-goog-api-key': 'scoped-key' },
        followRedirects: false,
      }),
    );
    peer.emit('open');
    expect(peer.sent).toEqual([
      {
        event_type: 'interaction.create',
        model: 'gemini-live-duplex-1',
        store: false,
        system_instruction: 'Answer briefly.',
        generation_config: {
          thinking_level: 'high',
          audio_config: { input_stream: 'audio/pcm;rate=16000' },
          speech_config: [{ voice: 'Fola' }],
        },
      },
    ]);
    peer.event('interaction.created', { interaction_id: 'test' });
    vi.advanceTimersByTime(99);
    expect(peer.sent.slice(1)).toEqual([
      { event_type: 'input.audio.append', data: chunk.toString('base64') },
    ]);
    peer.event('output.transcript.start', { transcript_id: 'm' });
    peer.event('output.transcript.start', { transcript_id: 'u', source: 'model' });
    peer.event('output.transcript.start', { transcript_id: 'u', source: 'user' });
    peer.event('output.transcript.delta', { transcript_id: 'u', text: 'Question' });
    peer.event('output.transcript.delta', {
      transcript_id: 'm',
      transcription_type: 'interim',
      text: 'Fife',
    });
    peer.event('output.audio.start', { mime_type: 'audio/pcm;rate=24000' });
    peer.event('output.audio.append', { data: 'AwQ=' });
    peer.event('output.audio.stop');
    peer.event('interaction.status_update', { status: 'idle', usage: { total_audio_seconds: 1 } });
    vi.advanceTimersByTime(101);
    expect(peer.sent.slice(2)).toEqual([
      { event_type: 'input.audio.append', data: 'AQI=' },
      { event_type: 'input.audio.append', data: Buffer.alloc(3200).toString('base64') },
    ]);
    vi.advanceTimersByTime(300);
    expect(peer.sent.filter((event) => event.event_type === 'input.audio.append')).toHaveLength(5);
    expect(peer.sent.at(-1)).toEqual({ event_type: 'interaction.complete' });
    expect(peer.readyState).toBe(1);
    peer.event('output.transcript.delta', { transcript_id: 'm', text: 'Five.' });
    const events = [
      { event_type: 'output.transcript.stop', transcript_id: 'm' },
      {
        event_type: 'interaction.completed',
        status: { code: 0 },
      },
    ];
    peer.emit('message', Buffer.from(JSON.stringify({ events })));
    const response = await result;
    expect(response).toMatchObject({
      output: { text: 'Five.' },
      metadata: { usage: { total_audio_seconds: 1 } },
    });
    expect(response.cost).toBeUndefined();
    const wav = Buffer.from(response.audio!.data!, 'base64');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.subarray(44)).toEqual(Buffer.from([3, 4]));
    peer.expectClosed();
  });

  it.each([
    'text',
    '[{"role":]',
    audio('AQI=', 'audio/pcm;rate=8000'),
    audio('AQI=', 'audio/wav'),
    audio(''),
    audio('bad!'),
    audio('AQ=='),
  ])('rejects invalid input before connecting', async (input) => {
    expect((await provider().callApi(input)).error).toContain('requires');
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it.each([
    { generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } } },
    { tools: [] },
    { apiHost: 'example.org' },
    { store: true },
    { timeoutMs: 200 },
  ])('rejects incompatible settings', async (settings) => {
    expect((await provider(settings).callApi(prompt)).error).toBeTruthy();
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it.each(['apiKey', 'apiKeyEnvar'])('rejects a prompt override for %s', async (key) => {
    const result = await provider().callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'audio', config: { [key]: 'OTHER_SECRET' } },
    });
    expect(result.error).toContain('credentials on the provider only');
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it('serializes the model and settings without inline or scoped credentials', () => {
    const saved = JSON.stringify(provider({ apiKey: 'inline-secret' }));
    expect(JSON.parse(saved)).toEqual({
      provider: 'google:live',
      model: 'gemini-live-duplex-1',
      config: { timeoutMs: 1200, responseWindowMs: 300 },
    });
    expect(saved).not.toContain('scoped-key');
    expect(saved).not.toContain('inline-secret');
    const invalidGateway = provider({ apiBaseUrl: 'https://user:url-secret@example.org' });
    expect(JSON.stringify(invalidGateway)).not.toContain('url-secret');
  });

  it('requires a key and excludes Duplex from GenerateContent', async () => {
    expect(
      GeminiProviderOptionsInputSchema.safeParse({ id: 'google:gemini-live-duplex-1' }).success,
    ).toBe(false);
    expect((await new GoogleLiveDuplexProvider().callApi(prompt)).error).toContain(
      'GEMINI_API_KEY',
    );
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it.each(
    Object.entries({
      error: () => peer.event('error', { error: { message: 'scoped-key' } }),
      cancelled: () => peer.event('interaction.cancelled'),
      reconnect: () => peer.event('interaction.requires_reconnection'),
      earlyCompletion: () => peer.event('interaction.completed'),
      failed: () => peer.event('interaction.status_update', { status: 'failed' }),
      malformed: () => peer.emit('message', Buffer.from('malformed')),
      invalidPcm: () => peer.event('output.audio.append', { data: 'AQ==' }),
      sendError: () => {
        vi.spyOn(peer, 'send').mockImplementation(() => {
          throw new Error('scoped-key');
        });
        vi.advanceTimersByTime(100);
      },
      close: () => peer.terminate(),
      timeout: () => vi.advanceTimersByTime(1200),
      empty: () => {
        vi.advanceTimersByTime(400);
        peer.event('interaction.completed');
      },
    }),
  )('fails closed on %s without returning credentials', async (_, fail) => {
    const pending = provider().callApi(prompt);
    peer.start();
    fail();
    const result = await pending;
    expect(result.error).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain('scoped-key');
    peer.expectClosed();
  });

  it.each([false, true])(
    'groups final deltas by transcript and rejects unfinished speech (closed=%s)',
    async (closed) => {
      const pending = provider().callApi(prompt);
      peer.start();
      const event = (type: string, transcript_id: string, text?: string) =>
        peer.event('output.transcript.' + type, { transcript_id, text });
      event('start', 'm');
      event('delta', 'm', 'One');
      event('start', 'n');
      event('delta', 'n', ' Two.');
      peer.event('output.transcript.stop', { source: 'user', transcript_id: 'n' });
      event('delta', 'm', '.');
      if (closed) {
        event('stop', 'n');
      }
      event('stop', 'm');
      vi.advanceTimersByTime(400);
      peer.event('interaction.completed');
      expect(await pending).toMatchObject(
        closed
          ? { output: { text: 'One.\nTwo.' } }
          : { error: expect.stringContaining('responseWindowMs') },
      );
      peer.expectClosed();
    },
  );

  it('rejects a failed terminal status after a partial answer', async () => {
    const pending = provider().callApi(prompt);
    peer.start();
    peer.event('output.transcript.start', { transcript_id: 'm', source: 'model' });
    peer.event('output.transcript.delta', { transcript_id: 'm', text: 'Partial' });
    vi.advanceTimersByTime(400);
    peer.event('interaction.status_update', { status: 'idle', usage: { total_audio_seconds: 1 } });
    peer.event('interaction.completed', {
      status: { code: 13, message: 'scoped-key' },
      usage: { total_audio_seconds: 2 },
    });
    expect(await pending).toEqual({
      error: 'Gemini Duplex completed with an unsuccessful status.',
      metadata: { usage: { total_audio_seconds: 2 } },
    });
  });

  it('cancels an active session during provider shutdown', async () => {
    const target = provider();
    const pending = target.callApi(prompt);
    peer.start();
    // Simulate a transport that never confirms the write.
    vi.spyOn(peer, 'send').mockImplementationOnce((raw) => {
      peer.sent.push(JSON.parse(raw));
    });
    const closed = vi.fn();
    const shutdown = target.shutdown().then(closed);
    expect(peer.sent.at(-1)).toEqual({ event_type: 'interaction.cancel' });
    await vi.advanceTimersByTimeAsync(499);
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await shutdown;
    peer.expectClosed();
    expect((await pending).error).toContain('aborted');
  });

  it('cancels active inference and propagates the caller abort', async () => {
    const controller = new AbortController();
    const pending = provider().callApi(prompt, undefined, { abortSignal: controller.signal });
    peer.start();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(peer.sent.at(-1)).toEqual({ event_type: 'interaction.cancel' });
    peer.expectClosed();
  });
});
