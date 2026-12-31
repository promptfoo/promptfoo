import fs from 'node:fs';
import path from 'node:path';

import { GoogleAuth } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as blobs from '../../../src/blobs';
import { GoogleVideoProvider } from '../../../src/providers/google/video';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { ProviderOptionsSchema } from '../../../src/validators/providers';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import {
  bytes,
  expectNoAssets,
  expectOwnedVideo,
  expectStoredVideo,
  mockGoogleMedia,
  serviceAccount,
  useVideoStore,
  videoOwner,
} from './mediaFixtures';

import type { EnvOverrides } from '../../../src/contracts/env';
import type { GoogleVideoModel, GoogleVideoOptions } from '../../../src/providers/google/types';

const { http, body, request, reply } = mockGoogleMedia();
useVideoStore();

const studio = 'https://generativelanguage.googleapis.com/v1beta';
const model = 'veo-3.1-generate-preview';
const vertex = { vertexai: true, projectId: 'project' };
const native = { vertexai: false, apiKey: 'key' };
const operationName = 'models/veo-3.1-generate-preview/operations/job-342';
const pending = { name: operationName, done: false };
const completed = { done: true, response: { videos: [{ bytesBase64Encoded: 'AP9BgA==' }] } };
const generatedSample = (uri: string) => ({
  done: true,
  response: { generateVideoResponse: { generatedSamples: [{ video: { uri } }] } },
});
function context(config?: GoogleVideoOptions) {
  return { prompt: { label: 'Draw', raw: 'Draw', config }, vars: {}, ...videoOwner };
}

function generate(
  config: GoogleVideoOptions,
  promptConfig?: GoogleVideoOptions,
  env?: EnvOverrides,
) {
  return new GoogleVideoProvider(model, ProviderOptionsSchema.parse({ config, env })).callApi(
    'Draw',
    context(promptConfig),
  );
}

