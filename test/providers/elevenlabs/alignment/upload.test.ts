import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { ElevenLabsAlignmentProvider } from '../../../../src/providers/elevenlabs/alignment';
import * as fetchUtils from '../../../../src/util/fetch/index';

afterEach(() => vi.restoreAllMocks());

it('sends only the filename in the multipart file part for a native audio path', async () => {
  const audioFile = path.resolve('examples/provider-elevenlabs/stt/audio/sample1.mp3');
  const fetch = vi
    .spyOn(fetchUtils, 'fetchWithProxy')
    .mockResolvedValue(Response.json({ words: [] }));
  const provider = new ElevenLabsAlignmentProvider('alignment', { config: { apiKey: 'test-key' } });

  const result = await provider.callApi('hello', {
    vars: { audioFile },
    prompt: { raw: 'hello', label: 'hello' },
  });

  expect(result.metadata?.sourceFile).toBe(audioFile);
  const form = fetch.mock.calls[0][1]?.body as FormData;
  expect(form.get('file')).toMatchObject({ name: 'sample1.mp3' });
});
