import { createHash } from 'node:crypto';
import { statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../../../src/cache';
import { ElevenLabsSTTProvider } from '../../../../src/providers/elevenlabs/stt';
import { mockHttp } from '../../mockHttp';
import { withCompletedCache } from '../../openai/shared';
import { audioFile } from '../fixtures';

import type { ElevenLabsSTTConfig } from '../../../../src/providers/elevenlabs/stt/types';

const text = 'hello world';
const referenceText = 'goodbye world';

describe('ElevenLabs transcript cache', () => {
  const send = mockHttp('ELEVENLABS_');
  aroundEach(withCompletedCache);
  let file: string;
  beforeEach(() => {
    file = audioFile();
    send.mockImplementation(async () => Response.json({ text }));
  });

  function transcribe(config: Partial<ElevenLabsSTTConfig> = {}) {
    return new ElevenLabsSTTProvider('elevenlabs:stt', {
      config: { apiKey: 'secret', ...config },
    }).callApi(file);
  }

  it('shares a recording across absolute and config-relative paths but not across projects', async () => {
    const second = audioFile(path.basename(file), 'other recording');
    for (const recording of [file, second]) {
      utimesSync(recording, 123, 123);
      const provider = new ElevenLabsSTTProvider('elevenlabs:stt', {
        config: { apiKey: 'secret', basePath: path.dirname(recording) },
      });
      expect(await provider.callApi(path.basename(recording))).toMatchObject({
        output: text,
        cached: false,
      });
      expect(await provider.callApi(recording)).toMatchObject({ output: text, cached: true });
    }
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not store a transcript under the replacement file if the path changes during upload', async () => {
    send.mockImplementationOnce(async () => {
      writeFileSync(file, 'new speech');
      utimesSync(file, 123, 123);
      return Response.json({ text: 'original' });
    });
    expect((await transcribe()).output).toBe('original');
    expect(await transcribe()).toMatchObject({ output: text, cached: false });
    expect(await transcribe()).toMatchObject({ output: text, cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('replays the full response only for the requested WER settings and reference', async () => {
    const ungraded = await transcribe({ referenceText: text });
    expect(ungraded.output).toBe(text);
    expect(ungraded.metadata?.wer).toBeUndefined();
    const graded = await transcribe({ referenceText: text, calculateWER: true });
    expect(graded.metadata?.wer).toMatchObject({ wer: 0, correct: 2, totalWords: 2 });
    const config = { referenceText, calculateWER: true };
    const mismatch = await transcribe(config);
    expect(mismatch.metadata?.wer).toMatchObject({
      wer: 0.5,
      substitutions: 1,
      details: { reference: referenceText, hypothesis: text },
    });
    expect(await transcribe(config)).toEqual({ ...mismatch, cached: true });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('bypasses reads and writes when provider caching is disabled', async () => {
    expect(await transcribe({ cache: false })).toMatchObject({ cached: false });
    expect(await transcribe()).toMatchObject({ output: text, cached: false });
    send.mockResolvedValueOnce(Response.json({ text: 'fresh transcript' }));
    expect(await transcribe({ cache: false })).toMatchObject({
      output: 'fresh transcript',
      cached: false,
    });
    expect(await transcribe()).toMatchObject({ output: text, cached: true });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('honors a disabled cache scope even when provider caching is enabled', async () => {
    await withCacheEnabled(false, async () => {
      expect((await transcribe({ cache: true })).cached).toBe(false);
    });
    expect((await transcribe()).cached).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('expires the transcript after the configured TTL in seconds', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const now = Date.now();
    const config = { cacheTTL: 7 };
    expect((await transcribe(config)).cached).toBe(false);
    vi.setSystemTime(now + 6999);
    expect((await transcribe(config)).cached).toBe(true);
    vi.setSystemTime(now + 7001);
    expect((await transcribe(config)).cached).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('transcribes a replacement file after its mtime changes', async () => {
    expect((await transcribe()).output).toBe(text);
    writeFileSync(file, 'new speech');
    utimesSync(file, 123, 123);
    send.mockResolvedValueOnce(Response.json({ text: 'replacement' }));
    expect(await transcribe()).toMatchObject({ output: 'replacement', cached: false });
  });

  it.each([
    {
      version: 1,
      legacy: { modelId: 'scribe_v1', language: 'en', diarization: true, maxSpeakers: 2 },
      config: { modelId: 'scribe_v1' as const, language: 'en', diarization: true, maxSpeakers: 2 },
    },
    {
      version: 2,
      legacy: { requestVersion: 2, modelId: 'scribe_v2', language: 'en', diarization: false },
      config: { language: 'en', calculateWER: true, referenceText },
    },
  ])('bypasses stale v$version transcripts and cached zero costs', async ({ legacy, config }) => {
    const hash = (input: string) => createHash('sha256').update(input).digest('hex').slice(0, 16);
    const key =
      'elevenlabs:stt:' +
      hash(JSON.stringify(legacy)) +
      ':' +
      hash(file + ':' + statSync(file).mtime.getTime());
    const cache = await getCache();
    await cache.set(key, { output: 'old transcript', cost: 0, metadata: { wer: { wer: 0 } } });
    const result = await transcribe(config);
    expect(result).toMatchObject({ output: text, cached: false });
    expect(result).not.toHaveProperty('cost');
    if (config.calculateWER) {
      expect(result.metadata?.wer).toMatchObject({ wer: 0.5 });
    }
    expect(await transcribe(config)).toEqual({ ...result, cached: true });
    expect(send).toHaveBeenCalledOnce();
  });
});
