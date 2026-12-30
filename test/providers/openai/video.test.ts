import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { OpenAiVideoProvider, validateVideoSeconds } from '../../../src/providers/openai/video';
import * as videoUtils from '../../../src/providers/video/utils';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { getMediaStorage, resetMediaStorage, retrieveMedia } from '../../../src/storage';
import * as configDirectory from '../../../src/util/config/manage';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { OpenAiVideoOptions } from '../../../src/providers/openai/types';

const http = mockHttp('OPENAI_');
const prompt = 'A [blue] bird\nflying';
const characters = [{ id: 'bird' }, { id: 'cat' }];
const create = (config: OpenAiVideoOptions = {}) =>
  new OpenAiVideoProvider('sora-2', { config: { apiKeyRequired: false, ...config } });
const endpoints = () => http.mock.calls.map(([{ url }]) => url);
const request = () => http.mock.calls[0][0];
const multipart = async () => Object.fromEntries(await request().formData());
const jobId = 'job/1';
const queued = () => Response.json({ id: jobId, status: 'queued' });
const complete = () => Response.json({ status: 'completed' });

function serveJobs() {
  let jobs = 0;
  http.mockImplementation(async ({ url, method }) => {
    const { pathname, searchParams } = new URL(url);
    if (method === 'POST') {
      jobs++;
      return queued();
    }
    if (pathname.endsWith('/content')) {
      return new Response(`${searchParams.get('variant') || 'video'}-${jobs}`);
    }
    return complete();
  });
}

let dir: string;
const mappings = () => path.join(dir, 'media/video/_cache');
const content = (url: string) =>
  getMediaStorage().retrieveWithMetadata!(url.slice('storageRef:'.length));

beforeEach(() => {
  dir = createTempDir();
  vi.spyOn(configDirectory, 'getConfigDirectoryPath').mockReturnValue(dir);
  mockProcessEnv({
    OPENAI_API_BASE_URL: 'https://gateway.example/v1',
    CUSTOM_VIDEO_API_KEY: undefined,
    PROMPTFOO_MEDIA_PATH: undefined,
  });
  resetMediaStorage();
  serveJobs();
});

afterEach(() => {
  vi.useRealTimers();
  resetMediaStorage();
  vi.restoreAllMocks();
  removeTempDir(dir);
});

