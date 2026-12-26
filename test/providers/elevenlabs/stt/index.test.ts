import { readFileSync } from 'node:fs';

import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { handleCost } from '../../../../src/assertions/cost';
import { disableCache, enableCache, isCacheEnabled } from '../../../../src/cache';
import { ElevenLabsSTTProvider } from '../../../../src/providers/elevenlabs/stt';
import { mockHttp } from '../../mockHttp';
import { audioFile, context } from '../fixtures';

import type { ElevenLabsSTTConfig } from '../../../../src/providers/elevenlabs/stt/types';
import type { AssertionParams } from '../../../../src/types';

const id = 'elevenlabs:stt';
const example = load(
  readFileSync('examples/provider-elevenlabs/stt/promptfooconfig.yaml', 'utf8'),
) as { providers: { id: string; config: Partial<ElevenLabsSTTConfig> }[] };
const apiKey = 'secret';

function costAssertion(cost: number | undefined) {
  return handleCost({
    assertion: { type: 'cost', threshold: 0 },
    cost,
    inverse: false,
  } as AssertionParams);
}

describe('ElevenLabs speech to text', () => {
  const send = mockHttp('ELEVENLABS_');

  it('does not cache a transcript if caching is disabled during upload', async ({
    onTestFinished,
  }) => {
    const wasEnabled = isCacheEnabled();
    onTestFinished(() => (wasEnabled ? enableCache() : disableCache()));
    enableCache();
    const file = audioFile();
    const provider = new ElevenLabsSTTProvider(id, { config: { apiKey } });
    send.mockImplementationOnce(async () => {
      disableCache();
      return Response.json({ text: 'original' });
    });
    expect(await provider.callApi(file)).toMatchObject({ output: 'original', cached: false });

    enableCache();
    send.mockResolvedValueOnce(Response.json({ text: 'fresh' }));
    expect(await provider.callApi(file)).toMatchObject({ output: 'fresh', cached: false });
    expect(await provider.callApi(file)).toMatchObject({ output: 'fresh', cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['mp3', 'audio/mpeg'],
    ['MP4', 'video/mp4'],
    ['MPEG', 'audio/mpeg'],
    ['mpga', 'audio/mpeg'],
    ['wav', 'audio/wav'],
    ['flac', 'audio/flac'],
    ['m4a', 'audio/mp4'],
    ['ogg', 'audio/ogg'],
    ['opus', 'audio/opus'],
    ['webm', 'audio/webm'],
  ])('transcribes a prompt file ending in %s with MIME %s', async (extension, mime) => {
    const name = 'sample.' + extension;
    const provider = new ElevenLabsSTTProvider(id, { config: { apiKey } });
    send.mockResolvedValueOnce(Response.json({ text: 'ok' }));
    expect(await provider.callApi(audioFile(name))).toMatchObject({ output: 'ok' });
    const form = await send.mock.calls[0][0].formData();
    const file = form.get('file') as File;
    expect(file.name).toBe(name);
    expect(file.type).toBe(mime);
    expect(await file.text()).toBe('speech');
  });

  it('preserves Scribe words, speaker IDs and audio events without inferring a cost from word timings', async () => {
    const transcription = {
      text: 'Hello (laughter)',
      language_code: 'eng',
      language_probability: 0.98,
      words: [
        { text: 'Hello', type: 'word', start: 0, end: 0.5, speaker_id: 'speaker_0', logprob: -0.1 },
        { text: ' ', type: 'spacing' },
        { text: '(laughter)', type: 'audio_event', start: null, end: null, speaker_id: null },
      ],
    };
    send.mockResolvedValueOnce(Response.json(transcription));
    const provider = new ElevenLabsSTTProvider(id, {
      config: { apiKeyEnvar: 'SCRIBE_KEY', diarization: true },
      env: { SCRIBE_KEY: apiKey },
    });
    expect(provider.id()).toBe('elevenlabs:stt:scribe_v2');
    const result = await provider.callApi('', context({ audioFile: audioFile() }));
    expect(result.output).toBe(transcription.text);
    expect(result.metadata?.transcription).toEqual(transcription);
    expect(result).not.toHaveProperty('cost');
    expect(() => costAssertion(result.cost)).toThrow(
      'Cost assertion does not support providers that do not return cost',
    );
    const request = send.mock.calls[0][0];
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(request.headers.get('xi-api-key')).toBe(apiKey);
    const form = await request.formData();
    expect(Object.fromEntries(form)).toEqual({
      file: expect.any(File),
      model_id: 'scribe_v2',
      diarize: 'true',
    });
  });

  it('estimates cost for compatible endpoints that supply a duration', async () => {
    const transcription = {
      text: 'Hello',
      duration_ms: 60000,
      language: 'en',
      confidence: 0.95,
      diarization: [{ speaker_id: 'speaker_0', text: 'Hello', start_time_ms: 0, end_time_ms: 500 }],
    };
    send.mockResolvedValueOnce(Response.json(transcription));
    const provider = new ElevenLabsSTTProvider(id, {
      label: 'compatible',
      config: {
        apiKey,
        retries: 0,
        baseUrl: 'https://example.org',
        audioFile: audioFile(),
        modelId: 'scribe_v1',
      },
    });
    expect(provider.id()).toBe('compatible');
    expect(provider.config.retries).toBe(0);
    const result = await provider.callApi('transcribe');
    expect(result.output).toBe('Hello');
    expect(result.metadata?.transcription).toEqual(transcription);
    expect(result.cost).toBeCloseTo(0.1);
    expect(costAssertion(result.cost)).toMatchObject({ pass: false, score: 0 });
    const request = send.mock.calls[0][0];
    expect(request.url).toBe('https://example.org/speech-to-text');
    expect((await request.formData()).get('model_id')).toBe('scribe_v1');
  });

  it.each(example.providers)(
    'transcribes the $id example with its Scribe settings',
    async ({ id, config }) => {
      const text = 'The quick brown fox jumps over the lazy dog';
      send.mockResolvedValueOnce(Response.json({ text }));
      const provider = new ElevenLabsSTTProvider(id, { config: { ...config, apiKey } });
      const result = await provider.callApi(audioFile('example.wav'));
      expect(result.output).toBe(text);
      const form = await send.mock.calls[0][0].formData();
      expect(form.get('model_id')).toBe('scribe_v2');
      expect(form.get('language_code')).toBe('en');
      if (config.diarization) {
        expect(form.get('diarize')).toBe('true');
        expect(form.get('num_speakers')).toBe('3');
      }
      if (config.calculateWER) {
        expect(result.metadata?.wer).toMatchObject({ wer: 0 });
      }
    },
  );

  it('rejects unsupported prompt files and unreadable audio before dispatch', async () => {
    const provider = new ElevenLabsSTTProvider(id, { config: { apiKey } });
    const txt = audioFile('sample.txt');
    expect((await provider.callApi(txt)).error).toContain('No audio file specified');
    expect((await provider.callApi(txt + '.wav')).error).toContain('Failed to read audio file');
    expect(send).not.toHaveBeenCalled();
  });
});
