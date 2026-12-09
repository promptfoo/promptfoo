import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeBlob } from '../../../src/blobs';
import { LumaRayVideoProvider } from '../../../src/providers/bedrock/luma-ray';
import { NovaReelVideoProvider } from '../../../src/providers/bedrock/nova-reel';
import { createDeferred, mockProcessEnv } from '../../util/utils';

import type { LumaRayVideoOptions, NovaReelVideoOptions } from '../../../src/providers/bedrock';

vi.mock('../../../src/blobs', () => ({ storeBlob: vi.fn() }));

const destination = 's3://video-bucket/requests';
const invocationArn = 'arn:aws:bedrock:us-east-1:123456789012:async-invoke/job123';
const completed = {
  status: 'Completed',
  outputDataConfig: { s3OutputDataConfig: { s3Uri: 's3://video-bucket/requests/job123' } },
};
const outputUrl = 's3://video-bucket/requests/job123/output.mp4';
const bytes = Buffer.from([0, 255, 128, 7]);
const ref = {
  uri: 'promptfoo://blob/abcd',
  hash: 'abcd',
  mimeType: 'video/mp4',
  sizeBytes: 4,
  provider: 'filesystem',
};
const send = vi.fn<NodeHttpHandler['handle']>();

function reply(body: object, statusCode = 200) {
  return {
    response: {
      statusCode,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(body)),
    },
  };
}

function start(...statuses: object[]) {
  send.mockResolvedValueOnce(reply({ invocationArn }));
  for (const status of statuses) {
    send.mockResolvedValueOnce(reply(status));
  }
}

const requestBody = () => JSON.parse(String(send.mock.calls[0][0].body));

let restoreEnv: () => void;
beforeEach(() => {
  vi.resetAllMocks();
  restoreEnv = mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'local-key',
      AWS_SECRET_ACCESS_KEY: 'local-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
    },
    { clearPrefixes: ['AWS_'] },
  );
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
  vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(send);
});

