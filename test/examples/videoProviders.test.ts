import { readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { tsImport } from 'tsx/esm/api';
import { afterEach, describe, expect, it, vi } from 'vitest';

function load(file: string) {
  return tsImport(
    pathToFileURL(resolve('examples/video-custom-providers', file)).href,
    import.meta.url,
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('custom video examples', () => {
  it.each(['muse-video.mjs', 'genie.mjs'])(
    'requires opt-in before submitting via %s',
    async (file) => {
      vi.stubEnv('ALLOW_VIDEO_CHARGES', '');
      vi.stubEnv('GEMINI_API_KEY', 'test');
      vi.stubEnv('OPENROUTER_API_KEY', 'test');
      const { default: Provider } = await load(file);
      expect((await new Provider().callApi('pond')).error).toContain('ALLOW_VIDEO_CHARGES');
    },
  );

  it.each([
    { polling_url: 'https://other.example/api/v1/videos/job' },
    { unsigned_urls: ['https://other.example/movie'] },
    { status: 'expired' },
    { status: 'failed' },
    { status: 'cancelled' },
  ])('never follows untrusted links or retries terminal jobs', async (override) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test');
    vi.stubEnv('ALLOW_VIDEO_CHARGES', 'yes');
    const url = 'https://openrouter.ai/api/v1/videos';
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ id: 'job', polling_url: url + '/job', status: 'completed', ...override }),
      );
    vi.stubGlobal('fetch', fetch);
    const { default: Muse } = await load('muse-video.mjs');
    expect((await new Muse().callApi('pond')).error).toContain('Check OpenRouter job job');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
  });

  it('saves the first Muse clip and reports the billed amount', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test');
    vi.stubEnv('ALLOW_VIDEO_CHARGES', 'yes');
    const url = 'https://openrouter.ai/api/v1/videos/job';
    const content = url + '/content?index=0';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          id: 'job',
          status: 'completed',
          polling_url: url,
          unsigned_urls: [content],
          usage: { cost: 0.32 },
        }),
      )
      .mockResolvedValueOnce(new Response('0000ftyp'));
    vi.stubGlobal('fetch', fetch);
    const { default: Muse } = await load('muse-video.mjs');
    const result = await new Muse().callApi('pond');
    expect(result.output).toMatch(/[.]mp4$/);
    try {
      expect(await readFile(result.output, 'utf8')).toBe('0000ftyp');
      expect(result.cost).toBe(0.32);
      expect(fetch).toHaveBeenLastCalledWith(
        content,
        expect.objectContaining({ redirect: 'error' }),
      );
    } finally {
      await unlink(result.output);
    }
  });
  it.each([true, false])('stops Genie when completion is acknowledged: %s', async (acknowledge) => {
    const session = {
      send: vi.fn(),
      complete: vi.fn(),
      cancel: vi.fn(),
      async *receive() {
        for (let i = 0; i < 72; i++) {
          yield { event_type: 'step.delta', delta: { type: 'video', data: '/9j/2Q==' } };
        }
        if (acknowledge) {
          yield { event_type: 'interaction.completed' };
        }
      },
    };
    const interactions = {
      create: async () => ({ id: 'demo' }),
      connect: async () => session,
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    const { capture } = await load('genie.mjs');
    const result = capture(interactions, 'pond');
    if (acknowledge) {
      expect((await result).samples).toHaveLength(2);
      expect(interactions.cancel).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toThrow('Incomplete');
      expect(interactions.cancel).toHaveBeenCalledWith('demo', {}, expect.any(Object));
    }
    expect(session.send).toHaveBeenCalledWith({
      event_type: 'user_action',
      action: 'key_down',
      input: 'key_w',
    });
    expect(session.complete).toHaveBeenCalledOnce();
  });
});