describe('Sora generation', () => {
  it('submits the multipart defaults and returns the stored video and both preview assets', async () => {
    const provider = create({
      apiKey: 'test-key',
      headers: { 'content-type': 'application/json' },
    });
    expect(provider.id()).toBe('openai:video:sora-2');
    expect(String(provider)).toContain('Video Provider sora-2');
    const result = await provider.callApi(prompt);
    expect(endpoints()[0]).toBe('https://gateway.example/v1/videos');
    const { headers, method } = request();
    expect(method).toBe('POST');
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.has('x-openai-originator')).toBe(false);
    expect(headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(await multipart()).toEqual({
      prompt: 'A [blue] bird\r\nflying',
      model: 'sora-2',
      size: '1280x720',
      seconds: '8',
    });
    expect(result).toMatchObject({
      cached: false,
      cost: 0.8,
      video: { id: jobId, format: 'mp4', model: 'sora-2', size: '1280x720', duration: 8 },
    });
    const { url, storageRef, thumbnail, spritesheet } = result.video!;
    expect(url).toBe(`storageRef:${storageRef!.key}`);
    expect(result.output).toBe(`[Video: A (blue) bird flying](${url})`);
    expect(await content(url!)).toEqual({ data: Buffer.from('video-1'), contentType: 'video/mp4' });
    expect(await content(thumbnail!)).toEqual({
      data: Buffer.from('thumbnail-1'),
      contentType: 'image/webp',
    });
    expect(await content(spritesheet!)).toEqual({
      data: Buffer.from('spritesheet-1'),
      contentType: 'image/jpeg',
    });
  });

  it('propagates the per-prompt credential and route across a query-authenticated gateway', async () => {
    const gateway = 'https://gateway.example/v1';
    const provider = create({ apiBaseUrl: `${gateway}?api_key=test`, apiKey: 'default-key' });
    const result = await provider.callApi(prompt, {
      prompt: {
        raw: prompt,
        label: 'bird',
        config: {
          headers: { authorization: 'Bearer override', 'X-Route-Token': 'route' },
          model: 'sora-2-pro',
          size: '1920x1080',
          seconds: 20,
        },
      },
      vars: {},
    });
    expect(await multipart()).toEqual({
      prompt: 'A [blue] bird\r\nflying',
      model: 'sora-2-pro',
      size: '1920x1080',
      seconds: '20',
    });
    expect(result).toMatchObject({ cost: 14, video: { size: '1920x1080', duration: 20 } });
    const jobs = `${gateway}/videos`;
    const job = `${jobs}/job%2F1`;
    const download = `${job}/content?api_key=test`;
    expect(endpoints().slice(0, 2)).toEqual([`${jobs}?api_key=test`, `${job}?api_key=test`]);
    expect(endpoints().slice(2).sort()).toEqual([
      download,
      `${download}&variant=spritesheet`,
      `${download}&variant=thumbnail`,
    ]);
    for (const [{ headers }] of http.mock.calls) {
      expect(headers.get('authorization')).toBe('Bearer override');
      expect(headers.get('x-route-token')).toBe('route');
    }
  });

  it('posts characters and model overrides as JSON', async () => {
    const result = await create({
      model: 'sora-2-pro',
      size: '1792x1024',
      seconds: 12,
      characters,
    }).callApi(prompt);
    expect(request().headers.get('content-type')).toBe('application/json');
    expect(await request().json()).toEqual({
      prompt,
      model: 'sora-2-pro',
      size: '1792x1024',
      seconds: '12',
      characters,
    });
    expect(result.cost).toBe(6);
  });

  it.each([
    ['HTTPS://example.com/start.png', { image_url: 'HTTPS://example.com/start.png' }],
    ['DATA:image/png;base64,AQ==', { image_url: 'DATA:image/png;base64,AQ==' }],
    ['AQ==', { image_url: 'data:image/png;base64,AQ==' }],
    ['/9j/AA==', { image_url: 'data:image/jpeg;base64,/9j/AA==' }],
    [{ file_id: 'frame' }, { file_id: 'frame' }],
  ] as const)('sends %j as an input_reference object', async (input_reference, expected) => {
    await create({ input_reference }).callApi(prompt);
    expect(request().headers.get('content-type')).toBe('application/json');
    expect(await request().json()).toMatchObject({ input_reference: expected });
  });

  it('reads a local reference frame and submits its bytes with the image MIME type', async () => {
    const file = path.join(dir, 'frame.webp');
    const video = create({ input_reference: `FILE://${file}` });
    expect((await video.callApi(prompt)).error).toBe(`Input reference file not found: ${file}`);
    expect(http).not.toHaveBeenCalled();
    await writeFile(file, Buffer.from([0, 1, 2]));
    await video.callApi(prompt);
    expect(await request().json()).toMatchObject({
      input_reference: { image_url: 'data:image/webp;base64,AAEC' },
    });
  });

  it.each([
    ['thumbnail', 'spritesheet'],
    ['spritesheet', 'thumbnail'],
  ] as const)('skips only the disabled %s', async (disabled, enabled) => {
    const result = await create({ [`download_${disabled}`]: false }).callApi(prompt);
    expect(endpoints()).not.toContainEqual(expect.stringContaining(`variant=${disabled}`));
    expect(result.video?.[disabled]).toBeUndefined();
    expect((await content(result.video![enabled]!)).data).toEqual(Buffer.from(`${enabled}-1`));
  });

  it('does not replace a cached generation with a remix of the same prompt', async () => {
    const video = create();
    const original = await video.callApi(prompt);
    const remix = await create({ remix_video_id: 'source' }).callApi(prompt);
    expect(remix.cached).toBe(false);
    expect((await content(remix.video!.url!)).data).toEqual(Buffer.from('video-2'));
    expect(await readdir(mappings())).toHaveLength(1);

    resetMediaStorage();
    http.mockClear();
    const replay = await video.callApi(prompt);
    expect(replay.cached).toBe(true);
    expect((await content(replay.video!.url!)).data).toEqual(Buffer.from('video-1'));
    expect(replay.video).toMatchObject({
      thumbnail: original.video!.thumbnail,
      spritesheet: original.video!.spritesheet,
    });
    expect(http).not.toHaveBeenCalled();
  });

  it('remixes even with a matching cached generation and uses the completed job for billing', async () => {
    const headers = { 'OpenAI-Project': 'project-a' };
    await create({ headers }).callApi(prompt);
    http.mockClear();
    vi.useFakeTimers();
    const firstPoll = createDeferred<void>();
    http
      .mockResolvedValueOnce(queued())
      .mockImplementationOnce(async () => {
        firstPoll.resolve();
        return Response.json({ status: 'in_progress' });
      })
      .mockResolvedValueOnce(
        Response.json({
          status: 'completed',
          model: 'sora-2-pro',
          size: '1920x1080',
          seconds: '20',
        }),
      );
    const pending = create({
      remix_video_id: 'old/clip',
      poll_interval_ms: 1000,
      headers,
      input_reference: { file_id: 'unused' },
      characters: [{ id: '' }],
    }).callApi(prompt);
    await firstPoll.promise;
    await vi.advanceTimersByTimeAsync(999);
    expect(http).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.mock.calls.length).toBeGreaterThan(2);
    const result = await pending;
    const base = 'https://gateway.example/v1/videos';
    expect(endpoints().slice(0, 3)).toEqual([
      base + '/old%2Fclip/remix',
      base + '/job%2F1',
      base + '/job%2F1',
    ]);
    expect(await request().json()).toEqual({ prompt });
    expect(result).toMatchObject({
      cached: false,
      cost: 14,
      video: { model: 'sora-2-pro', size: '1920x1080', duration: 20 },
      metadata: { model: 'sora-2-pro', size: '1920x1080', seconds: 20 },
    });
  });
});

