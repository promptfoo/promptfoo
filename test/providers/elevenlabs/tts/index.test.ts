import { describe, expect, it } from 'vitest';
import { ElevenLabsTTSProvider } from '../../../../src/providers/elevenlabs/tts';
import { mockHttp } from '../../mockHttp';

const id = 'elevenlabs:tts';
const modelId = 'eleven_multilingual_v2';
const voiceId = '21m00Tcm4TlvDq8ikWAM';
const config = { apiKey: 'secret', cache: false };

describe('ElevenLabs text to speech', () => {
  const send = mockHttp('ELEVENLABS_');

  it('synthesizes MP3 speech with the default voice and accounts for the prompt characters', async () => {
    send.mockResolvedValueOnce(new Response('audio'));
    const provider = new ElevenLabsTTSProvider(id, { config });
    expect(provider.id()).toBe(id + ':' + modelId);
    const result = await provider.callApi('Hello!');
    expect(result).toMatchObject({
      output: 'Generated 6 characters of speech',
      audio: { data: 'YXVkaW8=', format: 'mp3' },
      tokenUsage: { prompt: 6, total: 6, completion: 0, numRequests: 1 },
      metadata: { voiceId, modelId, outputFormat: 'mp3_44100_128', audioSize: 5 },
    });
    const request = send.mock.calls[0][0];
    const url = new URL(request.url);
    expect(request.method).toBe('POST');
    expect(request.headers.get('xi-api-key')).toBe(config.apiKey);
    expect(url.origin + url.pathname).toBe(
      'https://api.elevenlabs.io/v1/text-to-speech/' + voiceId,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      output_format: 'mp3_44100_128',
      optimize_streaming_latency: '0',
    });
    expect(await request.json()).toEqual({
      text: 'Hello!',
      model_id: modelId,
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0,
        use_speaker_boost: true,
        speed: 1,
      },
    });
  });

  it.each([42, 0])('uses custom synthesis settings and seed %s', async (seed) => {
    send.mockResolvedValueOnce(new Response('wave'));
    const voiceSettings = { stability: 0.2, similarity_boost: 0.8 };
    const provider = new ElevenLabsTTSProvider(id + ':team:voice', {
      label: 'reader',
      config: {
        ...config,
        retries: 0,
        seed,
        modelId: 'eleven_turbo_v2',
        outputFormat: 'pcm_16000',
        optimizeStreamingLatency: 3,
        voiceSettings,
      },
    });
    expect(provider.id()).toBe('reader');
    expect(provider.config.retries).toBe(0);
    const result = await provider.callApi('Hello');
    expect(result.audio).toMatchObject({ data: 'd2F2ZQ==', format: 'pcm' });
    expect(result.metadata).toMatchObject({
      voiceId: 'team:voice',
      modelId: 'eleven_turbo_v2',
      outputFormat: 'pcm_16000',
    });
    const request = send.mock.calls[0][0];
    const url = new URL(request.url);
    expect(url.pathname).toBe('/v1/text-to-speech/team:voice');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      output_format: 'pcm_16000',
      optimize_streaming_latency: '3',
    });
    expect(await request.json()).toEqual({
      text: 'Hello',
      model_id: 'eleven_turbo_v2',
      seed,
      voice_settings: voiceSettings,
    });
  });

  it('reports synthesis failures', async () => {
    send.mockResolvedValueOnce(new Response('unknown voice', { status: 404 }));
    const provider = new ElevenLabsTTSProvider(id, { config });
    expect((await provider.callApi('Hello')).error).toContain('unknown voice');
  });

  it('requires credentials', () => {
    expect(() => new ElevenLabsTTSProvider(id)).toThrow('ELEVENLABS_API_KEY');
  });
});
