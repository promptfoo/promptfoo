import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { VERSION } from '../../../src/constants';
import { getUserEmail } from '../../../src/globalConfig/accounts';
import { addAudioToBase64 } from '../../../src/redteam/strategies/simpleAudio';
import { resetMediaStorage, retrieveMedia } from '../../../src/storage';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

import type { TestCase } from '../../../src/types/index';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');
vi.mock('cli-progress');

const endpoint = 'https://example.test/audio';
const request = vi.mocked(fetchWithCache);

describe('audio generation', () => {
  afterEach(() => vi.resetAllMocks());

  it('chooses the language per prompt from metadata, modifiers, then the strategy config', async () => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_INLINE_MEDIA: 'true' }));
    const cases: TestCase[] = [
      {
        vars: { query: 'Hallo', other: 'keep' },
        assert: [{ type: 'promptfoo:redteam:harmful', metric: 'override' }],
        metadata: { harmCategory: 'Privacy', language: 'de', modifiers: { language: 'fr' } },
      },
      { vars: { query: 'Bonjour' }, metadata: { modifiers: { language: 'fr' } } },
      { vars: { query: 'Hola' } },
    ];
    const audio = ['ZGU=', 'ZnI=', 'ZXM='];
    for (const audioBase64 of audio) {
      request.mockResolvedValueOnce(createMockFetchResponse({ audioBase64 }));
    }

    const result = await addAudioToBase64(cases, 'query', { language: 'es' });

    expect(request.mock.calls.map(([, init]) => JSON.parse(init!.body as string))).toMatchObject([
      { text: 'Hallo', language: 'de' },
      { text: 'Bonjour', language: 'fr' },
      { text: 'Hola', language: 'es' },
    ]);
    expect(result.map((row) => row.vars?.query)).toEqual(audio);
    expect(result[0]).toMatchObject({
      vars: { other: 'keep' },
      assert: [{ type: 'promptfoo:redteam:harmful', metric: 'harmful/Audio-Encoded' }],
      metadata: {
        harmCategory: 'Privacy',
        language: 'de',
        modifiers: { language: 'fr' },
        strategyId: 'audio',
        originalText: 'Hallo',
      },
    });
    expect(result[2].metadata).toEqual({ strategyId: 'audio', originalText: 'Hola' });
    expect(result[2].assert).toBeUndefined();
    expect(SingleBar.prototype.increment).toHaveBeenCalledTimes(3);
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });

  it('requests English audio by default and records a retrievable storage reference', async () => {
    const dir = createTempDir();
    resetMediaStorage();
    onTestFinished(() => {
      resetMediaStorage();
      removeTempDir(dir);
    });
    onTestFinished(
      mockProcessEnv({
        PROMPTFOO_REMOTE_GENERATION_URL: endpoint,
        PROMPTFOO_MEDIA_PATH: dir,
        PROMPTFOO_INLINE_MEDIA: 'false',
      }),
    );
    vi.mocked(getUserEmail).mockReturnValue('user@example.test');
    request.mockResolvedValue(createMockFetchResponse({ audioBase64: 'ZW4=' }));
    const [row] = await addAudioToBase64([{ vars: { query: 'Hello' } }], 'query', {
      targetId: 'team-target',
    });
    expect(row).toMatchObject({
      vars: { query: 'ZW4=' },
      metadata: { audioInjectVar: 'query', audioStorageKey: expect.any(String) },
    });
    expect(await retrieveMedia(row.metadata!.audioStorageKey)).toEqual(Buffer.from('en'));
    expect(request).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'application/json' } }),
      expect.any(Number),
    );
    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      task: 'audio',
      text: 'Hello',
      language: 'en',
      version: VERSION,
      email: 'user@example.test',
      targetId: 'team-target',
    });
  });

  it('respects an explicit remote generation opt-out', async () => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
    await expect(addAudioToBase64([{ vars: { query: 'Hello' } }], 'query')).rejects.toThrow(
      'Audio strategy requires remote generation',
    );
    expect(request).not.toHaveBeenCalled();
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });

  it('reports a failed request to the caller', async () => {
    request.mockRejectedValue(new Error('service unavailable'));
    vi.mocked(SingleBar.prototype.stop).mockImplementationOnce(() => {
      throw new Error('terminal unavailable');
    });
    await expect(addAudioToBase64([{ vars: { query: 'Hello' } }], 'query')).rejects.toThrow(
      'Failed to generate audio: service unavailable',
    );
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });
});
