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
      const target = new Provider();
      expect(target.handlesOwnRetries).toBe(true);
      expect((await target.callApi('pond')).error).toContain('ALLOW_VIDEO_CHARGES');
    },
  );

  it('does not reveal malformed OpenRouter credentials in fetch errors', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'private\nkey');
    vi.stubEnv('ALLOW_VIDEO_CHARGES', 'yes');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { default: Muse } = await load('muse-video.mjs');
    const result = await new Muse().callApi('pond');
    expect(result.error).toContain('Authorization');
    expect(result.error).not.toContain('private');
    expect(fetch).not.toHaveBeenCalled();
  });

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

  it.each([200, 429])('retains the charge after a %i Muse download response', async (status) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test');
    vi.stubEnv('ALLOW_VIDEO_CHARGES', 'yes');
    vi.stubEnv('VIDEO_IDEMPOTENCY_KEY', 'original-submit');
    const url = 'https://openrouter.ai/api/v1/videos/job';
    const content = url + '/content?index=0';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          id: 'job',
          status: 'completed',
          unsigned_urls: [content],
          usage: { cost: 0.32 },
        }),
      )
      .mockResolvedValueOnce(new Response('0000ftyp', { status }));
    vi.stubGlobal('fetch', fetch);
    const { default: Muse } = await load('muse-video.mjs');
    const result = await new Muse().callApi('pond');
    expect(fetch.mock.calls[0][1].headers['Idempotency-Key']).toBe('original-submit');
    expect(fetch.mock.calls[1][1].headers).not.toHaveProperty('Idempotency-Key');
    if (status === 429) {
      expect(result).toMatchObject({ cost: 0.32, error: expect.stringContaining('HTTP 429') });
      return;
    }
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
  it.each(['corrupt', 'aborted'])(
    'cancels without steering when the first frame is %s',
    async (kind) => {
      const controller = new AbortController();
      const session = {
        send: vi.fn(),
        cancel: vi.fn().mockRejectedValue(new Error('Socket closed')),
        detach: vi.fn(() => {
          throw new Error('Socket cleanup failed');
        }),
        async *receive() {
          if (kind === 'aborted') {
            controller.abort(new Error('stopped'));
          }
          yield {
            event_type: 'step.delta',
            delta: { type: 'video', data: kind === 'aborted' ? '/9j/2Q==' : '/9g=' },
          };
        },
      };
      const interactions = {
        create: async () => ({ id: 'demo' }),
        connect: async () => session,
        cancel: vi.fn().mockResolvedValue(undefined),
      };
      const { capture } = await load('genie.mjs');
      await expect(capture(interactions, 'pond', controller.signal)).rejects.toThrow(
        kind === 'aborted' ? 'stopped' : 'Expected a JPEG',
      );
      expect(session.send).toHaveBeenCalledOnce();
      expect(interactions.cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    'reports HTTP cancellation (%s) despite a stuck socket',
    async (confirmed) => {
      const session = {
        send: vi.fn().mockRejectedValue(new Error('Disconnected')),
        cancel: vi.fn(() => new Promise(() => {})),
        detach: vi.fn(),
      };
      const interactions = {
        create: async () => ({ id: 'demo' }),
        connect: async () => session,
        cancel: confirmed
          ? vi.fn().mockResolvedValue(undefined)
          : vi.fn().mockRejectedValue(new Error()),
      };
      const { capture } = await load('genie.mjs');
      await expect(capture(interactions, 'pond')).rejects.toThrow(
        confirmed ? 'Disconnected' : 'Check Genie session demo. Cancellation was not confirmed.',
      );
      expect(session.cancel).toHaveBeenCalledOnce();
      expect(session.detach).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])('stops Genie when completion is acknowledged: %s', async (acknowledge) => {
    const session = {
      send: vi.fn(),
      complete: vi.fn(),
      detach: vi.fn(),
      cancel: vi.fn().mockResolvedValue(undefined),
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
    expect(session.detach).toHaveBeenCalledOnce();
  });
});
