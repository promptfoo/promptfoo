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
    expect(result.output).toBe(JSON.stringify(alignment, null, 2));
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

  it('emits a WebVTT header and decimal timestamps', async () => {
    http.mockResolvedValueOnce(Response.json({ words: [words[2]] }));
    const result = await provider().callApi(
      'later',
      context({ audioFile: audioFile(), format: 'vtt' }),
    );
    expect(String(result.output).trim()).toBe('WEBVTT\n\n01:01:05.750 --> 01:01:06.125\nlater');
  });

  describe.each(['srt', 'vtt'])('%s cue boundaries', (format) => {
    const word = (text: string, start: number, end: number) => ({ text, start, end });
    const elevenWords = Array.from({ length: 11 }, (_, i) =>
      word(`word${i + 1}`, i / 8, (i + 1) / 8),
    );
    const firstTen = [
      '00:00:00,000 --> 00:00:01,250',
      'word1 word2 word3 word4 word5 word6 word7 word8 word9 word10',
    ];

    it.each([
      {
        name: 'one word',
        words: [word('Hello', 0.5, 1.5)],
        cues: [['00:00:00,500 --> 00:00:01,500', 'Hello']],
      },
      {
        name: 'four words in one cue',
        words: [
          word('This', 0, 0.25),
          word('is', 0.25, 0.5),
          word('a', 0.5, 0.75),
          word('test', 0.75, 1),
        ],
        cues: [['00:00:00,000 --> 00:00:01,000', 'This is a test']],
      },
      { name: 'ten words', words: elevenWords.slice(0, 10), cues: [firstTen] },
      {
        name: 'eleven words',
        words: elevenWords,
        cues: [firstTen, ['00:00:01,250 --> 00:00:01,375', 'word11']],
      },
      {
        name: 'multiple cues at the two-second boundary',
        words: [
          word('First', 0, 0.5),
          word('cue', 1.5, 1.75),
          word('Second', 2, 2.5),
          word('cue', 3.5, 3.75),
          word('Third', 4, 4.5),
        ],
        cues: [
          ['00:00:00,000 --> 00:00:01,750', 'First cue'],
          ['00:00:02,000 --> 00:00:03,750', 'Second cue'],
          ['00:00:04,000 --> 00:00:04,500', 'Third'],
        ],
      },
      {
        name: 'gaps within and between grouped cues',
        words: [
          word('First', 0.5, 0.75),
          word('cue', 1, 1.5),
          word('Second', 4, 4.5),
          word('cue', 4.75, 5),
        ],
        cues: [
          ['00:00:00,500 --> 00:00:01,500', 'First cue'],
          ['00:00:04,000 --> 00:00:05,000', 'Second cue'],
        ],
      },
      {
        name: 'a gap between single-word cues',
        words: [word('Hello', 0, 0.5), word('again', 3, 3.5)],
        cues: [
          ['00:00:00,000 --> 00:00:00,500', 'Hello'],
          ['00:00:03,000 --> 00:00:03,500', 'again'],
        ],
      },
      { name: 'no aligned words', words: [], cues: [] },
    ])('uses each grouped last word end for $name', async ({ words, cues }) => {
      const payload = { words: structuredClone(words) };
      const reply = Response.json(payload);
      // Keep a reference to the parsed response to catch mutations during formatting.
      reply.json = async () => payload;
      http.mockResolvedValueOnce(reply);
      const transcript = words.map((word) => word.text).join(' ') || 'transcript';
      const response = await provider().callApi(
        transcript,
        context({ audioFile: audioFile(), format }),
      );

      const expectedCues = cues
        .map(([timestamps, text], index) =>
          format === 'srt'
            ? `${index + 1}\n${timestamps}\n${text}\n`
            : `${timestamps.replaceAll(',', '.')}\n${text}\n`,
        )
        .join('\n');
      const expectedOutput =
        format === 'srt' ? expectedCues : `WEBVTT\n${cues.length > 0 ? '\n' : ''}${expectedCues}`;

      expect(response.error).toBeUndefined();
      expect(http).toHaveBeenCalledOnce();
      const data = await http.mock.calls[0][0].formData();
      expect(data.get('text')).toBe(transcript);
      expect(data.get('include_character_alignments')).toBe('false');
      expect(payload).toEqual({ words });
      expect(response.output).toBe(expectedOutput);
    });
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