afterEach(() => {
  restoreEnv();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  { model: 'luma.ray-v2:0', VideoProvider: LumaRayVideoProvider },
  { model: 'amazon.nova-reel-v1:1', VideoProvider: NovaReelVideoProvider },
])('$model async video', ({ model, VideoProvider }) => {
  const config = { s3OutputUri: destination, pollIntervalMs: 10 };
  const thirdPollMs = 2 * config.pollIntervalMs;

  function startPolling() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setTimerTickMode('nextTimerAsync');
    start({ status: 'InProgress' }, { status: 'InProgress' }, completed);
  }

  it('identifies the default video target or honors the configured ID', () => {
    expect(new VideoProvider().id()).toBe(`bedrock:video:${model}`);
    expect(new VideoProvider(model, { id: 'my-video' }).id()).toBe('my-video');
  });

  it.each([
    [undefined, 'Sunset', 'requires s3OutputUri'],
    [{ s3OutputUri: 'https://video-bucket' }, 'Sunset', 'Must start with s3://'],
    [config, '  ', 'Prompt is required'],
  ] as const)('rejects %j / %j before submitting a job', async (config, prompt, message) => {
    const provider = new VideoProvider(model, { config });
    expect((await provider.callApi(prompt)).error).toContain(message);
    expect(send).not.toHaveBeenCalled();
  });

  it('polls the submitted job and stores its video under the correct eval row', async () => {
    startPolling();
    send.mockResolvedValueOnce({
      response: { statusCode: 200, headers: {}, body: Readable.from([bytes]) },
    });
    vi.mocked(storeBlob).mockResolvedValueOnce({ ref, deduplicated: false });

    const provider = new VideoProvider('custom-model', {
      config: { ...config, maxPollTimeMs: thirdPollMs + 1 },
    });
    const result = await provider.callApi('Sunset', {
      prompt: { raw: 'Sunset', label: 'sunset' },
      vars: {},
      evaluationId: 'eval-1',
      testIdx: 5,
      promptIdx: 9,
    });

    const poll = ['GET', `/async-invoke/${invocationArn}`];
    expect(send.mock.calls.map(([req]) => [req.method, decodeURIComponent(req.path)])).toEqual([
      ['POST', '/async-invoke'],
      poll,
      poll,
      poll,
      ['GET', '/requests/job123/output.mp4'],
    ]);
    expect(send.mock.calls[4][0].hostname).toMatch(/^video-bucket\.s3\./);
    expect(requestBody()).toMatchObject({
      modelId: 'custom-model',
      outputDataConfig: { s3OutputDataConfig: { s3Uri: destination } },
    });
    expect(storeBlob).toHaveBeenCalledExactlyOnceWith(bytes, 'video/mp4', {
      evalId: 'eval-1',
      testIdx: 5,
      promptIdx: 9,
      kind: 'video',
      location: 'response.video',
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[Video: Sunset](promptfoo://blob/abcd)');
    expect(result.video).toMatchObject({ blobRef: ref, format: 'mp4', model: 'custom-model' });
  });

  it('uses the completed S3 location without downloading when opted out', async () => {
    start(completed);
    const provider = new VideoProvider(model, { config: { ...config, downloadFromS3: false } });
    const result = await provider.callApi('Sunset');
    expect(result.error).toBeUndefined();
    expect(result.video?.url).toBe(outputUrl);
    expect(result.video?.blobRef).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps the S3 link available after a denied download', async () => {
    start(completed);
    send.mockRejectedValueOnce(new Error('S3 access denied'));
    const result = await new VideoProvider(model, { config }).callApi('Sunset');
    expect(send.mock.calls[2][0].path).toBe('/requests/job123/output.mp4');
    expect(result.error).toBeUndefined();
    expect(result.video?.url).toBe(outputUrl);
    expect(result.video?.blobRef).toBeUndefined();
    expect(storeBlob).not.toHaveBeenCalled();
  });

  it('returns the service error when submission fails', async () => {
    send.mockResolvedValueOnce(reply({ message: 'Access denied' }, 403));
    const result = await new VideoProvider(model, { config }).callApi('Sunset');
    expect(result.error).toContain('Failed to start video generation: Access denied');
  });

  it.each([
    [
      { status: 'Failed', failureMessage: 'Content policy' },
      'Video generation failed: Content policy',
    ],
    [{ status: 'Completed' }, 'No output location'],
  ] as const)('reports an unusable terminal status %j', async (status, message) => {
    start(status);
    const result = await new VideoProvider(model, { config }).callApi('Sunset');
    expect(result.error).toContain(message);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending credential lookup before starting a video job', async () => {
    const provider = new VideoProvider(model, { config });
    const pending = createDeferred<void>();
    vi.spyOn(provider, 'getCredentials').mockImplementation(() => {
      pending.resolve(undefined);
      return new Promise<never>(() => {});
    });
    const controller = new AbortController();
    const call = provider.callApi('Sunset', undefined, { abortSignal: controller.signal });
    await pending.promise;
    controller.abort(new Error('cancelled credentials'));
    await expect(call).rejects.toThrow('cancelled credentials');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['polling', 'S3 body', 'blob write'])(
    'retains the accepted job when %s is cancelled',
    async (stage) => {
      const provider = new VideoProvider(model, { config });
      const controller = new AbortController();
      const pending = createDeferred<void>();
      const block = () => {
        pending.resolve(undefined);
        return new Promise<never>(() => {});
      };
      if (stage === 'polling') {
        start();
        send.mockImplementationOnce(block);
      } else {
        start(completed);
        const body =
          stage === 'S3 body'
            ? new Readable({ read: () => pending.resolve(undefined) })
            : Readable.from([bytes]);
        send.mockResolvedValueOnce({ response: { statusCode: 200, headers: {}, body } });
        vi.mocked(storeBlob).mockImplementation(block);
      }

      const call = provider.callApi('Sunset', undefined, { abortSignal: controller.signal });
      await pending.promise;
      expect(send.mock.lastCall?.[1]?.abortSignal).toBe(controller.signal);
      const message = 'cancelled ' + stage;
      controller.abort(new Error(message));
      await expect(call).resolves.toMatchObject({
        error: expect.stringContaining(message),
        metadata: {
          invocationArn,
          s3OutputUri: stage === 'polling' ? destination : 's3://video-bucket/requests/job123',
        },
      });
      expect(send).toHaveBeenCalledTimes(stage === 'polling' ? 2 : 3);
      expect(storeBlob).toHaveBeenCalledTimes(stage === 'blob write' ? 1 : 0);
    },
  );

  it('stops polling a pending job at the configured deadline', async () => {
    startPolling();
    const provider = new VideoProvider(model, {
      config: { ...config, maxPollTimeMs: thirdPollMs },
    });
    const result = await provider.callApi('Sunset');
    expect(result.error).toContain('timed out');
    expect(send).toHaveBeenCalledTimes(3);
  });
});

const config = { s3OutputUri: destination, downloadFromS3: false };

describe('Luma Ray model input', () => {
  function generate(options: Partial<LumaRayVideoOptions> = {}, prompt = 'Sunset') {
    return new LumaRayVideoProvider(undefined, { config: { ...config, ...options } }).callApi(
      prompt,
    );
  }

  it('submits the default landscape settings and reports the resulting dimensions', async () => {
    start(completed);
    const result = await generate();
    expect(requestBody()).toMatchObject({
      modelId: 'luma.ray-v2:0',
      modelInput: { prompt: 'Sunset', aspect_ratio: '16:9', duration: '5s', resolution: '720p' },
    });
    expect(result.video).toMatchObject({ duration: 5, size: '1280x720' });
    expect(result.metadata).toMatchObject({
      aspectRatio: '16:9',
      duration: '5s',
      resolution: '720p',
    });
  });

  it('forwards loop, duration and resolution for a square video', async () => {
    start(completed);
    const result = await generate({
      aspectRatio: '1:1',
      duration: '9s',
      resolution: '540p',
      loop: true,
    });
    expect(requestBody().modelInput).toEqual({
      prompt: 'Sunset',
      aspect_ratio: '1:1',
      duration: '9s',
      resolution: '540p',
      loop: true,
    });
    expect(result.video).toMatchObject({ duration: 9, size: '540x540' });
  });

  it.each([
    ['9:16', '405x720'],
    ['4:3', '960x720'],
    ['3:4', '540x720'],
    ['21:9', '1680x720'],
    ['9:21', '309x720'],
  ] as const)('accepts %s and reports %s at 720p', async (aspectRatio, size) => {
    start(completed);
    const result = await generate({ aspectRatio });
    expect(requestBody().modelInput.aspect_ratio).toBe(aspectRatio);
    expect(result.video?.size).toBe(size);
  });

  it('encodes the initial JPEG and final PNG as distinct keyframes', async ({ onTestFinished }) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'luma-frames-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, 'start.jpg'), Buffer.from([255, 216, 255]));
    await writeFile(path.join(dir, 'end.png'), Buffer.from([137, 80, 78, 71]));
    start(completed);
    await generate({ startImage: `file://${dir}/start.jpg`, endImage: `file://${dir}/end.png` });
    expect(requestBody().modelInput.keyframes).toEqual({
      frame0: { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' } },
      frame1: {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
      },
    });
  });

  it('accepts a single PNG start frame', async () => {
    start(completed);
    await generate({ startImage: 'iVBORw==' });
    expect(requestBody().modelInput.keyframes).toEqual({
      frame0: {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
      },
    });
  });

  it('honors explicit keyframes over a convenience image', async () => {
    const keyframes = {
      frame0: {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
      },
    } as const;
    start(completed);
    await generate({ keyframes: structuredClone(keyframes), startImage: '/9j/' });
    expect(requestBody().modelInput.keyframes).toEqual(keyframes);
  });

  it.each([
    [{ aspectRatio: '2:1' }, 'Invalid aspect_ratio'],
    [{ duration: '10s' }, 'Invalid duration'],
    [{ resolution: '1080p' }, 'Invalid resolution'],
    [{ startImage: 'file:///missing-luma-frame.png' }, 'Image file not found'],
  ] as const)('rejects %j before submission', async (options, message) => {
    expect((await generate(options as Partial<LumaRayVideoOptions>)).error).toContain(message);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects prompts over 5000 characters before submission', async () => {
    expect((await generate({}, 'x'.repeat(5001))).error).toContain('5000 character limit');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Nova Reel model input', () => {
  function generate(options: Partial<NovaReelVideoOptions> = {}) {
    return new NovaReelVideoProvider(undefined, { config: { ...config, ...options } }).callApi(
      'Sunset',
    );
  }

  it('submits a six-second text video by default', async () => {
    start(completed);
    const result = await generate();
    expect(requestBody()).toMatchObject({
      modelId: 'amazon.nova-reel-v1:1',
      modelInput: {
        taskType: 'TEXT_VIDEO',
        textToVideoParams: { text: 'Sunset' },
        videoGenerationConfig: { durationSeconds: 6, fps: 24, dimension: '1280x720' },
      },
    });
    expect(result.video?.duration).toBe(6);
    expect(result.metadata?.taskType).toBe('TEXT_VIDEO');
  });

  it('forwards the prompt, duration and zero seed for automated shots', async () => {
    start(completed);
    await generate({ taskType: 'MULTI_SHOT_AUTOMATED', durationSeconds: 18, seed: 0 });
    expect(requestBody().modelInput).toMatchObject({
      taskType: 'MULTI_SHOT_AUTOMATED',
      multiShotAutomatedParams: { text: 'Sunset' },
      videoGenerationConfig: { durationSeconds: 18, seed: 0 },
    });
  });

  it('sends the ordered manual shots including their images', async () => {
    const shots = [
      { text: 'Dawn' },
      { text: 'Dusk', image: { format: 'jpeg' as const, source: { bytes: '/9j/' } } },
    ];
    start(completed);
    await generate({
      taskType: 'MULTI_SHOT_MANUAL',
      durationSeconds: 12,
      shots: structuredClone(shots),
    });
    expect(requestBody().modelInput).toMatchObject({
      taskType: 'MULTI_SHOT_MANUAL',
      multiShotManualParams: { shots },
    });
  });

  it.each([
    [{ taskType: 'TEXT_VIDEO', durationSeconds: 12 }, 'only supports durationSeconds: 6'],
    [{ taskType: 'MULTI_SHOT_AUTOMATED', durationSeconds: 126 }, 'between 12-120'],
    [{ taskType: 'MULTI_SHOT_AUTOMATED', durationSeconds: 15 }, 'multiples of 6'],
    [{ taskType: 'MULTI_SHOT_MANUAL', durationSeconds: 12 }, 'requires shots array'],
  ] as const)('rejects %j before submission', async (options, message) => {
    expect((await generate(options)).error).toContain(message);
    expect(send).not.toHaveBeenCalled();
  });
});

it.each([
  ["Cannot find package '@aws-sdk/client-bedrock-runtime' imported from /app/videoJob.js", true],
  [
    "Cannot find package 'smithy-client' imported from /app/node_modules/@aws-sdk/client-bedrock-runtime/index.js",
    false,
  ],
])('reports the correct missing package for %s', async (message, missingRuntime) => {
  send.mockRejectedValueOnce(Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' }));
  const provider = new NovaReelVideoProvider('amazon.nova-reel-v1:1', {
    config: { s3OutputUri: 's3://bucket/prefix' } as NovaReelVideoOptions,
  });

  const result = await provider.callApi('Generate a video');
  expect(
    result.error?.includes('Install it with: npm install @aws-sdk/client-bedrock-runtime'),
  ).toBe(missingRuntime);
});
