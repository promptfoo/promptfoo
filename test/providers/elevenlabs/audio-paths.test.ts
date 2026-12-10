import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsAlignmentProvider } from '../../../src/providers/elevenlabs/alignment';
import { ElevenLabsClient } from '../../../src/providers/elevenlabs/client';
import { ElevenLabsIsolationProvider } from '../../../src/providers/elevenlabs/isolation';
import { ElevenLabsSTTProvider } from '../../../src/providers/elevenlabs/stt';

vi.mock('../../../src/providers/elevenlabs/client');
vi.mock('../../../src/cache', () => ({ isCacheEnabled: () => false }));

let directory: string;
beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(path.join(os.tmpdir(), 'elevenlabs-paths-'));
  await writeFile(path.join(directory, 'fixture.wav'), Buffer.from('audio fixture'));
  vi.mocked(ElevenLabsClient.prototype.upload).mockImplementation(async (endpoint) =>
    endpoint === '/audio-isolation'
      ? Buffer.from('isolated audio')
      : {
          text: 'Hello',
          words: [{ text: 'Hello', start: 0, end: 1 }],
        },
  );
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe.each([
  ['STT', ElevenLabsSTTProvider],
  ['alignment', ElevenLabsAlignmentProvider],
  ['isolation', ElevenLabsIsolationProvider],
] as const)('%s audio paths', (_name, Provider) => {
  it.each(['relative', 'absolute'] as const)(
    'loads %s audio from the config directory',
    async (mode) => {
      const provider = new Provider('elevenlabs:test', {
        config: { apiKey: 'fixture-key', basePath: directory },
      });
      const audioFile = mode === 'relative' ? 'fixture.wav' : path.join(directory, 'fixture.wav');
      const response = await provider.callApi('Hello', {
        prompt: { raw: 'Hello', label: 'Hello' },
        vars: { audioFile },
      });
      expect(response.error).toBeUndefined();
      expect(vi.mocked(ElevenLabsClient.prototype.upload).mock.calls[0].slice(1, 3)).toEqual([
        Buffer.from('audio fixture'),
        'fixture.wav',
      ]);
    },
  );

  it('reports missing audio without uploading', async () => {
    const provider = new Provider('elevenlabs:test', {
      config: { apiKey: 'fixture-key', basePath: directory },
    });
    const response = await provider.callApi('Hello', {
      prompt: { raw: 'Hello', label: 'Hello' },
      vars: { audioFile: 'missing.wav' },
    });
    expect(response.error).toContain('ENOENT');
    expect(ElevenLabsClient.prototype.upload).not.toHaveBeenCalled();
  });
});
