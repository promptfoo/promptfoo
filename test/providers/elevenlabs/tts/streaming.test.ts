import fs from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsClient } from '../../../../src/providers/elevenlabs/client';
import { ElevenLabsTTSProvider } from '../../../../src/providers/elevenlabs/tts';
import {
  createStreamingConnection,
  handleStreamingTTS,
} from '../../../../src/providers/elevenlabs/tts/streaming';
import { connect, sockets } from '../../openai/realtimeSocket';
import { audioFile } from '../fixtures';

import type { ElevenLabsTTSConfig } from '../../../../src/providers/elevenlabs/tts/types';
import type { StreamingMessage } from '../../../../src/providers/elevenlabs/websocket-client';

vi.mock('ws', async () => ({ default: (await import('../../openai/realtimeSocket')).Socket }));

const apiKey = 'secret';
const modelId = 'eleven_multilingual_v2';
const text = ' \tHello.\n Goodbye  ';
function stream(config: Partial<ElevenLabsTTSConfig> = {}) {
  return new ElevenLabsTTSProvider('elevenlabs:tts:voice', {
    config: { apiKey, streaming: true, ...config },
  }).callApi(text);
}

describe('ElevenLabs streaming speech', () => {
  beforeEach(() => {
    sockets.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [42, 'pcm_16000', 'pcm'],
    [0, 'ulaw_8000', 'basic'],
    [undefined, 'mp3_44100_128', 'mp3'],
  ] as const)(
    'negotiates seed %s and %s and joins %s chunks in arrival order',
    async (seed, outputFormat, format) => {
      const voiceSettings = { stability: 0.4, similarity_boost: 0.7 };
      const pending = stream({
        seed,
        outputFormat,
        voiceSettings,
        pronunciationDictionaryId: 'terms',
      });
      const socket = await connect();
      const url = new URL(socket.url);
      expect(url.origin + url.pathname).toBe(
        'wss://api.elevenlabs.io/v1/text-to-speech/voice/stream-input',
      );
      expect(url.searchParams.get('seed')).toBe(seed === undefined ? null : String(seed));
      expect(url.searchParams.get('output_format')).toBe(outputFormat);
      expect(url.searchParams.get('model_id')).toBe(modelId);
      expect(socket.headers.get('xi-api-key')).toBe(apiKey);
      expect(socket.sent).toEqual([
        {
          text: ' ',
          xi_api_key: apiKey,
          voice_settings: voiceSettings,
          generation_config: { chunk_length_schedule: [120, 160, 250, 290] },
          pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: 'terms' }],
        },
        { text, try_trigger_generation: true, flush: false },
        { text: '', flush: true },
      ]);
      await vi.advanceTimersByTimeAsync(100);
      socket.receive('', { audio: 'YQ==' });
      await vi.advanceTimersByTimeAsync(1999);
      socket.receive('', { audio: 'Yg==' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await pending).toMatchObject({
        audio: { format, data: 'YWI=' },
        metadata: { streaming: true, totalChunks: 2, firstChunkLatency: 100, totalLatency: 2099 },
      });
      expect(socket.readyState).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['explicit', 'generated'])(
    'sends the %s dictionary version to the socket',
    async (source) => {
      const upload = vi
        .spyOn(ElevenLabsClient.prototype, 'post')
        .mockResolvedValue({ id: 'terms', version_id: 'v2', name: 'terms' });
      const pending = stream(
        source === 'explicit'
          ? { pronunciationDictionaryId: 'terms', pronunciationDictionaryVersionId: 'v1' }
          : { pronunciationRules: [{ word: 'API', pronunciation: 'ay pee eye' }] },
      );
      const socket = await connect();
      expect(upload).toHaveBeenCalledTimes(source === 'explicit' ? 0 : 1);
      expect(socket.sent[0]).toMatchObject({
        pronunciation_dictionary_locators: [
          { pronunciation_dictionary_id: 'terms', version_id: source === 'explicit' ? 'v1' : 'v2' },
        ],
      });
      socket.receive('', { audio: 'YQ==' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await pending).toMatchObject({ audio: { data: 'YQ==' } });
    },
  );

  it('reads the current provider key when opening the stream', async () => {
    const env = { ELEVENLABS_API_KEY: 'original' };
    const provider = new ElevenLabsTTSProvider('elevenlabs:tts:voice', {
      config: { streaming: true },
      env,
    });
    env.ELEVENLABS_API_KEY = 'rotated';
    const pending = provider.callApi(text);
    const socket = await connect();
    expect(socket.headers.get('xi-api-key')).toBe('rotated');
    socket.receive('', { audio: 'YQ==' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toMatchObject({ audio: { data: 'YQ==' } });
  });

  it('closes the socket when the handshake fails', async () => {
    const pending = createStreamingConnection(apiKey, 'voice', { modelId });
    const socket = sockets[0];
    expect(new URL(socket.url).searchParams.has('output_format')).toBe(false);
    socket.emit('error', new Error('handshake failed'));
    await expect(pending).rejects.toThrow('handshake failed');
    expect(socket.readyState).toBe(2);
  });

  it('reports a server error, closes the stream and releases timers', async () => {
    const pending = stream();
    const socket = await connect();
    socket.receive('', { error: { message: 'bad input' } });
    expect((await pending).error).toContain('bad input');
    expect(socket.readyState).toBe(2);
    expect(socket.listenerCount('message')).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes the stream before saving even when the output directory is unavailable', async () => {
    const pending = stream({ saveAudio: true, audioOutputPath: audioFile() });
    const socket = await connect();
    const close = vi.spyOn(socket, 'close');
    const mkdir = vi.spyOn(fs, 'mkdir');
    socket.receive('', { audio: 'YQ==' });
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).error).toContain('EEXIST');
    expect(close).toHaveBeenCalledBefore(mkdir);
  });

  it('closes a silent stream at the five-second initial deadline', async () => {
    const pending = stream();
    const socket = await connect();
    await vi.advanceTimersByTimeAsync(4999);
    expect(socket.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.readyState).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toMatchObject({ audio: { data: '' }, metadata: { totalChunks: 0 } });
  });

  it('replaces the initial timeout when sending synchronously produces audio', async () => {
    const connection = createStreamingConnection(apiKey, 'voice', { modelId });
    const socket = await connect();
    const client = await connection;
    vi.spyOn(socket, 'send').mockImplementationOnce(() => socket.receive('', { audio: 'YQ==' }));
    const pending = handleStreamingTTS(client, text);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).chunks).toMatchObject([{ audio: 'YQ==', chunkIndex: 0 }]);
    client.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['flush', 'error'] as const)(
    'ignores late messages after a synchronous %s',
    async (type) => {
      const connection = createStreamingConnection(apiKey, 'voice', { modelId });
      const socket = await connect();
      const client = await connection;
      let receive: (message: StreamingMessage) => void;
      vi.spyOn(client, 'onMessage').mockImplementation((handler) => {
        receive = handler;
      });
      vi.spyOn(socket, 'send').mockImplementationOnce(() => {
        receive({ type, data: { message: 'failed' } });
        receive({ type: 'audio', data: 'YQ==' });
      });
      const onChunk = vi.fn();
      const pending = handleStreamingTTS(client, text, onChunk);
      if (type === 'flush') {
        expect((await pending).chunks).toEqual([]);
      } else {
        await expect(pending).rejects.toThrow('failed');
      }
      expect(onChunk).not.toHaveBeenCalled();
      client.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('releases the initial timeout when sending fails on a disconnected socket', async () => {
    const connection = createStreamingConnection(apiKey, 'voice', { modelId });
    const socket = await connect();
    const client = await connection;
    socket.disconnect(1006, 'offline');
    await expect(handleStreamingTTS(client, text)).rejects.toThrow('WebSocket not connected');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('finishes as soon as the server closes the socket normally', async () => {
    const pending = stream();
    const socket = await connect();
    socket.receive('', { audio: 'YQ==' });
    socket.disconnect(1000, '');
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toMatchObject({ audio: { data: 'YQ==' } });
  });

  it('closes the stream when the caller cancels mid-synthesis', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const pending = new ElevenLabsTTSProvider('elevenlabs:tts:voice', {
      config: { apiKey, streaming: true },
    }).callApi(text, undefined, { abortSignal: controller.signal });
    const outcome = pending.then(
      () => 'resolved',
      (error: Error) => error,
    );
    const socket = await connect();
    socket.receive('', { audio: 'YQ==' });
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([outcome, Promise.resolve('still pending')])).toBe(reason);
    expect(socket.readyState).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, null, 0, ''])('rejects a stream aborted with reason %j', async (reason) => {
    const controller = new AbortController();
    const connection = createStreamingConnection(apiKey, 'voice', { modelId });
    const socket = await connect();
    const client = await connection;
    try {
      const pending = handleStreamingTTS(client, text, undefined, undefined, controller.signal);
      socket.receive('', { audio: 'YQ==' });
      controller.abort(reason);
      socket.disconnect(1000, '');
      await expect(pending).rejects.toBe(reason);
    } finally {
      client.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a call cancelled during the final audio write', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled during save');
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async () => {
      controller.abort(reason);
    });
    const pending = new ElevenLabsTTSProvider('elevenlabs:tts:voice', {
      config: { apiKey, streaming: true, saveAudio: true, audioOutputPath: '.' },
    }).callApi(text, undefined, { abortSignal: controller.signal });
    const socket = await connect();
    socket.receive('', { audio: 'YQ==' });
    socket.disconnect(1000, '');
    await expect(pending).rejects.toBe(reason);
    expect(socket.readyState).not.toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a pending handshake when the caller cancels', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const pending = new ElevenLabsTTSProvider('elevenlabs:tts:voice', {
      config: { apiKey, streaming: true },
    }).callApi(text, undefined, { abortSignal: controller.signal });
    const outcome = pending.then(
      () => 'resolved',
      (error: Error) => error,
    );
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0];
    expect(socket.readyState).toBe(0);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([outcome, Promise.resolve('still pending')])).toBe(reason);
    expect(socket.readyState).toBe(2);
    expect(socket.sent).toEqual([]);
  });

  it('reports an abnormal server close rather than returning partial audio', async () => {
    const pending = stream();
    const socket = await connect();
    socket.receive('', { audio: 'YQ==' });
    socket.disconnect(1008, 'quota_exceeded');
    expect(vi.getTimerCount()).toBe(0);
    expect((await pending).error).toContain('WebSocket closed with code 1008: quota_exceeded');
  });
});
