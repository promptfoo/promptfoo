import { randomUUID } from 'node:crypto';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disableCache,
  enableCache,
  getCache,
  isCacheEnabled,
  withCacheEnabled,
  withCacheNamespace,
} from '../../../../src/cache';
import { ElevenLabsTTSProvider } from '../../../../src/providers/elevenlabs/tts';
import { mockHttp } from '../../mockHttp';

import type { ElevenLabsTTSConfig } from '../../../../src/providers/elevenlabs/tts/types';

function synthesize(config: Partial<ElevenLabsTTSConfig> = {}) {
  return new ElevenLabsTTSProvider('elevenlabs:tts:fixture-voice', {
    config: { apiKey: 'secret', ...config },
  }).callApi('Hello');
}

describe('ElevenLabs synthesis cache', () => {
  const send = mockHttp('ELEVENLABS_');
  const initiallyEnabled = isCacheEnabled();
  aroundEach((run) => withCacheNamespace(randomUUID(), run));
  beforeEach(() => {
    enableCache();
    send.mockImplementation(async () => new Response('speech'));
  });
  afterEach(() => {
    vi.useRealTimers();
    initiallyEnabled ? enableCache() : disableCache();
  });

  it('reuses speech across providers and reports cached tokens without a second charge', async () => {
    const first = await synthesize();
    expect(first.cost).toBeGreaterThan(0);
    const second = await synthesize();
    expect(second).toMatchObject({
      audio: first.audio,
      cached: true,
      tokenUsage: { total: 5, cached: 5 },
    });
    expect(second.cost).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it('bypasses reads and writes globally while allowing explicit enabled scopes', async () => {
    disableCache();
    expect((await synthesize()).cached).toBe(false);
    await withCacheEnabled(true, async () => {
      expect((await synthesize()).cached).toBe(false);
      expect((await synthesize()).cached).toBe(true);
    });
    expect((await synthesize()).cached).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('isolates overlapping scopes and preserves the primed audio after a disabled request', async () => {
    const primed = await synthesize();
    send.mockResolvedValueOnce(new Response('different audio'));
    const [fresh, cached] = await Promise.all([
      withCacheEnabled(false, () => synthesize()),
      withCacheEnabled(true, () => synthesize()),
    ]);
    expect(fresh.cached).toBe(false);
    expect(fresh.audio).not.toEqual(primed.audio);
    expect(cached).toMatchObject({ cached: true, audio: primed.audio });
    expect(await synthesize()).toMatchObject({ cached: true, audio: primed.audio });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('honors provider cache false inside an enabled scope', async () => {
    await withCacheEnabled(true, async () => {
      expect((await synthesize({ cache: false })).cached).toBe(false);
      expect((await synthesize()).cached).toBe(false);
      expect((await synthesize({ cache: false })).cached).toBe(false);
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('skips storing audio when caching is disabled during synthesis', async () => {
    send.mockImplementationOnce(async () => {
      disableCache();
      return new Response('speech');
    });
    expect((await synthesize()).cached).toBe(false);
    enableCache();
    expect((await synthesize()).cached).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    [undefined, 3600],
    [0, 3600],
    [7, 7],
  ])('expires TTL %s after %s seconds', async (cacheTTL, seconds) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const created = Date.now();
    expect((await synthesize({ cacheTTL })).cached).toBe(false);
    vi.setSystemTime(created + seconds * 1000 - 1);
    expect((await synthesize({ cacheTTL })).cached).toBe(true);
    vi.setSystemTime(created + seconds * 1000 + 1);
    expect((await synthesize({ cacheTTL })).cached).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('bypasses stale v1 and v2 mu-law entries and separates latency settings', async () => {
    const config = { outputFormat: 'ulaw_8000', seed: 42 } as const;
    const cache = await getCache();
    // Keys emitted by the first two request versions for this voice, prompt and config.
    for (const hash of [
      '716afc1711ba003e1fb0f4a70b15d9fc0b94a43ea421ab976c3e6f24458dbbad',
      '0eeba12f737e09d8c7bebeadb4ea1bae2e82c3099e94a7f8caa79e72265b281f',
    ]) {
      await cache.set('elevenlabs:tts:' + hash, { audio: { data: 'b2xk', format: 'wav' } });
    }
    expect(await synthesize(config)).toMatchObject({ cached: false, audio: { format: 'basic' } });
    expect(await synthesize(config)).toMatchObject({ cached: true, audio: { format: 'basic' } });
    expect((await synthesize({ ...config, optimizeStreamingLatency: 3 })).cached).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
