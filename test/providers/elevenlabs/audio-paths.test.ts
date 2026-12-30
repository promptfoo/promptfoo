import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { ElevenLabsAlignmentProvider } from '../../../src/providers/elevenlabs/alignment';
import { ElevenLabsIsolationProvider } from '../../../src/providers/elevenlabs/isolation';
import { ElevenLabsSTTProvider } from '../../../src/providers/elevenlabs/stt';
import { mockHttp } from '../mockHttp';
import { audioFile, context } from './fixtures';

const send = mockHttp('ELEVENLABS_');

describe.each([
  ['STT', ElevenLabsSTTProvider],
  ['alignment', ElevenLabsAlignmentProvider],
  ['isolation', ElevenLabsIsolationProvider],
] as const)('%s audio paths', (_name, Provider) => {
  async function upload(directory: string | undefined, input: string) {
    const provider = new Provider('elevenlabs:test', {
      config: { apiKey: 'fixture-key', basePath: directory, cache: false },
    });
    send.mockImplementation(async (request) =>
      request.url.endsWith('/audio-isolation')
        ? new Response('isolated audio')
        : Response.json({ text: 'Hello', words: [{ text: 'Hello', start: 0, end: 1 }] }),
    );
    const response = await provider.callApi('Hello', context({ audioFile: input }));
    expect(response.error).toBeUndefined();
    const data = await send.mock.calls[0][0].formData();
    const part = data.get('file') ?? data.get('audio');
    expect(part).toMatchObject({ name: 'fixture.wav' });
    return part instanceof File && part.text();
  }

  it.each(['relative', 'absolute'] as const)(
    'uploads the correct recording for %s input',
    async (mode) => {
      const file = audioFile('fixture.wav');
      const input = mode === 'relative' ? path.basename(file) : file;
      expect(await upload(path.dirname(file), input)).toBe('speech');
    },
  );

  it('uses the working directory when no base path is supplied', async () => {
    const file = audioFile('fixture.wav');
    expect(await upload(undefined, path.relative(process.cwd(), file))).toBe('speech');
  });

  it('resolves a relative base path from the working directory', async () => {
    const directory = path.dirname(audioFile('fixture.wav'));
    const basePath = path.relative(process.cwd(), directory);
    expect(await upload(basePath, 'fixture.wav')).toBe('speech');
  });

  it.runIf(process.platform !== 'win32')(
    'follows a link before resolving its parent for the upload',
    async () => {
      const directory = path.dirname(audioFile('fixture.wav'));
      await mkdir(path.join(directory, 'album', 'part'), { recursive: true });
      await symlink('album/part', path.join(directory, 'latest'));
      await writeFile(path.join(directory, 'album', 'fixture.wav'), 'linked recording');
      for (const prefix of ['', `${directory}/`]) {
        send.mockClear();
        expect(await upload(directory, `${prefix}latest/../fixture.wav`)).toBe('linked recording');
      }
    },
  );

  it('reports missing audio without uploading', async () => {
    const provider = new Provider('elevenlabs:test', {
      config: { apiKey: 'fixture-key', basePath: path.dirname(audioFile()) },
    });
    const response = await provider.callApi('Hello', context({ audioFile: 'missing.wav' }));
    expect(response.error).toContain('ENOENT');
    if (process.platform !== 'win32') {
      for (const invalid of ['missing/../voice.mp3', 'voice.mp3/']) {
        const result = await provider.callApi('Hello', context({ audioFile: invalid }));
        expect(result.error).toBeDefined();
      }
    }
    expect(send).not.toHaveBeenCalled();
  });
});