beforeEach(() => {
  http.mockImplementation(async ({ url }) =>
    Response.json(url.endsWith(':predictLongRunning') ? pending : completed),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('returns generated video inline without persisting an in-memory evaluation', async () => {
  const provider = new GoogleVideoProvider(model, { config: native });
  const response = await provider.callApi('Draw', { ...context(), evaluationPersisted: false });
  expect(response.output).toBe('[Video: Draw]');
  expect(response.video?.url).toBe('data:video/mp4;base64,' + bytes.toString('base64'));
  await expectNoAssets();
});

it('accepts retired model IDs in typed configurations', () => {
  type Retired = 'veo-3.1-fast-preview' | 'veo-3-generate' | 'veo-3-fast' | 'veo-2-generate';
  expectTypeOf<Retired>().toExtend<GoogleVideoModel>();
});

it('identifies the target by its explicit ID or by the video route', () => {
  expect(new GoogleVideoProvider('veo-3-fast').id()).toBe('google:video:veo-3-fast');
  expect(new GoogleVideoProvider(model, { id: 'clip' }).id()).toBe('clip');
});

describe('Veo credentials and routing', () => {
  it('defers authentication until generation and uses the detected ADC project', async () => {
    const lookup = vi.spyOn(GoogleAuth.prototype, 'getProjectId');
    const provider = new GoogleVideoProvider(model);
    expect(checkProviderApiKeys([provider]).size).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    const result = await provider.callApi('Draw');
    expect(request().url).toContain('/projects/detected/locations/us-central1/');
    await expectStoredVideo(result, 'video/mp4');
  });

  it.each([
    [{ vertexai: false }, {}],
    [{}, { GOOGLE_GENAI_USE_VERTEXAI: 'false' }],
  ] as const)(
    'requires a Studio key despite a scoped project with %j and %j',
    async (config, ambient) => {
      mockProcessEnv(ambient);
      const lookup = vi.spyOn(GoogleAuth.prototype, 'getProjectId');
      const provider = new GoogleVideoProvider(
        model,
        ProviderOptionsSchema.parse({ config, env: { GOOGLE_CLOUD_PROJECT: 'scoped' } }),
      );
      expect(checkProviderApiKeys([provider]).size).toBe(0);
      expect((await provider.callApi('Draw')).error).toMatch(/AI Studio.*GOOGLE_API_KEY/);
      expect(lookup).not.toHaveBeenCalled();
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{}, /AI Studio.*GOOGLE_API_KEY/],
    [{ vertexai: true }, /Vertex AI.*GOOGLE_CLOUD_PROJECT/],
  ] as const)('explains missing credentials for %j', async (config, message) => {
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', 'missing-credentials.json');
    expect((await generate(config)).error).toMatch(message);
  });

  const scoped = { GOOGLE_CLOUD_PROJECT: 'scoped' };
  it.each([
    {
      config: { projectId: 'configured', region: 'us-east1' },
      env: { ...scoped, GOOGLE_LOCATION: 'europe-west4' },
      project: 'configured',
      location: 'us-east1',
      host: 'us-east1-aiplatform',
    },
    {
      env: { ...scoped, VERTEX_PROJECT_ID: 'vertex', VERTEX_REGION: 'asia-south1' },
      ambient: { VERTEX_REGION: 'ambient' },
      project: 'vertex',
      location: 'asia-south1',
      host: 'asia-south1-aiplatform',
    },
    {
      env: { ...scoped, GOOGLE_CLOUD_LOCATION: 'global' },
      ambient: { VERTEX_PROJECT_ID: 'ambient', VERTEX_REGION: 'ambient' },
      project: 'scoped',
      location: 'global',
      host: 'aiplatform',
    },
    { env: { ...scoped, GOOGLE_PROJECT_ID: 'google' }, project: 'google' },
    { env: scoped, ambient: { GOOGLE_PROJECT_ID: 'ambient' }, project: 'scoped' },
    {
      config: { apiKey: 'native-key' },
      env: { ...scoped, GOOGLE_CLOUD_LOCATION: 'europe-west4' },
      ambient: { GOOGLE_CLOUD_PROJECT: 'ambient', VERTEX_REGION: 'us-central1' },
      project: 'scoped',
      location: 'europe-west4',
      host: 'europe-west4-aiplatform',
    },
    {
      env: { GOOGLE_CLOUD_PROJECT: '', GOOGLE_LOCATION: 'europe-west4' },
      config: { vertexai: true },
      ambient: {
        GOOGLE_CLOUD_PROJECT: 'ambient',
        GCLOUD_PROJECT: 'sdk-project',
        GOOGLE_LOCATION: 'us-east1',
      },
      project: 'sdk-project',
      location: 'europe-west4',
      host: 'europe-west4-aiplatform',
    },
    // GCLOUD_PROJECT is read by the auth SDK after the provider masks GOOGLE_CLOUD_PROJECT.
    {
      config: { vertexai: true },
      env: { GOOGLE_CLOUD_PROJECT: '', GOOGLE_LOCATION: '' },
      ambient: {
        GOOGLE_CLOUD_PROJECT: 'ambient',
        GCLOUD_PROJECT: 'sdk-project',
        GOOGLE_LOCATION: 'us-west1',
      },
      project: 'sdk-project',
    },
  ] as const)(
    'submits and polls in $project with config=$config, env=$env, ambient=$ambient',
    async ({
      config,
      env,
      ambient,
      project,
      location = 'us-central1',
      host = 'us-central1-aiplatform',
    }) => {
      mockProcessEnv(ambient);
      const result = await generate(config ?? {}, undefined, env);
      expect(result.error).toBeUndefined();
      const endpoint = `https://${host}.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${model}`;
      expect(http.mock.calls.map(([{ url }]) => url)).toEqual([
        endpoint + ':predictLongRunning',
        endpoint + ':fetchPredictOperation',
      ]);
    },
  );

  const credentials = () => JSON.stringify(serviceAccount('owner'));
  const invalidCredentials = JSON.stringify({ client_email: 'missing-key@fixture.invalid' });

  it('rejects a region that would send provider credentials outside Google', async () => {
    expect((await generate({ ...vertex, region: 'other.example/path' })).error).toContain(
      'Invalid Vertex region',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('authenticates create, poll and download as the provider while the prompt selects the model', async () => {
    const uri = 'https://storage.googleapis.com/provider/video.mp4';
    reply(pending);
    reply(generatedSample(uri));
    http.mockResolvedValueOnce(new Response(bytes));
    const config = {
      ...vertex,
      credentials: credentials(),
      region: 'europe-west1',
      storageUri: 'gs://provider/',
    };
    const provider = new GoogleVideoProvider(model, { config });
    const result = await provider.callApi(
      'Draw',
      context({
        ...native,
        projectId: 'other',
        region: 'us-central1',
        credentials: JSON.stringify(serviceAccount('prompt')),
        storageUri: 'gs://other/',
        model: 'veo-3.1-fast-generate-001',
      }),
    );
    expect(result.error).toBeUndefined();
    const endpoint =
      'https://europe-west1-aiplatform.googleapis.com/v1/projects/project/locations/europe-west1/publishers/google/models/veo-3.1-fast-generate-001';
    expect(http.mock.calls.map(([{ method, url }]) => [method, url])).toEqual([
      ['POST', `${endpoint}:predictLongRunning`],
      ['POST', `${endpoint}:fetchPredictOperation`],
      ['GET', uri],
    ]);
    expect((await body()).parameters.storageUri).toBe('gs://provider/');
    for (const [call] of http.mock.calls) {
      expect(call.headers.get('authorization')).toBe('Bearer owner@fixture.invalid');
      expect(call.headers.has('x-goog-api-key')).toBe(false);
    }
    await expectOwnedVideo(result, 'video/mp4');
    expect((await provider.callApi('Again')).error).toBeUndefined();
    expect(request(3).url).toBe(
      endpoint.replace('veo-3.1-fast-generate-001', model) + ':predictLongRunning',
    );
    expect((await body(3)).parameters.storageUri).toBe('gs://provider/');
  });

  it('fails with invalid provider credentials even when prompt credentials work', async () => {
    const result = await generate(
      { ...vertex, credentials: invalidCredentials },
      { credentials: credentials() },
    );
    expect(result.error).toMatch(/Failed to create video job.*private_key/);
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    { apiKey: 'provider-key', optOut: undefined },
    { apiKey: undefined, optOut: 'provider' },
    { apiKey: undefined, optOut: 'prompt' },
    { apiKey: 'provider-key', optOut: 'provider' },
  ])(
    'uses provider key on all native requests with key=$apiKey and opt-out=$optOut',
    async ({ apiKey, optOut }) => {
      const clean = `${studio}/files/output?alt=media`;
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signature';
      const uri = `${clean}&session=opaque&download=${jwt}`;
      reply(pending);
      reply(generatedSample(uri));
      http.mockResolvedValueOnce(new Response(bytes));
      mockProcessEnv({ GOOGLE_CLOUD_PROJECT: 'ambient' });
      const result = await generate(
        {
          vertexai: false,
          apiKey,
          apiKeyRequired: optOut !== 'provider',
          model: 'veo-3.1-fast-generate-preview',
        },
        {
          ...vertex,
          apiKey: 'wrong-key',
          ...(optOut === 'prompt' ? { apiKeyRequired: false } : {}),
        },
        scoped,
      );
      expect(result.metadata).toMatchObject({ sourceVideoUri: clean, videoUri: clean });
      expect(result.video?.model).toBe('veo-3.1-fast-generate-preview');
      await expectOwnedVideo(result, 'video/mp4');
      const calls = http.mock.calls.map(([{ method, url, headers }]) => [
        method,
        url,
        headers.get('x-goog-api-key'),
      ]);
      expect(calls).toEqual([
        [
          'POST',
          `${studio}/models/veo-3.1-fast-generate-preview:predictLongRunning`,
          apiKey ?? null,
        ],
        ['GET', `${studio}/${operationName}`, apiKey ?? null],
        ['GET', uri, apiKey ?? null],
      ]);
      expect(request().headers['content-type']).toBe('application/json');
    },
  );
});

describe.each([
  {
    transport: 'Vertex',
    config: { ...vertex, model: 'veo-3.1-generate-001' },
    uri: 'gs://bucket/operations/opaque-source',
  },
  { transport: 'AI Studio', config: native, uri: `${studio}/files/video` },
] as const)('$transport media requests', ({ config, uri }) => {
  const image = (bytesBase64Encoded: string) => ({ bytesBase64Encoded, mimeType: 'image/png' });

  it('sends JPEG first, last and reference images with the content-derived MIME type', async () => {
    const data = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    const result = await generate({
      ...config,
      image: data,
      lastFrame: data,
      referenceImages: [data],
      storageUri: '',
    });
    expect(result.error).toBeUndefined();
    const image = { bytesBase64Encoded: data, mimeType: 'image/jpeg' };
    expect(await body()).toEqual({
      instances: [
        {
          prompt: 'Draw',
          image,
          lastFrame: image,
          referenceImages: [{ image, referenceType: 'asset' }],
        },
      ],
      parameters: { aspectRatio: '16:9', resolution: '720p', durationSeconds: 8 },
    });
  });

  it('sends inline frames with the duration alias and generation controls', async () => {
    const result = await generate(
      {
        ...config,
        duration: 4,
        image: 'YQ==',
        lastFrame: 'Yg==',
        aspectRatio: '9:16',
        seed: 0,
        negativePrompt: 'blur',
        personGeneration: 'dont_allow',
        storageUri: 'gs://provider/',
      },
      { storageUri: 'gs://prompt/' },
    );
    expect(result.error).toBeUndefined();
    expect(await body()).toEqual({
      instances: [{ prompt: 'Draw', image: image('YQ=='), lastFrame: image('Yg==') }],
      parameters: {
        durationSeconds: 4,
        aspectRatio: '9:16',
        resolution: '720p',
        seed: 0,
        negativePrompt: 'blur',
        personGeneration: 'dont_allow',
        ...(config.vertexai ? { storageUri: 'gs://provider/' } : {}),
      },
    });
  });

  const encodedVideo = (data: string) =>
    config.vertexai
      ? { bytesBase64Encoded: data, mimeType: 'video/mp4' }
      : { inlineData: { mimeType: 'video/mp4', data } };

  it.each([
    {
      provider: { extendVideoId: uri + '-other', durationSeconds: 4 },
      prompt: { sourceVideo: uri },
      video: config.vertexai ? { gcsUri: uri, mimeType: 'video/mp4' } : { uri },
      resolution: config.vertexai ? '1080p' : '720p',
      cost: 2.8,
    },
    {
      provider: { sourceVideo: uri, durationSeconds: 6 },
      prompt: { extendVideoId: 'AP9BgA==' },
      video: encodedVideo('AP9BgA=='),
      resolution: config.vertexai ? '4k' : '720p',
      cost: config.vertexai ? 4.2 : 2.8,
    },
  ] as const)(
    'extends the clip chosen by $prompt at $resolution and charges for seven seconds',
    async ({ provider, prompt, video, resolution, cost }) => {
      const controls = {
        aspectRatio: '9:16',
        resolution,
        negativePrompt: 'blur',
        seed: 7,
      } as const;
      const result = await generate(
        { ...config, ...provider, ...controls, storageUri: 'gs://output/' },
        prompt,
      );
      expect(result.metadata).toMatchObject({ extensionSeconds: 7 });
      expect(result.cost).toBeCloseTo(cost, 10);
      expect(result.metadata).not.toHaveProperty('durationSeconds');
      expect(result.video).not.toHaveProperty('duration');
      expect(await body()).toEqual({
        instances: [{ prompt: 'Draw', video }],
        parameters: {
          ...controls,
          ...(config.vertexai ? { storageUri: 'gs://output/' } : { durationSeconds: 8 }),
        },
      });
    },
  );

  describe('config-relative media files', () => {
    let basePath: string;
    let promptPath: string;
    beforeEach(() => {
      basePath = createTempDir();
      promptPath = path.join(basePath, 'prompt');
      for (const [dir, contents] of [
        [basePath, Buffer.from([0, 255])],
        [promptPath, Buffer.from([128])],
      ] as const) {
        fs.mkdirSync(path.join(dir, 'operations'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'operations', 'clip.mp4'), contents);
        fs.writeFileSync(path.join(dir, 'frame.png'), contents);
      }
    });
    afterEach(() => removeTempDir(basePath));

    const frame = 'file://frame.png';
    const clip = 'file://operations/clip.mp4';

    it('sends a single image from an absolute path', async () => {
      const imagePath = `file://${path.resolve(basePath, 'frame.png')}`;
      await generate({ ...config, image: imagePath });
      expect(await body()).toEqual({
        instances: [{ prompt: 'Draw', image: image('AP8=') }],
        parameters: { aspectRatio: '16:9', resolution: '720p', durationSeconds: 8 },
      });
    });

    it('reads an absolute source video path', async () => {
      const sourceVideo = `file://${path.resolve(basePath, 'operations', 'clip.mp4')}`;
      await generate({ ...config, sourceVideo });
      expect((await body()).instances[0].video).toEqual(encodedVideo('AP8='));
    });

    it('pairs the inherited first frame with a prompt lastImage overriding lastFrame', async () => {
      await generate(
        { ...config, basePath, image: frame, lastFrame: 'Yw==' },
        { basePath: promptPath, lastImage: frame },
      );
      expect((await body()).instances[0]).toMatchObject({
        image: image('AP8='),
        lastFrame: image('gA=='),
      });
    });

    it('pairs a prompt first frame with the inherited last frame', async () => {
      await generate(
        { ...config, basePath, image: 'Yw==', lastFrame: frame },
        { basePath: promptPath, image: frame },
      );
      expect((await body()).instances[0]).toMatchObject({
        image: image('gA=='),
        lastFrame: image('AP8='),
      });
    });

    it('uses the provider directory for prompt frames without a basePath', async () => {
      fs.writeFileSync(path.join(basePath, 'last.png'), 'c');
      await generate({ ...config, basePath }, { image: frame, lastFrame: 'file://last.png' });
      expect((await body()).instances[0]).toMatchObject({
        image: image('AP8='),
        lastFrame: image('Yw=='),
      });
    });

    const fileRefs = [{ image: frame, referenceType: 'asset' as const }, 'Yg==', 'Yw==', 'ZA=='];
    it.each([
      { provider: fileRefs, prompt: undefined, usePromptPath: true, expected: 'AP8=' },
      { provider: ['Yw=='], prompt: fileRefs, usePromptPath: true, expected: 'gA==' },
      { provider: ['Yw=='], prompt: fileRefs, usePromptPath: false, expected: 'AP8=' },
    ])(
      'keeps the first three references, resolving files with prompt=$prompt and usePromptPath=$usePromptPath',
      async ({ provider, prompt, usePromptPath, expected }) => {
        await generate(
          { ...config, basePath, referenceImages: provider },
          {
            basePath: usePromptPath ? promptPath : undefined,
            ...(prompt && { referenceImages: prompt }),
          },
        );
        expect((await body()).instances[0].referenceImages).toEqual([
          { image: image(expected), referenceType: 'asset' },
          { image: image('Yg=='), referenceType: 'asset' },
          { image: image('Yw=='), referenceType: 'asset' },
        ]);
      },
    );

    it.each([
      { provider: clip, prompt: {}, usePromptPath: true, expected: 'AP8=' },
      { provider: uri, prompt: { extendVideoId: clip }, usePromptPath: true, expected: 'gA==' },
      { provider: uri, prompt: { extendVideoId: clip }, usePromptPath: false, expected: 'AP8=' },
    ])(
      'resolves video with prompt=$prompt and usePromptPath=$usePromptPath',
      async ({ provider, prompt, usePromptPath, expected }) => {
        await generate(
          { ...config, basePath, sourceVideo: provider },
          {
            ...prompt,
            basePath: usePromptPath ? promptPath : undefined,
          },
        );
        expect((await body()).instances[0].video).toEqual(encodedVideo(expected));
      },
    );

    it.each([
      ['sourceVideo', 'Video'],
      ['image', 'Image'],
    ])('reports a missing %s file before submission', async (field, kind) => {
      const result = await generate({ ...config, basePath, [field]: 'file://missing' });
      expect(result.error).toBe(`${kind} file not found: ${path.join(basePath, 'missing')}`);
      expect(http).not.toHaveBeenCalled();
    });
  });

  it('stores an already completed job without polling again', async () => {
    reply({ ...completed, name: operationName });
    await expectOwnedVideo(await generate(config), 'video/mp4');
    expect(http).toHaveBeenCalledOnce();
  });

  it('stops polling on caller cancellation and never stores the result', async () => {
    const controller = new AbortController();
    const options = { abortSignal: controller.signal };
    const provider = new GoogleVideoProvider(model, { config });
    reply(pending);
    http.mockImplementationOnce(async () => {
      controller.abort(new Error('Stopped polling'));
      return Response.json(completed);
    });
    await expect(provider.callApi('Draw', context(), options)).rejects.toThrow();
    await expect(provider.callApi('Draw', context(), options)).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(2);
    await expectNoAssets();
  });

  it('waits between polls and starts none at the deadline', async () => {
    vi.useFakeTimers();
    const firstPoll = createDeferred<void>();
    reply(pending);
    http.mockImplementation(async () => {
      firstPoll.resolve();
      return Response.json(pending);
    });
    const result = generate({ ...config, pollIntervalMs: 10, maxPollTimeMs: 20 });
    await Promise.race([firstPoll.promise, result]);
    await vi.advanceTimersByTimeAsync(9);
    expect(http).toHaveBeenCalledTimes(2); // create and first poll
    await vi.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10);
    expect(http).toHaveBeenCalledTimes(3);
    expect((await result).error).toContain('timed out');
    await expectNoAssets();
  });
});

describe('model capabilities', () => {
  const stable = 'veo-3.1-generate-001';
  const fast = 'veo-3.1-fast-generate-preview';
  const lite = 'veo-3.1-lite-generate-preview';
  it.each([
    [model, '720p', 4, 1.6, native],
    [model, '1080p', 8, 3.2, native],
    [model, '4k', 8, 4.8, native],
    [fast, '720p', 4, 0.4, native],
    [fast, '1080p', 8, 0.96, native],
    [fast, '4k', 8, 2.4, native],
    [lite, '720p', 4, 0.2, native],
    [lite, '1080p', 8, 0.64, native],
    [stable, '1080p', 4, 1.6, vertex],
    [stable, '1080p', 6, 2.4, vertex],
    [stable, '4k', 6, 3.6, vertex],
  ] as const)(
    'bills %s at %s for %i seconds',
    async (model, resolution, durationSeconds, cost, config) => {
      const result = await generate({ ...config, model, resolution, durationSeconds });
      expect(result.cost).toBeCloseTo(cost, 10);
      expect(result.video).toMatchObject({ model, resolution, duration: durationSeconds });
      expect(request().url).toContain('/' + model + ':predictLongRunning');
      expect((await body()).parameters).toMatchObject({ resolution, durationSeconds });
    },
  );

  const veo2 = 'veo-2.0-generate-001';
  const veo3 = 'veo-3.0-generate-001';
  const vertexLite = 'veo-3.1-lite-generate-001';
  const sourceVideo = 'gs://bucket/source.mp4';

  it.each([
    [veo2, 5],
    ['veo-2-generate-001', 6],
    [veo2, 8],
    [veo3, 4],
    [veo3, 6],
    [veo3, 8],
  ] as const)('accepts %s at %i seconds', async (name, durationSeconds) => {
    const provider = new GoogleVideoProvider(name, { config: { ...native, durationSeconds } });
    expect((await provider.callApi('Draw')).video?.duration).toBe(durationSeconds);
    expect((await body()).parameters.durationSeconds).toBe(durationSeconds);
  });

  it('uses the prompt model for Vertex Lite extension support and billing', async () => {
    const result = await generate(
      { ...vertex, model: lite, sourceVideo, duration: 4 },
      { model: vertexLite },
    );
    expect(result.cost).toBeCloseTo(0.35);
    expect((await body()).parameters).not.toHaveProperty('durationSeconds');
    expect(request().url).toContain(`${vertexLite}:predictLongRunning`);
    expect(request(1).url).toContain(`${vertexLite}:fetchPredictOperation`);
  });

  it('rejects an empty prompt', async () => {
    expect((await new GoogleVideoProvider(model).callApi('')).error).toContain(
      'Prompt is required',
    );
  });

  const requiresEight =
    'requires durationSeconds: 8 when using video extension, reference images, or 1080p/4k resolution (received 6)';
  const no4k = 'does not support 4k';
  it.each([
    [{ aspectRatio: '4:3' }, 'Invalid aspect ratio'],
    [{ durationSeconds: 0, duration: 6 }, 'Invalid duration 0s'],
    [{ duration: 0 }, 'Invalid duration 0s'],
    [{ model: veo2, durationSeconds: 4 }, 'Invalid duration'],
    [{ durationSeconds: 5 }, 'Invalid duration'],
    [{ durationSeconds: 6, referenceImages: ['ref'] }, requiresEight],
    [{ durationSeconds: 6, resolution: '1080p' }, requiresEight],
    [{ durationSeconds: 6, resolution: '4k' }, requiresEight],
    [
      { model: 'veo-2-generate-001', durationSeconds: 6, resolution: '1080p' },
      'Veo 2 only supports 720p resolution',
    ],
    [{ model: veo2, durationSeconds: 6, resolution: '4k' }, 'Veo 2 only supports 720p resolution'],
    [
      { model: veo3, aspectRatio: '9:16', resolution: '1080p' },
      'Veo 3 only supports 1080p for 16:9',
    ],
    [{ model: lite, resolution: '4k' }, no4k],
    [{ model: 'veo-3.1-fast-generate-001', resolution: '4k' }, no4k],
    [{ model: lite, sourceVideo: studio + '/files/output', durationSeconds: 4 }, 'Veo 3.1 Lite'],
    [{ model: lite, referenceImages: ['ref'] }, 'Veo 3.1 Lite'],
    [
      { ...vertex, model: vertexLite, sourceVideo, durationSeconds: 4, referenceImages: ['ref'] },
      'Veo 3.1 Lite',
    ],
    [
      { sourceVideo: studio + '/files/output', resolution: '1080p', durationSeconds: 4 },
      'Video extension requires 720p',
    ],
    [{ extendVideoId: sourceVideo, resolution: '1080p' }, 'Video extension requires 720p'],
  ] as const)('rejects %j before submitting a job', async (options, message) => {
    const result = await generate({ ...native, ...options } as GoogleVideoOptions);
    expect(result.error).toContain(message);
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    [native, 'models/veo-3.1-generate-preview/operations/previous-op', 'operation IDs'],
    [native, 'https://storage.example.com/previous-video.mp4', 'previous Veo video'],
    [native, sourceVideo, 'previous Veo video'],
    [vertex, 'projects/project/locations/us-central1/operations/previous-op', 'operation IDs'],
    [vertex, 'gs://bucket/source.webm', 'MP4 source video'],
    [vertex, 'gs://bucket/source.MOV?generation=1', 'MP4 source video'],
    [vertex, 'file://source.mov', 'MP4 source video'],
    [vertex, 'data:video/webm;base64,dmlkZW8=', 'base64 video data'],
    [vertex, 'https://example.com/video.mp4', 'base64 video data'],
    [vertex, 'relative/source.mp4', 'base64 video data'],
    [vertex, 'previous-operation-id', 'base64 video data'],
  ] as const)('rejects unsupported extension input on %j: %s', async (config, source, message) => {
    expect((await generate({ ...config, extendVideoId: source })).error).toContain(message);
    expect(http).not.toHaveBeenCalled();
  });
});

describe('completed and failed operations', () => {
  it('polls the created operation until complete and stores decoded bytes with result coordinates', async () => {
    reply(pending);
    reply(pending);
    const result = await generate({ ...vertex, pollIntervalMs: 1 });
    expect(await body(1)).toEqual({ operationName });
    expect(await body(2)).toEqual({ operationName });
    await expectOwnedVideo(result, 'video/mp4');
    expect(result).toMatchObject({
      output: '[Video: Draw](' + result.video?.url + ')',
      cached: false,
      video: { format: 'mp4', model, id: operationName },
    });
    expect(result.metadata?.videoUri).toBeUndefined();
  });

  const uri = 'gs://test-bucket/out/sample%201.mp4';
  it.each([
    [native, completed, 'Save'],
    [vertex, generatedSample(uri), 'Download'],
    [native, generatedSample(`${studio}/files/clip`), 'Download'],
  ] as const)(
    'reports blob failures at the correct stage for %j and %j',
    async (config, operation, stage) => {
      reply(pending);
      reply(operation);
      if (stage === 'Download') {
        http.mockResolvedValueOnce(new Response(bytes));
      }
      vi.spyOn(blobs, 'storeBlob').mockRejectedValueOnce(new Error('disk full'));
      expect((await generate(config)).error).toBe(`${stage} error: disk full`);
      await expectNoAssets();
    },
  );

  it.each([
    [
      'legacy sample',
      generatedSample(uri + '#X-Amz-Signature=abcd1234&view=preview'),
      uri + '#view=preview',
    ],
    [
      'storage output',
      {
        done: true,
        response: { videos: [{ gcsUri: uri + '#sk-proj-abcdefghijklmnopqrstuvwxyz' }] },
      },
      uri,
    ],
  ])(
    'downloads a Vertex %s from GCS and returns the reusable URI without credentials',
    async (_, operation, clean) => {
      reply(pending);
      reply(operation);
      http.mockResolvedValueOnce(new Response(bytes));
      const result = await generate({ ...vertex, storageUri: 'gs://test-bucket/out/' });
      expect(result.metadata).toMatchObject({ videoUri: clean, sourceVideoUri: clean });
      expect(request(2)).toMatchObject({
        method: 'GET',
        url: 'https://storage.googleapis.com/download/storage/v1/b/test-bucket/o/out%2Fsample%201.mp4?alt=media',
        headers: { authorization: 'Bearer detected@fixture.invalid' },
      });
      await expectOwnedVideo(result, 'video/mp4');
    },
  );

  it.each([
    [native, 'https://generativelanguage.googleapis.com.invalid/video'],
    [vertex, 'https://storage.googleapis.com:8443/video'],
  ] as const)('refuses an untrusted video URL for %j', async (config, url) => {
    reply(pending);
    reply(
      config.vertexai
        ? { done: true, response: { videos: [{ gcsUri: url }] } }
        : generatedSample(url),
    );
    expect((await generate(config)).error).toBe('Download error: Untrusted video URL');
    expect(http).toHaveBeenCalledTimes(2);
    await expectNoAssets();
  });

  it.each([
    [native, `${studio}/files/clip`, 'x-goog-api-key'],
    [vertex, uri, 'authorization'],
  ] as const)(
    'limits video credentials to the original origin for %j',
    async (config, source, header) => {
      reply(pending);
      reply(generatedSample(source));
      reply({}, { status: 302, headers: { location: '/media' } });
      reply({}, { status: 307, headers: { location: 'https://cdn.googleusercontent.com/clip' } });
      http.mockResolvedValueOnce(new Response(bytes));
      await expectOwnedVideo(await generate(config), 'video/mp4');
      expect(request(0).redirect).toBe('error');
      expect(request(1).redirect).toBe('error');
      expect(request(2).headers[header]).toBeTruthy();
      expect(request(3).headers[header]).toBe(request(2).headers[header]);
      expect(request(4).headers).not.toHaveProperty(header);
      expect(request(4).headers).not.toHaveProperty('x-goog-user-project');
      for (const i of [2, 3, 4]) {
        expect(request(i).redirect).toBe('manual');
        if (!config.vertexai || i === 4) {
          expect(request(i).headers['x-promptfoo-silent']).toBe('true');
        }
      }
    },
  );

  describe.each([native, vertex])('rejects incomplete media for %j', (config) => {
    it.each([200, 206, 304])('rejects HTTP %i without following Location', async (status) => {
      reply(pending);
      reply(generatedSample(config.vertexai ? uri : `${studio}/files/clip`));
      http.mockResolvedValueOnce(
        new Response(status === 206 ? bytes : null, { status, headers: { location: '/media' } }),
      );
      const reason = status === 200 ? 'Empty video' : `HTTP ${status}`;
      expect((await generate(config)).error).toBe(`Download error: ${reason}`);
      expect(http).toHaveBeenCalledTimes(3);
      await expectNoAssets();
    });
  });

  it('refuses an untrusted redirect after a trusted hop', async () => {
    reply(pending);
    reply(generatedSample(`${studio}/files/clip`));
    reply({}, { status: 302, headers: { location: 'https://bucket.storage.googleapis.com/clip' } });
    reply({}, { status: 302, headers: { location: 'https://other.invalid/clip' } });
    expect((await generate(native)).error).toBe('Download error: Untrusted video URL');
    expect(http).toHaveBeenCalledTimes(4);
    await expectNoAssets();
  });

  it('downloads the signed URL but only returns the local blob URL', async () => {
    const signed =
      'https://storage.googleapis.com/bucket/clip.mp4?X-Goog-Credential=account&X-Goog-Signature=secret-one&GoogleAccessId=user&Signature=secret-two';
    reply(pending);
    reply(generatedSample(signed));
    http.mockResolvedValueOnce(new Response(bytes));
    const result = await generate(native);
    expect(request(2).url).toBe(signed);
    expect(request(2).headers).not.toHaveProperty('x-goog-api-key');
    expect(request(2).method).toBe('GET');
    expect(result.metadata).not.toHaveProperty('sourceVideoUri');
    expect(result.metadata).not.toHaveProperty('videoUri');
    await expectOwnedVideo(result, 'video/mp4');
    expect(result.output).toContain(result.video?.url);
    expect(JSON.stringify(result)).not.toMatch(
      /secret-one|secret-two|x-goog-credential|x-goog-signature|googleaccessid/i,
    );
  });

  it('surfaces the API error when creation fails', async () => {
    reply({ error: { message: 'Invalid prompt' } }, { status: 400 });
    expect((await generate(vertex)).error).toBe('Failed to create video job: Invalid prompt');
    expect(http).toHaveBeenCalledOnce();
  });

  it('reports a disconnected Studio submission without storing a video', async () => {
    http.mockRejectedValueOnce(new Error('Connection lost'));
    expect((await generate(native)).error).toContain('Connection lost');
    await expectNoAssets();
  });

  it('surfaces an operation error without storing output', async () => {
    reply(pending);
    reply({ done: true, error: { message: 'Content policy violation' } });
    expect((await generate(vertex)).error).toBe(
      'Video generation failed: Content policy violation',
    );
    await expectNoAssets();
  });

  it('surfaces download errors for legacy output', async () => {
    reply(pending);
    reply(generatedSample(uri));
    http.mockRejectedValueOnce(
      new Error('Network error at https://storage.googleapis.com/clip?Signature=secret'),
    );
    expect((await generate(vertex)).error).toBe('Download error: Network error');
    await expectNoAssets();
  });
});
