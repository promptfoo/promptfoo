import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { OpenAiTranscriptionProvider } from '../../../src/providers/openai/transcription';
import { createMockFetchResponse } from '../mockProviderResponses';

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cache')>()),
  fetchWithCache: vi.fn(),
}));
let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'transcription-paths-'));
  fs.writeFileSync(path.join(directory, 'sample.wav'), 'fixture audio');
  vi.mocked(fetchWithCache).mockResolvedValue(
    createMockFetchResponse({ text: 'transcribed fixture' }),
  );
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  vi.resetAllMocks();
});

it.each(['relative', 'absolute'])(
  'uploads the %s audio path from the config directory',
  async (kind) => {
    const provider = new OpenAiTranscriptionProvider('whisper-1', {
      config: { apiKey: 'fixture', basePath: directory },
    });
    const result = await provider.callApi(
      kind === 'relative' ? 'sample.wav' : path.join(directory, 'sample.wav'),
    );
    expect(result.output).toBe('transcribed fixture');
    const form = vi.mocked(fetchWithCache).mock.calls[0][1]?.body as FormData;
    const file = form.get('file') as File;
    expect(file.name).toBe('sample.wav');
    expect(await file.text()).toBe('fixture audio');
  },
);

it('reports a missing relative file without making a request', async () => {
  const provider = new OpenAiTranscriptionProvider('whisper-1', {
    config: { apiKey: 'fixture', basePath: directory },
  });
  expect((await provider.callApi('missing.wav')).error).toContain('Audio file not found');
  expect(fetchWithCache).not.toHaveBeenCalled();
});
