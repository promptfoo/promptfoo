import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { S3Client } from '@aws-sdk/client-s3';
import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeBlob } from '../../../src/blobs';
import { LumaRayVideoProvider } from '../../../src/providers/bedrock/luma-ray';
import { NovaReelVideoProvider } from '../../../src/providers/bedrock/nova-reel';
import { runBedrockVideoJob, storeBedrockVideo } from '../../../src/providers/bedrock/videoJob';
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

function usePollingClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setTimerTickMode('nextTimerAsync');
}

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
  vi.spyOn(BedrockRuntimeClient.prototype, 'destroy');
  vi.spyOn(S3Client.prototype, 'destroy');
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
    usePollingClock();
    start(
      { status: 'InProgress' },
      { status: 'InProgress' },
      {
        status: 'Completed',
        outputDataConfig: { s3OutputDataConfig: { s3Uri: 's3://video-bucket/requests/job123/' } },
      },
    );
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

  it('keeps the completed S3 link without downloading or storing an in-memory eval video', async () => {
    start(completed);
    const result = await new VideoProvider(model, { config }).callApi('Sunset', {
      prompt: { raw: 'Sunset', label: 'sunset' },
      vars: {},
      evaluationId: 'in-memory',
      evaluationPersisted: false,
    });

    expect(result.error).toBeUndefined();
    expect(result.output).toBe(`[Video: Sunset](${outputUrl})`);
    expect(result.video?.url).toBe(outputUrl);
    expect(result.video?.blobRef).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    expect(storeBlob).not.toHaveBeenCalled();
  });

  it('polls the submitted job and stores its video under the correct eval row', async () => {
    const runtime = vi.spyOn(BedrockRuntimeClient.prototype, 'send');
    startPolling();
    send.mockResolvedValueOnce({
      response: { statusCode: 200, headers: {}, body: Readable.from([bytes]) },
    });
    vi.mocked(storeBlob).mockResolvedValueOnce({ ref, deduplicated: false });

    const provider = new VideoProvider('custom-model', {
      config: {
        ...config,
        maxPollTimeMs: thirdPollMs + 1,
        accessKeyId: 'video-key',
        secretAccessKey: 'secret',
      },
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
    for (const [request] of send.mock.calls) {
      expect(request.headers.authorization).toContain('Credential=video-key/');
    }
    const released = vi.mocked(BedrockRuntimeClient.prototype.destroy).mock.contexts;
    expect(new Set(runtime.mock.contexts).size).toBe(1);
    expect(released).toHaveLength(1);
    expect(released[0]).toBe(runtime.mock.contexts[0]);
    expect(S3Client.prototype.destroy).toHaveBeenCalledOnce();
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
    expect(result.video).toMatchObject({
      id: invocationArn,
      blobRef: ref,
      format: 'mp4',
      model: 'custom-model',
    });
  });

  it('returns downloaded video inline without persisting an in-memory evaluation', async () => {
    start(completed);
    send.mockResolvedValueOnce({
      response: { statusCode: 200, headers: {}, body: Readable.from([bytes]) },
    });
    const result = await new VideoProvider(model, { config }).callApi('Sunset', {
      evaluationId: 'local',
      evaluationPersisted: false,
      vars: {},
      prompt: { raw: 'Sunset', label: 'Sunset' },
    });
    expect(storeBlob).not.toHaveBeenCalled();
    expect(result.output).toBe('[Video: Sunset]');
    expect(result.video?.url).toBe('data:video/mp4;base64,' + bytes.toString('base64'));
  });

  it('uses the completed S3 location without downloading when opted out', async () => {
    start({
      status: 'Completed',
      outputDataConfig: { s3OutputDataConfig: { s3Uri: 's3://video-bucket/requests/job123/' } },
    });
    const provider = new VideoProvider(model, { config: { ...config, downloadFromS3: false } });
    const result = await provider.callApi('Sunset');
    expect(result.error).toBeUndefined();
    expect(result.video?.url).toBe(outputUrl);
    expect(result.video?.blobRef).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('takes polling and download overrides from the prompt but keeps the provider destination', async () => {
    usePollingClock();
    const finalArn = invocationArn.replace('job123', 'completed');
    start({ status: 'InProgress' }, { ...completed, invocationArn: finalArn });
    const provider = new VideoProvider(model, { config: { ...config, maxPollTimeMs: 2 } });
    const prompt = '[Dawn]\r\nSunset';
    const result = await provider.callApi(prompt, {
      prompt: {
        raw: prompt,
        label: 'scene',
        config: {
          s3OutputUri: 's3://untrusted/prompt',
          pollIntervalMs: 3,
          maxPollTimeMs: 4,
          downloadFromS3: false,
        },
      },
      vars: {},
    });

    expect(requestBody().outputDataConfig.s3OutputDataConfig.s3Uri).toBe(destination);
    expect(result).toMatchObject({
      output: `[Video: (Dawn) Sunset](${outputUrl})`,
      latencyMs: 3,
      video: { id: finalArn, url: outputUrl },
      metadata: { invocationArn: finalArn, s3OutputUri: 's3://video-bucket/requests/job123' },
    });
    expect(send).toHaveBeenCalledTimes(3);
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
    expect(S3Client.prototype.destroy).toHaveBeenCalledOnce();
  });

  it('returns the service error when submission fails', async () => {
    send.mockResolvedValueOnce(reply({ message: 'Access denied' }, 403));
    const result = await new VideoProvider(model, { config }).callApi('Sunset');
    expect(result.error).toContain('Failed to start video generation: Access denied');
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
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
    expect(result.metadata).toEqual({ invocationArn, model, s3OutputUri: destination });
    expect(send).toHaveBeenCalledTimes(2);
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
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
    expect(BedrockRuntimeClient.prototype.destroy).not.toHaveBeenCalled();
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
      const message = 'cancelled ' + stage;
      controller.abort(new Error(message));
      expect(send.mock.lastCall?.[1]?.abortSignal?.aborted).toBe(true);
      await expect(call).resolves.toMatchObject({
        error: expect.stringContaining(message),
        metadata: {
          invocationArn,
          s3OutputUri: stage === 'polling' ? destination : 's3://video-bucket/requests/job123',
        },
      });
      expect(send).toHaveBeenCalledTimes(stage === 'polling' ? 2 : 3);
      expect(storeBlob).toHaveBeenCalledTimes(stage === 'blob write' ? 1 : 0);
      expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
      expect(S3Client.prototype.destroy).toHaveBeenCalledTimes(stage === 'polling' ? 0 : 1);
    },
  );

  it('stops polling a pending job at the configured deadline', async () => {
    startPolling();
    const provider = new VideoProvider(model, {
      config: { ...config, maxPollTimeMs: thirdPollMs },
    });
    const result = await provider.callApi('Sunset');
    expect(result.error).toBe('Video generation timed out after 0.02 seconds');
    expect(result.metadata?.invocationArn).toBe(invocationArn);
    expect(send).toHaveBeenCalledTimes(3);
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
  });
});

const config = { s3OutputUri: destination, downloadFromS3: false };

describe('shared Bedrock video job', () => {
  const settings = {
    label: 'Nova Reel',
    s3OutputUri: destination,
    modelInput: { prompt: 'Sunset' },
    maxPollTimeMs: 250,
    pollIntervalMs: 1000,
  };
  const run = (signal?: AbortSignal) =>
    runBedrockVideoJob(new NovaReelVideoProvider(), settings, signal);

  it('keeps the submission ID and converts the service timestamps', async () => {
    start({ ...completed, submitTime: '2026-01-01T00:00:01Z', endTime: '2026-01-01T00:00:03Z' });
    expect(await run()).toMatchObject({
      response: {
        invocationArn,
        status: 'Completed',
        submitTime: '2026-01-01T00:00:01.000Z',
        endTime: '2026-01-01T00:00:03.000Z',
      },
    });
  });

  it('does not poll a submission with no job ID', async () => {
    send.mockResolvedValueOnce(reply({}));
    expect(await run()).toEqual({ error: 'Failed to start video generation' });
    expect(send).toHaveBeenCalledOnce();
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    ['Polling error: Access denied', reply({ message: 'Access denied' }, 403)],
    ['Video generation failed: Unknown failure', reply({ status: 'Failed' })],
  ] as const)('keeps the submission ID after %s', async (error, failure) => {
    start();
    send.mockResolvedValueOnce(failure);
    expect(await run()).toEqual({ invocationArn, error });
    expect(send).toHaveBeenCalledTimes(2);
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
  });

  it('aborts an in-flight poll when the polling budget expires', async () => {
    usePollingClock();
    start();
    send.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(reply(completed)), 1000)),
    );
    const before = Date.now();
    expect(await run()).toEqual({
      invocationArn,
      error: 'Video generation timed out after 0.25 seconds',
    });
    expect(Date.now() - before).toBe(250);
    expect(send.mock.lastCall?.[1]?.abortSignal?.aborted).toBe(true);
  });

  it('caps the last sleep at the remaining polling budget', async () => {
    usePollingClock();
    start({ status: 'InProgress' });
    const before = Date.now();
    expect(await run()).toEqual({
      invocationArn,
      error: 'Video generation timed out after 0.25 seconds',
    });
    expect(Date.now() - before).toBe(250);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('cancels between polls without waiting for the deadline or losing the job', async () => {
    usePollingClock();
    const controller = new AbortController();
    start();
    send.mockImplementationOnce(async () => {
      setTimeout(() => controller.abort(), 10);
      return reply({ status: 'InProgress' });
    });
    const before = Date.now();
    expect(await run(controller.signal)).toEqual({
      invocationArn,
      error: 'Polling error: cancelled by user',
    });
    expect(Date.now() - before).toBe(10);
    expect(send).toHaveBeenCalledTimes(2);
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
  });

  it('skips credential discovery for an already cancelled job', async () => {
    const credentials = vi.spyOn(NovaReelVideoProvider.prototype, 'getCredentials');
    await expect(run(AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled');
    expect(credentials).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps an accepted job when cancellation arrives in the same turn', async () => {
    const controller = new AbortController();
    const submit = vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockImplementationOnce(() => {
      const accepted = Promise.resolve({ invocationArn });
      controller.abort(new Error('cancelled after submission'));
      return accepted;
    });
    await expect(run(controller.signal)).resolves.toEqual({
      invocationArn,
      error: 'Polling error: cancelled after submission',
    });
    expect(submit).toHaveBeenCalledOnce();
    expect(BedrockRuntimeClient.prototype.destroy).toHaveBeenCalledOnce();
  });

  it.each(['https://bucket/output', 's3://bucket'])('refuses to download %s', async (uri) => {
    const result = await storeBedrockVideo(new NovaReelVideoProvider(), 'Nova Reel', uri);
    expect(result.error).toContain('Invalid S3 URI');
    expect(send).not.toHaveBeenCalled();
    expect(storeBlob).not.toHaveBeenCalled();
  });

  it('releases the download client without storing an absent body', async () => {
    vi.spyOn(S3Client.prototype, 'send').mockImplementationOnce(() => Promise.resolve({}));
    const result = await storeBedrockVideo(new NovaReelVideoProvider(), 'Nova Reel', destination);
    expect(result.error).toBe('Empty response from S3');
    expect(storeBlob).not.toHaveBeenCalled();
    expect(S3Client.prototype.destroy).toHaveBeenCalledOnce();
  });
});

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
    [{ endImage: 'file:///missing-luma-frame.png' }, 'End image error'],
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
  function generate(options: Partial<NovaReelVideoOptions> = {}, prompt = 'Sunset') {
    return new NovaReelVideoProvider(undefined, { config: { ...config, ...options } }).callApi(
      prompt,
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

  it.each([
    ['png', 'iVBORw=='],
    ['jpeg', '/9j/'],
  ])('sends an initial %s image', async (format, image) => {
    start(completed);
    await generate({ image });
    expect(requestBody().modelInput.textToVideoParams).toEqual({
      text: 'Sunset',
      images: [{ format, source: { bytes: image } }],
    });
  });

  it('accepts a 4000-character automated prompt and rejects a longer one before submission', async () => {
    const options = { taskType: 'MULTI_SHOT_AUTOMATED', durationSeconds: 18, seed: 0 } as const;
    const prompt = 'x'.repeat(4000);
    expect((await generate(options, prompt + 'x')).error).toContain('4000 character limit');
    expect(send).not.toHaveBeenCalled();
    start(completed);
    await generate(options, prompt);
    expect(requestBody().modelInput).toMatchObject({
      taskType: 'MULTI_SHOT_AUTOMATED',
      multiShotAutomatedParams: { text: prompt },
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
    [{ image: 'file:///missing-nova-frame.png' }, 'Image file not found'],
    [{ taskType: 'unknown' as NovaReelVideoOptions['taskType'] }, 'Unknown task type'],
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