describe('Sora tariffs and options', () => {
  it.each([
    ['sora-2', '720x1280', 4, 0.4],
    ['sora-2-2025-10-06', '1280x720', 8, 0.8],
    ['sora-2-2025-12-08', '1280x720', 8, 0.8],
    ['sora-2-pro', '1280x720', 8, 2.4],
    ['sora-2-pro-2025-10-06', '720x1280', 8, 2.4],
    ['sora-2-pro', '1024x1792', 8, 4],
    ['sora-2-pro-2025-10-06', '1080x1920', 8, 5.6],
    ['sora-2-pro', '1080x1920', 16, 11.2],
  ] as const)('bills %s at %s for %i seconds', async (model, size, seconds, cost) => {
    const result = await create({ model, size, seconds }).callApi(prompt);
    expect(result).toMatchObject({ cost, video: { model, size, duration: seconds } });
    expect(await multipart()).toMatchObject({ model, size, seconds: String(seconds) });
  });

  it('excludes zero from the supported durations', () => {
    expect(validateVideoSeconds(0 as 4).valid).toBe(false);
  });

  it.each([
    [{ size: '1792x1024' }, 'for sora-2'],
    [{ size: '1024x1792' }, 'for sora-2'],
    [{ size: '1080x1920' }, 'for sora-2'],
    [{ size: '1920x1080' }, 'for sora-2'],
    [{ size: '1920x1079' }, '1920x1079'],
    [{ seconds: 5 }, '4, 8, 12, 16, 20'],
    [{ characters: [...characters, { id: 'dog' }] }, 'at most two'],
    [{ characters: [{ id: ' ' }] }, 'non-empty IDs'],
    [{ input_reference: { image_url: 'frame', file_id: 'ref' } }, 'exactly one'],
    [{ input_reference: { file_id: ' ' } }, 'exactly one'],
  ])('rejects %j before creating a job', async (options, detail) => {
    expect((await create(options as OpenAiVideoOptions).callApi(prompt)).error).toContain(detail);
    expect(http).not.toHaveBeenCalled();
  });

  it.each(['https://api.openai.com/v1', 'https://eu.api.openai.com/v1'])(
    'rejects the retired Videos API on %s even for an unknown model',
    async (apiBaseUrl) => {
      const provider = new OpenAiVideoProvider('custom-model', { config: { apiBaseUrl } });
      await expect(provider.callApi(prompt)).rejects.toThrow('retired the Videos API');
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('names the required default or custom credential', async () => {
    await expect(new OpenAiVideoProvider('sora-2').callApi(prompt)).rejects.toThrow(
      'OPENAI_API_KEY',
    );
    const provider = new OpenAiVideoProvider('sora-2', {
      id: 'custom',
      config: { apiKeyEnvar: 'CUSTOM_VIDEO_API_KEY' },
    });
    expect(provider.id()).toBe('custom');
    await expect(provider.callApi(prompt)).rejects.toThrow('CUSTOM_VIDEO_API_KEY');
    expect(http).not.toHaveBeenCalled();
  });
});

describe('Sora job failures', () => {
  it('reports rejected creation and stops before polling', async () => {
    http.mockResolvedValueOnce(
      Response.json({ error: { message: 'Invalid prompt' } }, { status: 400 }),
    );
    expect((await create().callApi(prompt)).error).toBe('API error 400: Invalid prompt');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('stops on a failed job and preserves its diagnostic', async () => {
    http
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(
        Response.json({ status: 'failed', error: { message: 'Policy violation' } }),
      );
    expect((await create().callApi(prompt)).error).toBe('Policy violation');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('waits between polls and gives up at the configured deadline', async () => {
    vi.useFakeTimers();
    http.mockImplementation(async () => queued());
    const settled = vi.fn();
    create({ characters, poll_interval_ms: 500, max_poll_time_ms: 1000 })
      .callApi(prompt)
      .then(settled);
    await vi.advanceTimersByTimeAsync(499);
    expect(http).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('timed out after 1 seconds') }),
    );
    expect(http).toHaveBeenCalledTimes(3);
  });

  it.each([500, 429])('reports HTTP %i during video download', async (status) => {
    http
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(complete())
      .mockResolvedValueOnce(new Response(null, { status }));
    const result = await create().callApi(prompt);
    expect(result.error).toContain('Failed to download video: HTTP ' + status);
    expect(isProviderResponseRateLimited(result, undefined)).toBe(status === 429);
  });

  it('returns the stored video when both preview downloads fail', async () => {
    const missing = () => new Response(null, { status: 404 });
    http
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(complete())
      .mockResolvedValueOnce(new Response('clip'))
      .mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(missing());
    const result = await create().callApi(prompt);
    expect((await content(result.video!.url!)).data).toEqual(Buffer.from('clip'));
    expect(result.video?.thumbnail).toBeUndefined();
    expect(result.video?.spritesheet).toBeUndefined();
  });
});

describe('persistent Sora cache', () => {
  it('generates a fresh video without replacing the cached clip when caching is disabled', async () => {
    const video = create();
    const original = await video.callApi(prompt);
    const fresh = await withCacheEnabled(false, () => video.callApi(prompt));
    expect(fresh.cached).toBe(false);
    expect((await content(fresh.video!.url!)).data).toEqual(Buffer.from('video-2'));
    expect(await video.callApi(prompt)).toMatchObject({ cached: true, output: original.output });
  });

  const project = { 'OpenAI-Project': 'project-a' };
  const frame = { file_id: 'frame-1' };
  const input = { headers: project, input_reference: frame };

  it.each(['thumbnail', 'spritesheet'] as const)(
    'replays real assets after restart without the deleted %s and regenerates a missing clip',
    async (missing) => {
      const video = create();
      const { storageRef, url, thumbnail, spritesheet } = (await video.callApi(prompt)).video!;
      resetMediaStorage();
      http.mockClear();
      const hit = await video.callApi(prompt);
      expect(hit).toMatchObject({
        cached: true,
        cost: 0,
        latencyMs: 0,
        video: { model: 'sora-2', format: 'mp4', storageRef, url, thumbnail, spritesheet },
      });
      expect(await retrieveMedia(hit.video!.storageRef!.key!)).toEqual(Buffer.from('video-1'));
      const previews = { thumbnail, spritesheet };
      await getMediaStorage().delete(previews[missing]!.slice('storageRef:'.length));
      const hitAfterRemoval = (await video.callApi(prompt)).video!;
      const other = missing === 'thumbnail' ? 'spritesheet' : 'thumbnail';
      expect(hitAfterRemoval[missing]).toBeUndefined();
      expect(hitAfterRemoval[other]).toBe(previews[other]);
      await getMediaStorage().delete(previews[other]!.slice('storageRef:'.length));
      const stale = (await video.callApi(prompt)).video!;
      expect(stale.url).toBe(url);
      expect(stale.thumbnail).toBeUndefined();
      expect(stale.spritesheet).toBeUndefined();
      expect(http).not.toHaveBeenCalled();
      await getMediaStorage().delete(storageRef!.key!);
      const regenerated = await video.callApi(prompt);
      expect(regenerated.cached).toBe(false);
      expect((await content(regenerated.video!.url!)).data).toEqual(Buffer.from('video-2'));
    },
  );

  // Filename captured by running the Sora provider and cache helper from #10125 and #9792.
  const historicMapping = () => path.join(mappings(), '7b5220f11a0e.json');

  it('reads a preexisting mapping only in its original project on a public gateway', async () => {
    await mkdir(mappings(), { recursive: true });
    await writeFile(path.join(dir, 'media/video/old.mp4'), 'historic clip');
    await writeFile(
      historicMapping(),
      '{"videoKey":"video/old.mp4","createdAt":"2026-08-31T00:00:00.000Z"}',
    );
    const other = await create({ ...input, headers: { 'OpenAI-Project': 'project-b' } }).callApi(
      prompt,
    );
    expect(other.cached).toBe(false);
    http.mockClear();
    const hit = await create({
      input_reference: frame,
      headers: { 'openai-project': 'project-a' },
    }).callApi(prompt);
    expect(hit).toMatchObject({ cached: true, metadata: { cacheKey: '7b5220f11a0e' } });
    expect(await retrieveMedia(hit.video!.storageRef!.key!)).toEqual(Buffer.from('historic clip'));
    expect(http).not.toHaveBeenCalled();
  });

  it('replays an older thumbnail and serves its clip if the mapping changes during lookup', async () => {
    const video = create(input);
    const mapping = historicMapping();
    const legacy =
      '{"videoKey":"video/abc.mp4","thumbnailKey":"video/abc.webp","createdAt":"2026-04-28T00:00:00.000Z"}';
    await mkdir(mappings(), { recursive: true });
    await writeFile(path.join(dir, 'media/video/abc.mp4'), 'older clip');
    await writeFile(path.join(dir, 'media/video/abc.webp'), 'older cover');
    await writeFile(mapping, legacy);
    const older = await video.callApi(prompt);
    expect(older.video).toMatchObject({
      url: 'storageRef:video/abc.mp4',
      thumbnail: 'storageRef:video/abc.webp',
    });
    expect(older.video?.spritesheet).toBeUndefined();
    expect((await content(older.video!.url!)).data).toEqual(Buffer.from('older clip'));
    expect((await content(older.video!.thumbnail!)).data).toEqual(Buffer.from('older cover'));
    const storage = getMediaStorage();
    const exists = storage.exists.bind(storage);

    const both = { ...JSON.parse(legacy), spritesheetKey: 'video/abc.jpg' };
    await writeFile(path.join(dir, 'media/video/abc.jpg'), 'older sprite');
    const replacement = {
      videoKey: 'video/new.mp4',
      thumbnailKey: 'video/new.webp',
      spritesheetKey: 'video/new.jpg',
    };
    for (const change of [
      () => unlink(mapping),
      () => writeFile(mapping, '{'),
      () => writeFile(mapping, JSON.stringify(replacement)),
    ]) {
      await writeFile(mapping, JSON.stringify(both));
      vi.spyOn(storage, 'exists').mockImplementationOnce(async (key) => {
        await change();
        return exists(key);
      });
      const hit = await video.callApi(prompt);
      expect(hit.cached).toBe(true);
      expect(hit.video).toMatchObject({
        url: 'storageRef:video/abc.mp4',
        thumbnail: 'storageRef:video/abc.webp',
        spritesheet: 'storageRef:video/abc.jpg',
      });
    }
    expect(http).not.toHaveBeenCalled();
  });

  it.each(['{', '{}'])('regenerates the clip for an invalid mapping %j', async (json) => {
    await mkdir(mappings(), { recursive: true });
    await writeFile(historicMapping(), json);
    const fresh = await create(input).callApi(prompt);
    expect(fresh.cached).toBe(false);
    expect((await content(fresh.video!.url!)).data).toEqual(Buffer.from('video-1'));
  });

  it('separates distinct generation parameters and canonicalizes equivalent reference forms', async () => {
    const image = 'data:image/png;base64,AA==';
    const generate = (options: OpenAiVideoOptions, text = prompt) =>
      create({
        headers: project,
        download_thumbnail: false,
        download_spritesheet: false,
        ...options,
      }).callApi(text);
    const first = await generate({ input_reference: image });
    const requests: OpenAiVideoOptions[] = [
      {},
      { model: 'sora-2-pro' },
      { size: '720x1280' },
      { seconds: 4 },
      { characters: [{ id: 'bird' }] },
      { characters: [{ id: 'cat' }] },
      { input_reference: frame },
      { input_reference: { file_id: 'frame-2' } },
      { input_reference: 'data:image/png;base64,AQ==' },
      { input_reference: 'HTTPS://example.com/start.png' },
      { input_reference: 'https://example.com/other.png' },
    ];
    for (const options of requests) {
      expect((await generate(options)).cached, JSON.stringify(options)).toBe(false);
    }
    expect((await generate({ input_reference: 'https://example.com/start.png' })).cached).toBe(
      true,
    );
    expect((await generate({}, 'other prompt')).cached).toBe(false);
    const replay = await generate({ input_reference: { image_url: image } });
    expect(replay.cached).toBe(true);
    expect(replay.video!.url).toBe(first.video!.url);
    expect((await generate({ characters: [{ id: 'bird' }] })).cached).toBe(true);
  });

  it('isolates public gateways and bypasses an existing tenant cache on per-prompt authentication', async () => {
    const config = {
      apiKeyRequired: false,
      apiKey: undefined,
      apiBaseUrl: 'https://gateway.example/v1',
      headers: project,
    };
    const gateway = create(config);
    const publicClip = await gateway.callApi(prompt);
    expect(
      (await create({ ...config, apiBaseUrl: 'https://other.example/v1' }).callApi(prompt)).cached,
    ).toBe(false);
    const privateClip = (authorization: string) =>
      gateway.callApi(prompt, {
        prompt: { raw: prompt, label: 'bird', config: { headers: { ...project, authorization } } },
        vars: {},
      });
    const alice = await privateClip('Bearer alice');
    const bob = await privateClip('Bearer bob');
    expect(alice.cached).toBe(false);
    expect(bob.cached).toBe(false);
    expect(bob.metadata?.cacheKey).not.toBe(alice.metadata?.cacheKey);
    expect(await readdir(mappings())).toHaveLength(2);
    expect((await gateway.callApi(prompt)).video?.url).toBe(publicClip.video!.url);
  });

  const key = 'sk-proj-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature';
  const signed = 'https://assets.example/start.png?signature=private-reference';
  const source = 'https://files.example/storyboard?access_token=tenant-a';
  const gateway = 'https://gateway.example/v1';
  const unsafe: [string, OpenAiVideoOptions, string?][] = [
    [key, {}, `Render this API key: ${key}`],
    [source, {}, `Render this source: ${source}`],
    [signed, { input_reference: { image_url: signed }, headers: project }],
    [frame.file_id, { input_reference: frame }],
    [frame.file_id, { input_reference: frame, headers: { 'X-Tenant-Token': 'secret' } }],
    ['private-id', { characters: [{ id: 'private-id' }] }],
    [key, { headers: { 'X-Tenant-Id': key } }],
    [gateway, { apiBaseUrl: gateway, apiKey: 'private-key', headers: project }],
    [key, { apiKeyRequired: false, apiKey: undefined, apiBaseUrl: `${gateway}/${key}` }],
    [
      'private-token',
      { apiKeyRequired: false, apiKey: undefined, apiBaseUrl: `${gateway}?api_key=private-token` },
    ],
  ];
  for (const credential of ['Bearer short-lived-token', 'Basic dXNlcjpwdw==', jwt]) {
    unsafe.push([credential, { headers: { ...project, 'X-Route': credential } }]);
  }
  for (const credential of [
    key,
    'bearer-aaaaaaaa',
    '2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
    'token_2e163f4d28e24f84b6d205e13058d6aa',
    jwt,
  ]) {
    unsafe.push([
      credential,
      { input_reference: `https://assets.example/private/${credential}/frame.png` },
    ]);
  }
  for (const url of [
    'https://alice:password-one@assets.example/start.png',
    'https://assets.example/start.png?tenant_token=tenantA-secret',
    'https://assets.example/start.png?access_token=secret-one',
    'https://bucket.example/start.png?X-Amz-Credential=first&X-Amz-Signature=secret-one&version=1',
    'https://cdn.example.com/start.png?Policy=policy-one&Signature=signature-one&Key-Pair-Id=key-one',
    'https://account.blob.core.windows.net/container/start.png?sv=2024-11-04&st=2026-07-15T00%3A00Z&se=2026-07-15T01%3A00Z&sr=b&sp=r&spr=https&sip=10.0.0.1&saoid=owner-one&scid=correlation-one&sig=one',
    'http://[bad?sig=secret',
  ]) {
    unsafe.push([url, { input_reference: url }]);
  }
  it.each(unsafe)(
    'excludes %s in %j from the persistent identity',
    async (secret, config, text = prompt) => {
      const hash = vi.spyOn(videoUtils, 'generateVideoCacheKey');
      const lookup = vi.spyOn(videoUtils, 'checkVideoCache');
      await mkdir(mappings(), { recursive: true });
      const result = await create({
        download_thumbnail: false,
        download_spritesheet: false,
        ...config,
      }).callApi(text);
      expect(result.cached).toBe(false);
      expect(JSON.stringify(hash.mock.calls)).not.toContain(secret);
      expect(lookup).not.toHaveBeenCalled();
      expect(await readdir(mappings())).toEqual([]);
    },
  );
});
