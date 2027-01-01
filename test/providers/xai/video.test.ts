import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as videoUtils from '../../../src/providers/video/utils';
import {
  calculateVideoCost,
  createXAIVideoProvider,
  type XaiVideoOptions,
} from '../../../src/providers/xai/video';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { getMediaStorage, resetMediaStorage, retrieveMedia } from '../../../src/storage';
import * as configDirectory from '../../../src/util/config/manage';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { ProviderResponse } from '../../../src/types/index';

const http = mockHttp('XAI_');
const legacy = 'grok-imagine-video';
const v15 = 'grok-imagine-video-1.5';
const lite = 'grok-imagine-video-1.5-lite';
const preview = 'grok-imagine-video-1.5-preview';
const dated = 'grok-imagine-video-1.5-2026-05-30';
const prompt = 'A red ball bouncing';
const api = 'https://api.x.ai/v1';
const download = 'https://vidgen.x.ai/clip.mp4';
const cacheNamespace = 'test-account';
const frame = { url: 'https://example.com/frame.jpg' };
const refs = [{ url: 'https://example.com/first.jpg' }, { url: 'https://example.com/second.jpg' }];
const eve = { voice_id: 'eve' };
const leo = { voice_id: 'leo' };
const source = { url: 'https://example.com/source.mp4' };
const request = () => http.mock.calls[0][0];
const created = () => Response.json({ request_id: 'job-1' });
const provider = (model: string, config: XaiVideoOptions = {}) =>
  createXAIVideoProvider(`xai:video:${model}`, { config });

// Give each completed job distinct bytes so an incorrect cache hit is observable in storage.
function serveVideo(duration = 4, usage?: { cost_in_usd_ticks: number }) {
  let clips = 0;
  http.mockImplementation(async ({ method, url }) => {
    if (method === 'POST') {
      return created();
    }
    if (url === download) {
      return new Response(`clip-${++clips}`);
    }
    return Response.json({ video: { url: download, duration }, usage });
  });
}

let dir: string;

beforeEach(() => {
  dir = createTempDir();
  vi.spyOn(configDirectory, 'getConfigDirectoryPath').mockReturnValue(dir);
  mockProcessEnv({
    XAI_API_KEY: 'test-xai-api-key',
    PROMPTFOO_MEDIA_PATH: undefined,
  });
  resetMediaStorage();
  serveVideo();
});

afterEach(() => {
  vi.useRealTimers();
  resetMediaStorage();
  vi.restoreAllMocks();
  removeTempDir(dir);
});

