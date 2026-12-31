import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AzureVideoProvider,
  validateAzureVideoDimensions,
  validateAzureVideoDuration,
} from '../../../src/providers/azure/video';
import { generateVideoCacheKey } from '../../../src/providers/video';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { getMediaStorage, resetMediaStorage } from '../../../src/storage';
import * as configDirectory from '../../../src/util/config/manage';
import * as transport from '../../../src/util/fetch/index';
import { createDeferred, createTempDir, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { AzureVideoOptions } from '../../../src/providers/azure/types';

const http = mockHttp('AZURE_');
let dir: string;
beforeEach(() => {
  dir = createTempDir();
  vi.spyOn(configDirectory, 'getConfigDirectoryPath').mockReturnValue(dir);
  vi.stubEnv('PROMPTFOO_MEDIA_PATH', undefined);
  resetMediaStorage();
});
afterEach(() => {
  vi.useRealTimers();
  resetMediaStorage();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(dir);
});
const provider = (config: AzureVideoOptions = {}, id?: string) =>
  new AzureVideoProvider('studio', {
    config: { apiHost: 'video.example', apiKey: 'key', ...config },
    id,
  });
const inpaint = [{ frame_index: 0, type: 'image' as const, file_name: 'sky.png' }];
const root = 'https://video.example/openai/v1/video/generations';
const create = () => http.mockResolvedValueOnce(Response.json({ id: 'job-123', status: 'queued' }));
const complete = () =>
  http.mockResolvedValueOnce(
    Response.json({ status: 'succeeded', generations: [{ id: 'render-42' }] }),
  );
const download = (content: string) => http.mockResolvedValueOnce(new Response(content));

describe('Azure video generation', () => {
  it('creates, polls, downloads, and replays the stored generation', async () => {
    vi.useFakeTimers();
    const firstPoll = createDeferred<void>();
    create();
    http.mockImplementationOnce(async () => {
      firstPoll.resolve();
      return Response.json({ status: 'running' });
    });
    complete();
    download('video bytes');
    const p = provider({ poll_interval_ms: 1000 });
    expect(p.id()).toBe('azure:video:studio');
    const pending = p.callApi('Clouds');
    await firstPoll.promise;
    await vi.advanceTimersByTimeAsync(999);
    expect(http).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(4);
    const result = await pending;
    expect(result).toMatchObject({
      cached: false,
      cost: 0.5,
      video: { id: 'render-42', format: 'mp4', size: '1280x720', duration: 5, model: 'studio' },
      metadata: {
        provider: 'azure',
        jobId: 'job-123',
        generationId: 'render-42',
        deploymentName: 'studio',
      },
    });
    const key = result.video!.storageRef!.key!;
    expect(result.video!.url).toBe('storageRef:' + key);
    expect(result.output).toBe(`[Video: Clouds](storageRef:${key})`);
    expect(await getMediaStorage().retrieveWithMetadata!(key)).toEqual({
      data: Buffer.from('video bytes'),
      contentType: 'video/mp4',
    });
    const openAiKey = generateVideoCacheKey({
      provider: 'openai',
      model: 'studio',
      size: '1280x720',
      seconds: 5,
      prompt: 'Clouds',
    });
    expect(result.metadata!.cacheKey).not.toBe(openAiKey);
    resetMediaStorage();
    expect(await provider().callApi('Clouds')).toMatchObject({
      cached: true,
      cost: 0,
      latencyMs: 0,
      output: result.output,
      video: { storageRef: { key } },
    });
    const poll = root + '/jobs/job-123?api-version=preview';
    expect(http.mock.calls.map(([req]) => [req.method, req.url])).toEqual([
      ['POST', root + '/jobs?api-version=preview'],
      ['GET', poll],
      ['GET', poll],
      ['GET', root + '/render-42/content/video?api-version=preview'],
    ]);
    expect(await http.mock.calls[0][0].json()).toEqual({
      model: 'studio',
      prompt: 'Clouds',
      width: 1280,
      height: 720,
      n_seconds: 5,
      n_variants: 1,
    });
    for (const [req] of http.mock.calls) {
      expect(req.headers.get('api-key')).toBe('key');
    }
  });

  it('sends custom job options and starts a separate job when the prompt changes', async () => {
    const p = provider(
      {
        apiVersion: 'custom',
        width: 1920,
        height: 1080,
        n_seconds: 20,
        n_variants: 2,
        inpaint_items: inpaint,
      },
      'movie',
    );
    expect(p.id()).toBe('movie');
    for (const prompt of ['Clouds', 'Sun']) {
      create();
      complete();
      download(prompt);
      const result = await p.callApi(prompt);
      expect(result).toMatchObject({
        cached: false,
        cost: 2,
        video: { size: '1920x1080', duration: 20 },
      });
    }
    expect(await http.mock.calls[3][0].json()).toEqual({
      model: 'studio',
      prompt: 'Sun',
      width: 1920,
      height: 1080,
      n_seconds: 20,
      n_variants: 2,
      inpaint_items: inpaint,
    });
    for (const [req] of http.mock.calls) {
      expect(new URL(req.url).searchParams.get('api-version')).toBe('custom');
    }
  });

  it('keeps prompt-level API version and headers through polling and download', async () => {
    const p = provider({ apiVersion: 'default', headers: { 'X-Route': 'default' } });
    create();
    complete();
    download('video bytes');

    const result = await p.callApi('Clouds', {
      prompt: {
        raw: 'Clouds',
        label: 'Clouds',
        config: { apiVersion: 'override', headers: { 'X-Route': 'studio', 'Api-Key': 'override' } },
      },
      vars: {},
    });

    expect(result.video?.id).toBe('render-42');
    expect(http).toHaveBeenCalledTimes(3);
    for (const [request] of http.mock.calls) {
      expect(new URL(request.url).searchParams.get('api-version')).toBe('override');
      expect(request.headers.get('X-Route')).toBe('studio');
      expect(request.headers.get('api-key')).toBe('override');
    }
  });

  it.each([
    ['managed', {}, ['Bearer 1', 'Bearer 2', 'Bearer 3']],
    [
      'overridden',
      { authorization: 'Bearer explicit' },
      ['Bearer explicit', 'Bearer explicit', 'Bearer explicit'],
    ],
  ] as const)(
    'uses current %s Entra credentials through download',
    async (_, headers, expected) => {
      vi.useFakeTimers();
      const minute = 60_000;
      let issued = 0;
      const getToken = vi.fn(async () => ({
        token: String(++issued),
        expiresOnTimestamp: Date.now() + 6 * minute,
      }));
      vi.spyOn(AzureVideoProvider.prototype, 'getAzureTokenCredential').mockResolvedValue({
        getToken,
      });
      http.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + minute);
        return Response.json({ id: 'job-123', status: 'queued' });
      });
      http.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 6 * minute);
        return Response.json({ status: 'succeeded', generations: [{ id: 'render-42' }] });
      });
      download('clip');

      const result = await provider({ apiKey: undefined, headers }).callApi('Clouds');
      expect(result.video?.id).toBe('render-42');
      expect(http.mock.calls.map(([req]) => req.headers.get('authorization'))).toEqual(expected);
      expect(getToken).toHaveBeenCalledTimes('authorization' in headers ? 1 : 3);
    },
  );

  it('keeps gateway credentials on the Azure origin when a download redirects', async () => {
    vi.mocked(globalThis.fetch).mockRestore();
    const agent = new MockAgent();
    agent.disableNetConnect();
    try {
      const fetch = transport.fetchWithProxy;
      vi.spyOn(transport, 'fetchWithProxy').mockImplementation((url, options) => {
        const request = { ...options, dispatcher: agent };
        return fetch(url, request);
      });
      const gateway = agent.get('https://video.example');
      gateway.intercept({ path: /jobs\?/, method: 'POST' }).reply(200, { id: 'job' });
      gateway.intercept({ path: /jobs\/job/ }).reply(200, {
        status: 'succeeded',
        generations: [{ id: 'render' }],
      });
      gateway.intercept({ path: /content\/video/ }).reply(307, '', {
        headers: { location: '/next' },
      });
      gateway.intercept({ path: '/next', headers: { 'x-route': 'private' } }).reply(307, '', {
        headers: { location: 'https://external.example/clip' },
      });
      const result = await provider({ headers: { 'x-route': 'private' } }).callApi('Clouds');
      expect(result.error).toContain('redirect to a different origin');
      agent.assertNoPendingInterceptors();
    } finally {
      await agent.close();
    }
  });

  it.each<[string, AzureVideoOptions, AzureVideoOptions]>([
    ['the endpoint', { apiHost: 'other.example' }, {}],
    ['the gateway account', { apiKey: 'other-account' }, {}],
    ['the API version', {}, { apiVersion: '2025-04-01-preview' }],
    ['the prompt route', {}, { headers: { 'X-Route': 'other' } }],
    ['the prompt credentials', {}, { headers: { 'api-key': 'other-account' } }],
    ['the variant count', {}, { n_variants: 2 }],
  ])('isolates cached clips when changing %s', async (_, config, override) => {
    for (const content of ['original', 'other']) {
      create();
      complete();
      download(content);
    }
    const original = await provider().callApi('Clouds');
    const other = await provider(config).callApi('Clouds', {
      prompt: { raw: 'Clouds', label: 'Clouds', config: override },
      vars: {},
    });
    expect(other.cached).toBe(false);
    expect(other.output).not.toBe(original.output);
    expect(await provider().callApi('Clouds')).toMatchObject({
      cached: true,
      output: original.output,
    });
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('reuses equivalent effective headers across prompt and provider settings', async () => {
    create();
    complete();
    download('clip');
    const original = await provider({ headers: { 'X-Route': 'A', 'X-Org': 'B' } }).callApi(
      'Clouds',
    );
    const replay = await provider().callApi('Clouds', {
      prompt: {
        raw: 'Clouds',
        label: 'Clouds',
        config: { headers: { 'x-org': 'B', 'x-route': 'A' }, apiVersion: 'preview' },
      },
      vars: {},
    });
    expect(replay).toMatchObject({ cached: true, output: original.output });
    expect(http).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['studio.openai.azure.com', true],
    ['studio.openai.azure.com.gateway.example', false],
    ['studio.openai.azure.com/proxy', false],
  ] as const)('scopes resource key rotation for %s', async (apiHost, reusable) => {
    for (const content of ['original', 'other']) {
      create();
      complete();
      download(content);
    }
    const original = await provider({ apiHost }).callApi('Clouds');
    const rotated = await provider({ apiHost, apiKey: 'rotated' }).callApi('Clouds');
    expect(rotated.cached).toBe(reusable);
    expect(rotated.output === original.output).toBe(reusable);
    expect(http).toHaveBeenCalledTimes(reusable ? 3 : 6);
  });

  it('regenerates when the contents of an inpaint filename may have changed', async () => {
    const video = provider({ inpaint_items: inpaint });
    for (const content of ['original', 'replacement']) {
      create();
      complete();
      download(content);
      const result = await video.callApi('Clouds');
      expect(result.cached).toBe(false);
      const stored = await getMediaStorage().retrieveWithMetadata!(result.video!.storageRef!.key!);
      expect(stored.data.toString()).toBe(content);
    }
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('supports the Azure sizes and durations', () => {
    for (const [width, height] of [
      [480, 480],
      [854, 480],
      [720, 720],
      [1280, 720],
      [1080, 1080],
      [1920, 1080],
    ]) {
      expect(validateAzureVideoDimensions(width, height).valid, `${width}x${height}`).toBe(true);
    }
    for (const duration of [5, 10, 15, 20] as const) {
      expect(validateAzureVideoDuration(duration).valid).toBe(true);
    }
  });

  it('rejects invalid dimensions, duration or endpoint before starting a job', async () => {
    expect((await provider({ width: 100 }).callApi('Clouds')).error).toMatch(/100x720.*1280x720/);
    // @ts-expect-error invalid duration from untyped configuration
    expect((await provider({ n_seconds: 8 }).callApi('Clouds')).error).toMatch(/video duration/);
    await expect(provider({ apiHost: undefined }).callApi('Clouds')).rejects.toThrow(
      'Azure API base URL',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('reports the job creation diagnostic', async () => {
    http.mockResolvedValueOnce(
      Response.json({ error: { message: 'invalid model' } }, { status: 400 }),
    );
    expect((await provider().callApi('Clouds')).error).toContain('400: invalid model');
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    [{ status: 'failed', failure_reason: 'blocked' }, 'blocked'],
    [{ status: 'succeeded', generations: [] }, 'No video generations returned'],
  ] as const)('stops without downloading after status %j', async (job, error) => {
    create();
    http.mockResolvedValueOnce(Response.json(job));
    expect((await provider().callApi('Clouds')).error).toContain(error);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([404, 429])(
    'reports HTTP %i during video download and retries the job',
    async (status) => {
      create();
      complete();
      http.mockResolvedValueOnce(new Response(null, { status, statusText: '' }));
      const p = provider();
      const result = await p.callApi('Clouds');
      expect(result.error).toContain('Failed to download video: HTTP ' + status);
      expect(isProviderResponseRateLimited(result, undefined)).toBe(status === 429);
      create();
      complete();
      download('available');
      expect(await p.callApi('Clouds')).toMatchObject({
        cached: false,
        video: { id: 'render-42' },
      });
    },
  );
});
