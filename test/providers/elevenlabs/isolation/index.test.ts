import { describe, expect, it } from 'vitest';
import { ElevenLabsIsolationProvider } from '../../../../src/providers/elevenlabs/isolation';
import { mockHttp } from '../../mockHttp';
import { audioFile, context } from '../fixtures';

const http = mockHttp('ELEVENLABS_');
const id = 'elevenlabs:isolation';
const provider = () =>
  new ElevenLabsIsolationProvider(id, {
    config: { apiKeyEnvar: 'VOICE_KEY' },
    env: { VOICE_KEY: 'isolate' },
  });

describe('audio isolation', () => {
  it('uploads the prompt file as audio and returns the isolated bytes', async () => {
    http.mockResolvedValueOnce(new Response(new Uint8Array([0, 255, 127])));
    const file = audioFile('noisy.wav');
    const p = provider();
    expect(p.id()).toBe(id);
    const result = await p.callApi(file);
    expect(result).toMatchObject({
      output: expect.stringContaining('noisy.wav'),
      audio: { data: 'AP9/', sizeBytes: 3, format: 'mp3' },
      metadata: { sourceFile: file, originalSizeBytes: 6, isolatedSizeBytes: 3, format: 'mp3' },
    });
    const [request] = http.mock.calls[0];
    expect(request.url).toBe('https://api.elevenlabs.io/v1/audio-isolation');
    expect(request.headers.get('xi-api-key')).toBe('isolate');
    const data = await request.formData();
    const upload = data.get('audio') as File;
    expect(upload.name).toBe('noisy.wav');
    expect(upload.type).toBe('audio/wav');
    expect(await upload.text()).toBe('speech');
  });

  it('prefers the audio variable and reports the configured output format', async () => {
    http.mockResolvedValueOnce(new Response(new Uint8Array(32000)));
    const p = new ElevenLabsIsolationProvider(id, {
      label: 'clean',
      config: { apiKey: 'key', outputFormat: 'pcm_16000' },
    });
    expect(p.id()).toBe('clean');
    const file = audioFile('field.wav');
    const result = await p.callApi('unused', context({ audioFile: file }));
    expect(result).toMatchObject({
      audio: { format: 'pcm', durationMs: 1000 },
      metadata: { sourceFile: file },
    });
  });

  it('requires a readable file before uploading', async () => {
    const p = provider();
    expect((await p.callApi('')).error).toContain('Audio file path');
    expect((await p.callApi(audioFile() + '.missing')).error).toContain('ENOENT');
    expect(http).not.toHaveBeenCalled();
  });

  it('reports an isolation diagnostic', async () => {
    http.mockResolvedValueOnce(Response.json({ message: 'bad audio' }, { status: 400 }));
    expect((await provider().callApi(audioFile())).error).toMatch(/isolate audio.*bad audio/);
  });

  it('requires credentials', () => {
    expect(() => new ElevenLabsIsolationProvider(id)).toThrow('ELEVENLABS_API_KEY');
  });
});