describe('video jobs', () => {
  it('uses the default model, scoped key and regional endpoint and returns the reported charge', async () => {
    serveVideo(3, { cost_in_usd_ticks: 123000000 });
    const video = createXAIVideoProvider('xai:video:', {
      config: { region: 'eu-west-1' },
      env: { XAI_API_KEY: 'scoped-key' },
    });
    expect(video.id()).toBe('xai:video:grok-imagine-video');
    expect(String(video)).toContain('xAI Video Provider grok-imagine-video');
    const result = await video.callApi(prompt);
    const base = 'https://eu-west-1.api.x.ai/v1/videos';
    expect(http.mock.calls.map(([{ method, url }]) => [method, url])).toEqual([
      ['POST', `${base}/generations`],
      ['GET', `${base}/job-1`],
      ['GET', download],
    ]);
    for (const [{ headers }] of http.mock.calls.slice(0, 2)) {
      expect(headers.get('authorization')).toBe('Bearer scoped-key');
    }
    expect(request().headers.get('content-type')).toBe('application/json');
    expect(await request().json()).toEqual({
      model: legacy,
      prompt,
      duration: 8,
      resolution: '720p',
      aspect_ratio: '16:9',
    });
    expect(result).toMatchObject({
      cached: false,
      cost: 0.0123,
      video: { model: legacy, duration: 3 },
    });
    const key = result.video!.storageRef!.key!;
    expect(await getMediaStorage().retrieveWithMetadata?.(key)).toEqual({
      data: Buffer.from('clip-1'),
      contentType: 'video/mp4',
    });
    expect(result.video?.url).toBe(`storageRef:${key}`);
    expect(result.output).toBe(`[Video: ${prompt}](storageRef:${key})`);
  });

  it('preserves a reported zero charge over a positive duration estimate', async () => {
    serveVideo(4, { cost_in_usd_ticks: 0 });
    expect((await provider(v15).callApi(prompt)).cost).toBe(0);
  });

  it('polls the same job through pending and processing at the default interval', async () => {
    vi.useFakeTimers();
    http
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(Response.json({ status: 'pending' }))
      .mockResolvedValueOnce(Response.json({ status: 'processing' }));
    const pending = provider(preview, { duration: 5, resolution: '1080p' }).callApi(prompt);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(http).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(http.mock.calls.map(([{ url }]) => url)).toEqual([
      `${api}/videos/generations`,
      `${api}/videos/job-1`,
      `${api}/videos/job-1`,
      `${api}/videos/job-1`,
      download,
    ]);
    expect(await request().json()).toEqual({
      model: v15,
      prompt,
      duration: 5,
      aspect_ratio: '16:9',
      resolution: '1080p',
    });
    expect(await pending).toMatchObject({
      cost: 1,
      video: { id: 'job-1', model: v15, duration: 4, resolution: '1080p' },
      metadata: { hasReferenceImages: false, resolution: '1080p' },
    });
  });

  it('preserves an unknown model slug and applies the fallback rate', async () => {
    const model = 'grok-imagine-video-9.9-preview';
    const video = createXAIVideoProvider(`xai:video:${model}`, { id: 'custom' });
    expect(video.id()).toBe('custom');
    const result = await video.callApi(prompt);
    expect(await request().json()).toMatchObject({ model });
    expect(result.cost).toBeCloseTo(0.28, 10);
  });

  const speaker = { reference_audios: [eve] };
  const speakers = { reference_audios: [eve, leo] };
  const images = { image: frame, reference_images: refs };

  it.each([
    [legacy, {}, prompt, '720p', '21:9', 0.28],
    [legacy, {}, prompt, '480p', '5:2', 0.2],
    [v15, {}, prompt, '720p', '21:9', 0.56],
    [v15, {}, prompt, '480p', '5:2', 0.32],
    [lite, {}, prompt, '1080p', '21:9', 0.56],
    [lite, {}, prompt, '720p', '5:2', 0.12],
    [lite, { image: frame }, '  ', '480p', '16:9', 0.09],
    [legacy, { image: frame }, prompt, '720p', '4:3', 0.282],
    [legacy, { reference_images: refs }, prompt, '720p', '1:1', 0.284],
    [legacy, { image: frame }, prompt, '480p', '9:16', 0.202],
    [v15, speakers, prompt, '720p', '3:4', 0.56],
    [v15, { image: frame }, '  ', '720p', '3:2', 0.57],
    [v15, { reference_images: refs }, '  ', '720p', '2:3', 0.58],
    [v15, images, '  ', '720p', '16:9', 0.59],
    [v15, { image: frame, ...speaker }, '  ', '720p', '16:9', 0.57],
    [v15, { reference_images: refs, ...speaker }, '  ', '720p', '16:9', 0.58],
    [v15, { ...images, ...speaker }, '  ', '480p', '16:9', 0.35],
  ] as const)(
    'sends %s inputs %j with prompt "%s" at %s %s and bills for four seconds',
    async (model, inputs, text, resolution, aspect_ratio, cost) => {
      const duration = model === legacy ? 10 : 15;
      const config = { duration, resolution, aspect_ratio, ...inputs };
      const result = await provider(model, config).callApi(text);
      expect(result.video).toMatchObject({
        model,
        duration: 4,
        resolution,
        aspectRatio: aspect_ratio,
        size: aspect_ratio,
      });
      expect(request().url).toBe(`${api}/videos/generations`);
      const submitted = text === prompt ? { prompt } : {};
      expect(await request().json()).toEqual({ model, ...submitted, ...config });
      expect(result.cost).toBeCloseTo(cost, 10);
      expect(result.metadata).toMatchObject({
        hasReferenceImages: 'reference_images' in inputs,
        hasReferenceAudios: 'reference_audios' in inputs,
      });
    },
  );

  it('uses the Lite 720p rate by default and excludes cached generations', () => {
    expect(calculateVideoCost(5, false, lite)).toBeCloseTo(0.15, 10);
    expect(calculateVideoCost(5, true, lite)).toBe(0);
  });

  it('counts only reference images toward the 1.5 limit and charges for the starting image too', async () => {
    const reference_images = Array.from({ length: 14 }, (_, i) => ({
      url: `https://example.com/ref-${i}.jpg`,
    }));
    const result = await provider(v15, { image: frame, reference_images }).callApi(prompt);
    expect(await request().json()).toMatchObject({ model: v15, image: frame, reference_images });
    expect(result.cost).toBeCloseTo(4 * 0.14 + 15 * 0.01, 10);
  });

  it('sends normalized speaker IDs with a starting image on the dated alias', async () => {
    serveVideo(15);
    const video = provider(dated, {
      duration: 15,
      image: frame,
      reference_audios: [{ voice_id: ' Eve ' }, { voice_id: 'LEO' }],
    });
    const text = 'Use <AUDIO_0> and <AUDIO_1> for the speakers.';
    const result = await video.callApi(text);
    expect(video.id()).toBe('xai:video:grok-imagine-video-1.5');
    expect(await request().json()).toEqual({
      model: v15,
      prompt: text,
      duration: 15,
      aspect_ratio: '16:9',
      resolution: '720p',
      image: frame,
      reference_audios: [eve, leo],
    });
    expect(result.cost).toBeCloseTo(2.11, 10);
  });

  it('sends only edit parameters and leaves duration-based cost and resolution unknown', async () => {
    const result = await provider(legacy, {
      video: source,
      duration: 999,
      resolution: '480p',
    }).callApi(prompt);
    expect(request().url).toBe(`${api}/videos/edits`);
    expect(await request().json()).toEqual({ model: legacy, prompt, video: source });
    expect(result).toMatchObject({ video: { duration: 4 }, metadata: { isEdit: true } });
    expect(result.cost).toBeUndefined();
    expect(result.video?.resolution).toBeUndefined();
    expect(result.metadata?.resolution).toBeUndefined();
  });
});

