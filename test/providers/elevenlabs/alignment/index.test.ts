import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { ElevenLabsAlignmentProvider } from '../../../../src/providers/elevenlabs/alignment';
import { mockHttp } from '../../mockHttp';
import { audioFile, context } from '../fixtures';

const http = mockHttp('ELEVENLABS_');
const id = 'elevenlabs:alignment';
const provider = () =>
  new ElevenLabsAlignmentProvider(id, {
    config: { apiKeyEnvar: 'VOICE_KEY' },
    env: { VOICE_KEY: 'align' },
  });
const words = [
  { text: 'Hi', start: 0, end: 0.5 },
  { text: 'again', start: 1, end: 1.5 },
  { text: 'later', start: 3665.75, end: 3666.125 },
];
const alignment = {
  words,
  characters: [{ text: 'H', start: 0, end: 0.125 }],
  duration_seconds: 3666.125,
};

describe('forced alignment', () => {
  it('uploads the audio and requested transcript and exposes word and character alignments', async () => {
    http.mockResolvedValueOnce(Response.json(alignment));
    const file = audioFile().split(path.sep).join('/');
    const p = provider();
    expect(p.id()).toBe(id);
    const result = await p.callApi(
      'unused',
      context({ audioFile: file, transcript: 'Hi again later', includeCharacterAlignments: true }),
    );
    expect(JSON.parse(String(result.output))).toEqual(alignment);
    expect(result.metadata).toMatchObject({
      sourceFile: file,
      wordCount: 3,
      characterCount: 1,
      durationSeconds: 3666.125,
    });
    const [request] = http.mock.calls[0];
    expect(request.url).toBe('https://api.elevenlabs.io/v1/forced-alignment');
    expect(request.headers.get('xi-api-key')).toBe('align');
    const data = await request.formData();
    expect(data.get('text')).toBe('Hi again later');
    expect(data.get('include_character_alignments')).toBe('true');
    const upload = data.get('file') as File;
    expect(upload.name).toBe('voice.mp3');
    expect(await upload.text()).toBe('speech');
  });

  it('groups words into numbered SRT cues and uses the prompt as the default transcript', async () => {
    http.mockResolvedValueOnce(Response.json({ words }));
    const result = await provider().callApi(
      'Hi again later',
      context({ audioFile: audioFile(), format: 'srt' }),
    );
    const data = await http.mock.calls[0][0].formData();
    expect(data.get('text')).toBe('Hi again later');
    expect(data.get('include_character_alignments')).toBe('false');
    expect(result.output).toMatch(/^1\n00:00:00,000 --> /);
    expect(result.output).toContain('\nHi again\n\n2\n01:01:05,750 --> 01:01:06,125\nlater');
    expect(result.metadata?.characterCount).toBe(0);
  });

  it('keeps numeric WebVTT cues and escapes spoken text as plain text', async () => {
    const labels = [
      'Apollo',
      '11',
      '11',
      'landed',
      'a --> b, 123',
      '<b>AT&T</b> &amp; &#62; --!>',
      '2 < 3 > 1',
    ];
    const words = labels.map((text, i) => ({ text, start: i * 3, end: i * 3 + 0.5 }));
    http.mockResolvedValueOnce(Response.json({ words }));
    const result = await provider().callApi(
      labels.join(' '),
      context({ audioFile: audioFile(), format: 'vtt' }),
    );
    const cues = String(result.output).trim().split('\n\n').slice(1);
    expect(cues.map((cue) => cue.split('\n').slice(1))).toEqual([
      ['Apollo'],
      ['11'],
      ['11'],
      ['landed'],
      ['a --&gt; b, 123'],
      ['&lt;b&gt;AT&amp;T&lt;/b&gt; &amp;amp; &amp;#62; --!&gt;'],
      ['2 &lt; 3 &gt; 1'],
    ]);
  });

  it('emits a WebVTT header and decimal timestamps', async () => {
    http.mockResolvedValueOnce(Response.json({ words: [words[2]] }));
    const result = await provider().callApi(
      'later',
      context({ audioFile: audioFile(), format: 'vtt' }),
    );
    expect(String(result.output).trim()).toBe('WEBVTT\n\n01:01:05.750 --> 01:01:06.125\nlater');
  });

  it('requires audio and transcript before uploading', async () => {
    const p = provider();
    expect((await p.callApi('hi')).error).toContain('audioFile');
    expect((await p.callApi(' ', context({ audioFile: audioFile() }))).error).toContain(
      'Transcript',
    );
    expect(
      (await p.callApi('hi', context({ audioFile: audioFile() + '.missing' }))).error,
    ).toContain('ENOENT');
    expect(http).not.toHaveBeenCalled();
  });

  it('reports alignment diagnostics', async () => {
    http.mockResolvedValueOnce(Response.json({ message: 'unreadable audio' }, { status: 400 }));
    const result = await provider().callApi('hi', context({ audioFile: audioFile() }));
    expect(result.error).toMatch(/align audio.*unreadable audio/);
  });
});
