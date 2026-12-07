import fs from 'node:fs/promises';
import path from 'node:path';

import { expect, it, vi } from 'vitest';
import { OpenAiTranscriptionProvider } from '../../../src/providers/openai/transcription';

it('refuses a local audio path supplied by a remote row before reading or uploading it', async ({
  onTestFinished,
}) => {
  const provider = new OpenAiTranscriptionProvider('gpt-4o-transcribe', {
    config: { apiKey: 'test-key' },
  });
  const read = vi.spyOn(fs, 'readFile').mockResolvedValue(Buffer.from('private recording'));
  const upload = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ text: 'audio' }));
  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const audio = path.resolve('private.wav');
  const result = await provider.callApi(audio, {
    prompt: { raw: '{{ audio }}', label: 'audio' },
    vars: { audio },
    test: { metadata: { __promptfoo: { remote: true } } },
  });

  expect(read).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(result.error).toContain('cannot read audio paths from remote test data');
});