describe('validation before sending a job', () => {
  it('requires a key', async () => {
    mockProcessEnv({ XAI_API_KEY: undefined });
    expect((await provider(legacy).callApi(prompt)).error).toContain('XAI_API_KEY');
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects malformed audio even when a matching clip without audio is cached', async () => {
    const video = provider(v15, { cacheNamespace });
    expect(await clip(await video.callApi(prompt))).toBe('clip-1');
    const result = await video.callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: prompt, config: { reference_audios: null } },
    });
    expect(result.error).toContain('must be an array');
  });

  const images = (length: number) => Array.from({ length }, () => frame);
  const imageVoice = { image: frame, reference_audios: [eve] };
  const mixed = { ...imageVoice, reference_images: refs };
  it.each([
    [legacy, { duration: 0 }, prompt, 'between 1 and 15'],
    [legacy, { duration: 16 }, prompt, 'between 1 and 15'],
    [legacy, { aspect_ratio: '7:3' }, prompt, 'Invalid aspect ratio'],
    [legacy, { resolution: '1080p' }, prompt, 'Invalid resolution'],
    [
      legacy,
      { image: frame, reference_images: refs },
      prompt,
      'cannot be combined with image input',
    ],
    [legacy, { reference_audios: [eve] }, prompt, 'only supported by Grok Imagine Video 1.5'],
    [legacy, imageVoice, prompt, 'only supported by Grok Imagine Video 1.5'],
    [legacy, { reference_images: images(8) }, prompt, 'between 1 and 7'],
    [legacy, { reference_images: refs, duration: 11 }, prompt, 'between 1 and 10'],
    [legacy, { reference_images: refs }, '  ', 'non-empty prompt'],
    [v15, { video: source }, prompt, 'does not support video editing'],
    [preview, {}, '  ', 'non-empty prompt'],
    [v15, { reference_audios: [eve] }, '  ', 'non-empty prompt'],
    [v15, { reference_images: refs, resolution: '1080p' }, prompt, 'capped at 720p'],
    [v15, { ...imageVoice, resolution: '1080p' }, prompt, 'capped at 720p'],
    [v15, { ...mixed, resolution: '1080p' }, '', 'capped at 720p'],
    [v15, { ...mixed, duration: 16 }, '', 'between 1 and 15'],
    [v15, { ...mixed, reference_images: images(15) }, '', 'between 1 and 14'],
    [lite, {}, '  ', 'non-empty prompt'],
    [lite, { reference_images: refs }, prompt, 'Lite does not support reference_images'],
    [
      lite,
      { reference_audios: [eve] },
      prompt,
      'Lite does not support reference_images or reference_audios',
    ],
    [
      lite,
      { image: frame, reference_images: refs },
      prompt,
      'Lite does not support reference_images',
    ],
    [lite, { video: source }, prompt, 'Lite does not support video editing'],
    [
      v15,
      { image: frame, reference_audios: [eve, leo, { voice_id: 'ara' }, { voice_id: 'rex' }] },
      prompt,
      'between 1 and 3',
    ],
    [v15, { image: frame, reference_audios: eve }, prompt, 'must be an array'],
    [v15, { image: frame, reference_audios: [null] }, prompt, 'non-empty voice_id'],
    [v15, { reference_audios: [{}] }, prompt, 'non-empty voice_id'],
    [v15, { image: frame, reference_audios: [{ voice_id: 42 }] }, prompt, 'non-empty voice_id'],
    [v15, { reference_audios: [{ voice_id: '  ' }] }, prompt, 'non-empty voice_id'],
  ] as const)('rejects %s config %j with prompt "%s"', async (model, config, text, message) => {
    const cacheRead = vi.spyOn(videoUtils, 'checkVideoCache');
    const result = await provider(model, {
      cacheNamespace,
      ...(config as XaiVideoOptions),
    }).callApi(text);
    expect(result.error).toContain(message);
    expect(cacheRead).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });
});

describe('job failures', () => {
  it('stops polling when the configured deadline is reached', async () => {
    vi.useFakeTimers();
    http
      .mockResolvedValueOnce(created())
      .mockImplementation(async () => Response.json({ status: 'pending' }));
    const settled = vi.fn();
    provider(legacy, { max_poll_time_ms: 120, poll_interval_ms: 40 }).callApi(prompt).then(settled);
    await vi.advanceTimersByTimeAsync(119);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(4);
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('timed out after 0.12 seconds') }),
    );
  });

  it.each([
    [/Failed to create video job.*Network error/, [new Error('Network error')]],
    [
      /API error 400.*Invalid prompt/,
      [Response.json({ error: { message: 'Invalid prompt' } }, { status: 400 })],
    ],
    [/Polling error.*Connection reset/, [created(), new Error('Connection reset')]],
    [
      /Status check failed.*Overloaded/,
      [created(), Response.json({ error: { message: 'Overloaded' } }, { status: 500 })],
    ],
    [
      /Content policy violation/,
      [created(), Response.json({ status: 'failed', error: 'Content policy violation' })],
    ],
  ] as const)('stops with %s', async (error, responses) => {
    for (const response of responses) {
      if (response instanceof Error) {
        http.mockRejectedValueOnce(response);
      } else {
        http.mockResolvedValueOnce(response.clone());
      }
    }
    expect((await provider(legacy, { cacheNamespace }).callApi(prompt)).error).toMatch(error);
    expect(http).toHaveBeenCalledTimes(responses.length);
  });

  it.each([404, 429])('reports HTTP %i during video download', async (status) => {
    http
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(Response.json({ video: { url: download } }))
      .mockResolvedValueOnce(new Response(null, { status }));
    const result = await provider(legacy, { cacheNamespace }).callApi(prompt);
    expect(result.error).toContain('Failed to download video: HTTP ' + status);
    expect(isProviderResponseRateLimited(result, undefined)).toBe(status === 429);
    expect(http).toHaveBeenCalledTimes(3);
  });
  it('surfaces a storage failure and retries successfully', async () => {
    vi.spyOn(getMediaStorage(), 'store').mockRejectedValueOnce(new Error('Storage quota exceeded'));
    const video = provider(legacy, { cacheNamespace });
    expect((await video.callApi(prompt)).error).toContain('Storage quota exceeded');
    const retry = await video.callApi(prompt);
    expect(retry.cached).toBe(false);
    expect(await retrieveMedia(retry.video!.storageRef!.key!)).toEqual(Buffer.from('clip-2'));
  });
});

// Each fetched clip has different bytes. Read the persisted result to distinguish a
// correct replay from returning an unrelated video with plausible metadata.
async function clip(result: ProviderResponse) {
  expect(result.error).toBeUndefined();
  const key = result.video!.storageRef!.key!;
  return (await retrieveMedia(key)).toString();
}

const historicMapping = '{"videoKey":"video/historic.mp4","createdAt":"2026-08-31T00:00:00.000Z"}';
const mappings = () => path.join(dir, 'media/video/_cache');

async function seedMapping(name: string) {
  await mkdir(mappings(), { recursive: true });
  await writeFile(path.join(dir, 'media/video/historic.mp4'), 'historic clip');
  await writeFile(path.join(mappings(), name + '.json'), historicMapping);
}

describe('persistent video cache', () => {
  it.each([legacy, v15, lite])(
    'isolates %s by account and endpoint across key rotation',
    async (model) => {
      const a = { apiBaseUrl: 'https://one.example/v1', cacheNamespace, apiKey: 'original' };
      const b = { ...a, apiBaseUrl: 'https://two.example/v1' };
      for (const [config, data] of [
        [a, 'clip-1'],
        [b, 'clip-2'],
        [{ ...b, cacheNamespace: 'other' }, 'clip-3'],
      ] as const) {
        const result = await provider(model, config).callApi(prompt);
        expect(result.cached).toBe(false);
        expect(await clip(result)).toBe(data);
      }
      expect(request().url).toBe('https://one.example/v1/videos/generations');
      expect(request().headers.get('authorization')).toBe('Bearer original');
      resetMediaStorage();
      http.mockClear();
      const replay = await provider(model, { ...a, apiKey: 'rotated' }).callApi(prompt);
      expect(replay).toMatchObject({ cached: true, cost: 0, latencyMs: 0 });
      expect(await clip(replay)).toBe('clip-1');
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('separates duration, aspect ratio, resolution, prompt and model', async () => {
    for (const [model, text, options] of [
      [legacy, prompt, {}],
      [legacy, prompt, { duration: 1 }],
      [legacy, prompt, { aspect_ratio: '9:16' }],
      [legacy, prompt, { resolution: '480p' }],
      [legacy, 'A blue ball', {}],
      [v15, prompt, {}],
    ] as const) {
      const result = await provider(model, { cacheNamespace, ...options }).callApi(text);
      expect(result.cached).toBe(false);
      expect(result.metadata?.cacheKey).toBeDefined();
    }
  });

  it('skips reads and writes for edits even with a matching generation in the account cache', async () => {
    const generation = provider(legacy, { cacheNamespace });
    expect(await clip(await generation.callApi(prompt))).toBe('clip-1');
    const edit = await provider(legacy, { cacheNamespace, video: source }).callApi(prompt);
    expect(await clip(edit)).toBe('clip-2');
    const replay = await generation.callApi(prompt);
    expect(await clip(replay)).toBe('clip-1');
    expect(replay.cached).toBe(true);
  });

  // Cache filenames captured by running the provider and key builder from
  // #10587 (before account scopes) and #9792 (with account scopes).
  it.each([
    {
      model: legacy,
      inputs: { reference_images: refs },
      unscoped: 'a068c3e6c77a',
      scoped: '83529645000e',
    },
    { model: legacy, inputs: { image: frame }, unscoped: 'e3c290c1201a', scoped: '47a62cb6a00e' },
    {
      model: preview,
      inputs: { image: frame, reference_audios: [] },
      unscoped: '3a3c3a926067',
      scoped: '0a1e48c0a976',
    },
  ])(
    'reads existing scoped $model files for $inputs and ignores unscoped ones',
    async ({ model, inputs, unscoped, scoped }) => {
      await seedMapping(unscoped);
      const video = provider(model, { cacheNamespace, ...inputs });
      expect(await clip(await video.callApi(prompt))).toBe('clip-1');

      await seedMapping(scoped);
      http.mockClear();
      const replay = await video.callApi(prompt);
      expect(replay.cached).toBe(true);
      expect(await clip(replay)).toBe('historic clip');
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('reuses normalized prompt inputs and partitions each visual and audio source', async () => {
    const image = { url: 'https://example.com/frame.jpg?b=2&a=1' };
    const sorted = { url: 'https://example.com/frame.jpg?a=1&b=2' };
    const ref = { url: 'https://example.com/ref.jpg?b=2&a=1' };
    const sortedRef = { url: 'https://example.com/ref.jpg?a=1&b=2' };
    const video = provider(v15, { image, cacheNamespace });
    const voice = { reference_audios: [eve] };
    const normalized = { image: sorted, reference_audios: [{ voice_id: ' EVE ' }] };
    const cases: [XaiVideoOptions, string, boolean][] = [
      [{}, 'clip-1', false],
      [{ image: sorted }, 'clip-1', true],
      [voice, 'clip-2', false],
      [{ reference_audios: [leo] }, 'clip-3', false],
      [normalized, 'clip-2', true],
      [{ image: frame, ...voice }, 'clip-4', false],
      [{ reference_images: [ref], ...voice }, 'clip-5', false],
      [{ reference_images: [frame], ...voice }, 'clip-6', false],
      [{ reference_images: [ref] }, 'clip-7', false],
      [{ reference_images: [ref, frame], ...voice }, 'clip-8', false],
      [{ reference_images: [frame, ref], ...voice }, 'clip-9', false],
      [{ reference_images: [sortedRef], ...normalized }, 'clip-5', true],
    ];
    for (const [config, data, cached] of cases) {
      http.mockClear();
      const result = await video.callApi(prompt, {
        prompt: { raw: prompt, label: prompt, config: { ...config } },
        vars: {},
      });
      expect(result.cached).toBe(cached);
      expect(await clip(result)).toBe(data);
      if (cached) {
        expect(http).not.toHaveBeenCalled();
      } else {
        expect(await request().json()).toMatchObject({ prompt, image, ...config });
      }
    }
  });

  it('preserves media modes, order, delimiter characters and benign UUIDs', async () => {
    const suffix = { url: `${frame.url};reference_audios:eve` };
    const inputs = [
      { image: suffix },
      { image: { url: 'https://media.example.com/media/tokenizer/token' } },
      { image: frame, reference_audios: [eve] },
      { image: frame, reference_audios: [{ voice_id: 'eve|leo' }] },
      { image: frame, reference_audios: [eve, leo] },
      { image: frame, reference_audios: [leo, eve] },
      { reference_images: [frame], reference_audios: [eve] },
      { reference_images: [suffix] },
      { image: frame, reference_images: [{ url: `${frame.url}|${frame.url}` }] },
      { image: frame, reference_images: [frame, frame] },
      { reference_audios: [eve] },
      { reference_audios: [leo] },
      {
        reference_images: [
          { url: 'https://media.example.com/123e4567-e89b-12d3-a456-426614174000/reference.png' },
        ],
      },
      {
        reference_images: [
          { url: 'https://media.example.com/123e4567-e89b-12d3-a456-426614174001/reference.png' },
        ],
      },
    ];
    for (const input of inputs) {
      const video = provider(v15, { cacheNamespace, ...input });
      const generated = await video.callApi(prompt);
      expect(generated.cached, JSON.stringify(input)).toBe(false);
      const replay = await video.callApi(prompt);
      expect(replay.cached).toBe(true);
      expect(await clip(replay)).toBe(await clip(generated));
    }
  });
});

describe('unsafe cache identities', () => {
  // A lookup with an absent key would address the same undefined.json for every account.
  beforeEach(() => seedMapping('undefined'));

  async function expectFreshClipWithoutMapping(result: ProviderResponse) {
    expect(await clip(result)).toBe('clip-1');
    expect(result.cached).toBe(false);
    expect(result.metadata?.cacheKey).toBeUndefined();
    expect(await readdir(mappings())).toEqual(['undefined.json']);
    expect(await readFile(path.join(mappings(), 'undefined.json'), 'utf8')).toBe(historicMapping);
  }

  const signed = {
    url: 'https://bucket.s3.amazonaws.com/source.png?version=1&X-Amz-Credential=credential-one&X-Amz-Date=20260803T000000Z&X-Amz-Expires=900&X-Amz-Signature=signature-one',
  };
  const imageAt = (path: string) => ({ url: 'https://example.com/' + path });
  const named = imageAt('media/token/sample/frame.png');
  const encoded = imageAt('media/%61pi_key/sample/frame.png');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signature';
  const tokenPath = {
    url: 'https://media.example.com/token-credential-one-123456789/reference.png?version=1',
  };
  const accessToken = {
    url: 'https://media.example.com/source.png?version=1&access_token=secret-one',
  };

  it.each([
    { apiKey: 'account-a-key' },
    { headers: { Authorization: 'Bearer custom-key' } },
    { cacheNamespace: '' },
    { cacheNamespace: 'test-xai-api-key' },
    { cacheNamespace, apiBaseUrl: 'https://user:password@example.com/v1' },
    { cacheNamespace, apiBaseUrl: 'https://example.com/v1?api_key=opaque-key' },
    { cacheNamespace, apiBaseUrl: 'https://example.com/v1#access_token=opaque-key' },
    { cacheNamespace, apiBaseUrl: 'https://example.com/token/opaque-key/v1' },
    { cacheNamespace, apiBaseUrl: 'https://example.com/token-credential-123456789/v1' },
  ])('bypasses cache without a safe account and endpoint %j', async (config) => {
    const hash = vi.spyOn(videoUtils, 'generateVideoCacheKey');
    const storage = vi.spyOn(getMediaStorage(), 'store');
    const result = await provider(v15, config).callApi(prompt);
    await expectFreshClipWithoutMapping(result);
    expect(result.cost).toBeCloseTo(0.56, 10);
    expect(hash).not.toHaveBeenCalled();
    expect(storage.mock.calls[0][1].contentHash).toBeUndefined();
  });

  it.each([
    {
      image: imageAt('frame.png#sk-proj-abcdefghijklmnopqrstuvwxyz'),
      reference_audios: [],
    },
    { image: signed, reference_audios: [eve] },
    { image: accessToken },
    { image: imageAt('frame.png#X-Amz-Signature=abcd1234&view=preview') },
    { image: imageAt('frame.png?session=opaque&view=preview') },
    { reference_images: [imageAt('frame.png?download=' + jwt)] },
    { reference_images: [tokenPath] },
    { image: frame, reference_images: [signed], reference_audios: [eve] },
    { image: imageAt('token/sample/frame.png'), reference_images: refs },
    {
      image: frame,
      reference_images: [imageAt('media/API_Key/sample/frame.png')],
    },
  ])('submits credential-bearing inputs intact without hashing or caching %j', async (inputs) => {
    const hash = vi.spyOn(videoUtils, 'generateVideoCacheKey');
    const result = await provider(v15, { cacheNamespace, ...inputs }).callApi(prompt);
    await expectFreshClipWithoutMapping(result);
    expect(hash).not.toHaveBeenCalled();
    const body = await request().json();
    expect(body.image).toEqual(inputs.image);
    expect(body.reference_images).toEqual(inputs.reference_images);
  });

  it.each([
    { image: named, reference_images: refs },
    { image: frame, reference_images: [frame, encoded] },
  ])('checks prompt overrides before reusing a safe mapping %j', async (config) => {
    const video = provider(v15, { cacheNamespace, image: frame, reference_images: refs });
    expect(await clip(await video.callApi(prompt))).toBe('clip-1');
    http.mockClear();
    const hash = vi.spyOn(videoUtils, 'generateVideoCacheKey');
    const result = await video.callApi(prompt, {
      prompt: { raw: prompt, label: prompt, config },
      vars: {},
    });
    expect(await clip(result)).toBe('clip-2');
    expect(result.metadata?.cacheKey).toBeUndefined();
    expect(hash).not.toHaveBeenCalled();
    expect(await request().json()).toMatchObject(config);
    expect(await clip(await video.callApi(prompt))).toBe('clip-1');
  });
});
