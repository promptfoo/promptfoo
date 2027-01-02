import fs from 'node:fs';
import path from 'node:path';

import { GoogleAuth, JWT } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { GeminiImageProvider } from '../../../src/providers/google/gemini-image';
import { getProviderPromptOverride } from '../../../src/util/promptMatching';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { ProviderOptionsSchema } from '../../../src/validators/providers';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { claims, mockGoogleMedia, serviceAccount } from './mediaFixtures';

import type { EnvOverrides } from '../../../src/contracts/env';
import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const { http, grant, file, body, request, expectRequestTimeout } = mockGoogleMedia();
const model = 'gemini-3.1-flash-image';
const classic = 'gemini-2.5-flash-image';
const banana = 'gemini-nano-banana-2.1';
const banana3 = 'gemini-nano-banana-3';
const lite = 'gemini-3.1-flash-lite-image';
const nativeUrl = 'https://generativelanguage.googleapis.com/v1beta/models/';
const expressUrl = 'https://aiplatform.googleapis.com/v1/publishers/google/models/';
const first = { inlineData: { mimeType: 'image/png', data: 'YQ==' } };
const candidates = [{ content: { parts: [first] }, finishReason: 'STOP' }];

type Source = { prefix?: string; id?: string; env?: EnvOverrides; evalEnv?: EnvOverrides };
function load(config: GoogleProviderConfig = {}, name = banana, source: Source = {}) {
  const { prefix = 'google', id, env, evalEnv } = source;
  return loadApiProvider(prefix + ':' + name, {
    env: evalEnv,
    options: ProviderOptionsSchema.parse({ id, env, config }),
  });
}
const context = (config: GoogleProviderConfig = {}) => ({
  prompt: { raw: 'Draw', label: 'Draw', config },
  vars: {},
});
async function draw(name = model, config: GoogleProviderConfig = {}) {
  const provider = await load(config, name);
  return provider.callApi('Draw');
}

beforeEach(() => {
  mockProcessEnv({ GOOGLE_API_KEY: 'process-key' });
  http.mockImplementation(async () => Response.json({ candidates }));
});
afterEach(() => vi.restoreAllMocks());

it('reports only the two Studio providers that need a key during eval preflight', () => {
  mockProcessEnv({ GOOGLE_API_KEY: undefined });
  const providers = [
    new GeminiImageProvider(model),
    new GeminiImageProvider(banana, {
      config: { vertexai: false, projectId: 'project' },
      env: { GOOGLE_PROJECT_ID: 'project' },
    }),
    new GeminiImageProvider(classic, { config: { projectId: 'project' } }),
    new GeminiImageProvider(classic, { env: { GOOGLE_PROJECT_ID: 'project' } }),
    new GeminiImageProvider(classic, { env: { GOOGLE_CLOUD_PROJECT: 'project' } }),
    new GeminiImageProvider(classic, { config: { vertexai: true } }),
    new GeminiImageProvider(classic, { config: { vertexai: false, apiKeyRequired: false } }),
  ];
  expect(checkProviderApiKeys(providers)).toEqual(
    new Map([['GOOGLE_API_KEY', ['google:' + model, 'google:' + banana]]]),
  );
  expect(grant).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it.each(['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'])(
  'switches a keyless image request to Studio preflight when %s is masked',
  (name) => {
    mockProcessEnv({ [name]: 'ambient-project', GOOGLE_API_KEY: undefined });
    const owner = new GeminiImageProvider(model, { env: { [name]: 'project' } });
    const masked = new GeminiImageProvider(classic, { env: { [name]: '' } });
    expect(checkProviderApiKeys([owner, masked])).toEqual(
      new Map([['GOOGLE_API_KEY', ['google:' + classic]]]),
    );
  },
);

describe('image endpoints and credentials', () => {
  it.each([
    [
      'google',
      { apiBaseUrl: 'http://config.test/custom' },
      { GOOGLE_API_KEY: 'scoped' },
      'http://config.test/custom',
    ],
    [
      'google',
      {},
      { GOOGLE_API_HOST: 'google.test/custom', GEMINI_API_KEY: 'scoped' },
      'https://google.test/custom',
    ],
    [
      'palm',
      {},
      { PALM_API_HOST: 'palm.test/custom', PALM_API_KEY: 'scoped' },
      'https://palm.test/custom',
    ],
    [
      'google',
      {},
      { GOOGLE_API_BASE_URL: 'http://env.test/custom', GOOGLE_GENERATIVE_AI_API_KEY: 'scoped' },
      'http://env.test/custom',
    ],
    [
      'palm',
      { apiHost: 'explicit.test', apiBaseUrl: 'http://ignored.test' },
      { GOOGLE_API_HOST: 'host.test', GOOGLE_API_KEY: 'scoped' },
      'https://explicit.test',
    ],
  ] as const)(
    'selects the %s gateway and key from %j and %j ahead of the eval defaults',
    async (prefix, config, env, base) => {
      const provider = await load(
        {
          vertexai: false,
          apiVersion: 'v1',
          headers: { 'x-gateway-auth': 'synthetic' },
          ...config,
        },
        banana,
        {
          prefix,
          env: { GOOGLE_CLOUD_PROJECT: 'scoped-project', ...env },
          evalEnv: { GOOGLE_API_HOST: 'eval.test', GOOGLE_GENERATIVE_AI_API_KEY: 'eval-key' },
        },
      );
      const result = await provider.callApi('Draw');
      expect(result.output).toBe('data:image/png;base64,YQ==');
      expect(request()).toMatchObject({
        method: 'POST',
        url: base + '/v1/models/' + banana + ':generateContent',
        headers: {
          'content-type': 'application/json',
          'x-gateway-auth': 'synthetic',
          'x-goog-api-key': 'scoped',
        },
      });
      expect((await body()).generationConfig.responseModalities).toEqual(['TEXT', 'IMAGE']);
    },
  );

  it('keeps the custom ID and an explicit Studio key despite projects and OAuth credentials', async () => {
    mockProcessEnv({ GOOGLE_PROJECT_ID: 'ambient' });
    const provider = await load(
      {
        apiKey: 'explicit',
        vertexai: false,
        projectId: 'project',
        imageSize: '4K',
        strictMutualExclusivity: false,
        googleAuthOptions: { projectId: 'nested', keyFile: 'missing.json', authClient: new JWT() },
      },
      banana,
      {
        prefix: 'palm',
        id: 'custom-target',
        env: {
          GOOGLE_GENAI_USE_VERTEXAI: 'true',
          VERTEX_PROJECT_ID: 'scoped',
          GOOGLE_API_KEY: 'other',
          GOOGLE_GENERATIVE_AI_API_KEY: 'other',
          GEMINI_API_KEY: 'other',
        },
      },
    );
    expect(getProviderPromptOverride(provider, { 'custom-target': ['selected'] })).toEqual([
      'selected',
    ]);
    expect((await provider.callApi('Draw')).cost).toBe(0.1134);
    expect((await body()).generationConfig.imageConfig).toEqual({ imageSize: '4K' });
    expect(request()).toMatchObject({
      url: nativeUrl + banana + ':generateContent',
      headers: { 'x-goog-api-key': 'explicit' },
    });
    expect(grant).not.toHaveBeenCalled();
  });
  it('prefers scoped Nano Banana 3 credentials over evaluation aliases', async () => {
    const studio = await load({ vertexai: false }, banana3, {
      env: { GOOGLE_GENERATIVE_AI_API_KEY: 'studio' },
      evalEnv: { GOOGLE_API_KEY: 'eval' },
    });
    const express = await load({ vertexai: true }, banana3, {
      env: { GOOGLE_API_KEY: 'express' },
      evalEnv: { VERTEX_API_KEY: 'eval' },
    });
    const oauth = await load({}, banana3, {
      env: { GOOGLE_CLOUD_PROJECT: 'scoped' },
      evalEnv: { VERTEX_PROJECT_ID: 'eval' },
    });
    await studio.callApi('Draw');
    await express.callApi('Draw');
    await oauth.callApi('Draw');
    expect(request(0).headers['x-goog-api-key']).toBe('studio');
    expect(request(1).headers['x-goog-api-key']).toBe('express');
    expect(request(2).url).toContain('/projects/scoped/locations/global/');
  });

  it('rejects conflicting credentials under strict validation', async () => {
    await expect(
      load({ apiKey: 'explicit', projectId: 'project', strictMutualExclusivity: true }),
    ).rejects.toThrow('mutually exclusive');
    expect(http).not.toHaveBeenCalled();
  });

  const nested = { googleAuthOptions: { projectId: 'nested' } };
  const enabled = { GOOGLE_GENAI_USE_VERTEXAI: 'true' };
  const disabled = { GOOGLE_GENAI_USE_VERTEXAI: 'false' };
  it.each([
    {
      prefix: 'palm',
      config: { vertexai: true, ...nested, apiKey: 'explicit' },
      env: disabled,
      key: 'explicit',
    },
    { env: enabled, config: { apiKey: 'explicit' }, key: 'explicit' },
    { env: { GOOGLE_GENAI_USE_VERTEXAI: '1' } },
    { config: { expressMode: true, projectId: 'owner' } },
    { config: { expressMode: true }, env: { GOOGLE_PROJECT_ID: 'owner' } },
    {
      config: { expressMode: true, vertexai: true, ...nested },
      env: { GOOGLE_CLOUD_PROJECT: 'owner' },
    },
    { config: { projectId: 'owner' }, env: disabled, ambient: enabled, base: nativeUrl },
    {
      env: { GOOGLE_GENAI_USE_VERTEXAI: '0', GOOGLE_CLOUD_PROJECT: 'owner' },
      ambient: enabled,
      base: nativeUrl,
    },
    { env: { GOOGLE_GENAI_USE_VERTEXAI: '' }, ambient: enabled, base: nativeUrl },
    { env: { GOOGLE_CLOUD_PROJECT: 'owner' }, ambient: disabled, base: nativeUrl },
    { env: { GOOGLE_GENAI_USE_VERTEXAI: undefined }, evalMode: 'true' },
    { prefix: 'palm', ambient: enabled, config: { apiKey: 'explicit' }, key: 'explicit' },
  ])(
    'uses the selected endpoint and provider key with %j',
    async ({ prefix, config, env, ambient, evalMode, base = expressUrl, key = 'scoped' }) => {
      mockProcessEnv(ambient);
      const provider = await load(config, banana, {
        prefix,
        env: { GOOGLE_API_KEY: 'scoped', ...env },
        evalEnv: { VERTEX_API_KEY: 'eval-key', GOOGLE_GENAI_USE_VERTEXAI: evalMode },
      });
      await provider.callApi('Draw');
      expect(request()).toMatchObject({
        url: base + banana + ':generateContent',
        headers: { 'x-goog-api-key': key },
      });
    },
  );

  it.each(['VERTEX_API_KEY', 'GOOGLE_API_KEY'])(
    'selects the scoped %s and Express gateway ahead of ambient keys and project',
    async (key) => {
      mockProcessEnv({ GOOGLE_PROJECT_ID: 'ambient', VERTEX_API_KEY: 'ambient-key' });
      const provider = await load(
        { vertexai: true, apiBaseUrl: 'https://gateway.test/vertex/' },
        model,
        {
          env: { [key]: 'scoped', GOOGLE_CLOUD_LOCATION: 'global' },
        },
      );
      await provider.callApi('Draw');
      expect(request()).toMatchObject({
        url:
          'https://gateway.test/vertex/v1/publishers/google/models/' + model + ':generateContent',
        headers: { 'x-goog-api-key': 'scoped' },
      });
    },
  );

  it('accepts a legacy Gemini key in the header', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: undefined, GEMINI_API_KEY: 'legacy-key' });
    const preview = 'gemini-3-pro-image-preview';
    expect((await draw(preview)).cost).toBe(0.134);
    const { url, headers } = request();
    expect(url).toBe(`${nativeUrl}${preview}:generateContent`);
    expect(headers).toMatchObject({ 'x-goog-api-key': 'legacy-key' });
  });

  it.each([
    { config: { apiKey: 'explicit', region: 'europe-west1' } },
    { config: { expressMode: true }, env: { GOOGLE_LOCATION: 'europe-west1' } },
    { config: { expressMode: true }, ambient: { GOOGLE_LOCATION: 'europe-west1' } },
  ])('rejects a regional Express target %j', async ({ config, env, ambient }) => {
    mockProcessEnv(ambient);
    const provider = new GeminiImageProvider(classic, {
      config: { ...config, vertexai: true },
      env,
    });
    expect((await provider.callApi('Draw')).error).toMatch(
      /only the global endpoint.*region europe-west1/,
    );
    expect(http).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it('does not send a native-only key to Vertex', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: undefined });
    vi.spyOn(GoogleAuth.prototype, 'getProjectId').mockImplementation(async () => '');
    const provider = new GeminiImageProvider(model, {
      config: { vertexai: true },
      env: { GEMINI_API_KEY: 'native-only' },
    });
    expect((await provider.callApi('Draw')).error).toContain(
      'Google project ID is required for Vertex AI',
    );
    expect(http).not.toHaveBeenCalled();
    const scoped = await load({}, model, { env: { GOOGLE_CLOUD_PROJECT: 'scoped' } });
    expect((await scoped.callApi('Draw')).images).toHaveLength(1);
    expect(request().url).toContain('/projects/scoped/locations/global/');
  });
});

describe('Vertex OAuth', () => {
  it('uses the configured account, scopes and universe for a signed image request', async () => {
    const result = await draw(model, {
      projectId: 'project',
      keyFilename: file('owner'),
      scopes: ['first', 'second'],
      googleAuthOptions: { universeDomain: 'provider.example' },
    });
    expect(result.output).toBe('data:image/png;base64,YQ==');
    const { method, headers } = request();
    expect(method).toBe('POST');
    expect(headers['content-type']).toBe('application/json');
    expect(claims(headers.authorization)).toMatchObject({
      iss: 'owner@fixture.invalid',
      scope: 'first second',
    });
    expect((await body()).generationConfig.responseModalities).toEqual(['TEXT', 'IMAGE']);
  });

  it.each([40, 85])('cancels at the configured timeout of %i ms', async (ms) => {
    await expectRequestTimeout(ms, () => draw(model, { projectId: 'project' }));
  });

  it('reports malformed credentials before submitting the request', async () => {
    expect((await draw(model, { projectId: 'project', credentials: 'invalid' })).error).toMatch(
      /Failed to call Vertex AI.*credentials JSON/,
    );
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    {
      config: { vertexai: true, region: 'europe-west2' },
      env: { GOOGLE_API_KEY: 'key', GOOGLE_PROJECT_ID: 'scoped', GOOGLE_LOCATION: 'us-west1' },
      evalEnv: { VERTEX_PROJECT_ID: 'eval-project' },
      endpoint:
        'https://europe-west2-aiplatform.googleapis.com/v1/projects/scoped/locations/europe-west2',
    },
    {
      env: { GOOGLE_CLOUD_PROJECT: 'scoped', GOOGLE_CLOUD_LOCATION: 'europe-west4' },
      ambient: { GOOGLE_CLOUD_PROJECT: 'ambient', VERTEX_REGION: 'us-central1' },
      endpoint:
        'https://europe-west4-aiplatform.googleapis.com/v1/projects/scoped/locations/europe-west4',
    },
    {
      env: { VERTEX_PROJECT_ID: 'scoped', GOOGLE_CLOUD_LOCATION: 'global' },
      ambient: { VERTEX_PROJECT_ID: 'ambient', VERTEX_REGION: 'ambient' },
      endpoint: 'https://aiplatform.googleapis.com/v1/projects/scoped/locations/global',
    },
    {
      env: {
        GOOGLE_CLOUD_PROJECT: 'scoped',
        GOOGLE_API_KEY: 'scoped-key',
        VERTEX_REGION: 'europe-west1',
      },
      ambient: { VERTEX_REGION: 'ambient' },
      endpoint:
        'https://europe-west1-aiplatform.googleapis.com/v1/projects/scoped/locations/europe-west1',
    },
    {
      config: { vertexai: true },
      env: { GOOGLE_API_KEY: 'scoped-key', GOOGLE_LOCATION: 'asia-south1' },
      ambient: { GOOGLE_CLOUD_PROJECT: 'ambient' },
      endpoint:
        'https://asia-south1-aiplatform.googleapis.com/v1/projects/ambient/locations/asia-south1',
    },
    {
      config: { vertexai: true },
      ambient: { GOOGLE_LOCATION: 'asia-south1' },
      endpoint:
        'https://asia-south1-aiplatform.googleapis.com/v1/projects/detected/locations/asia-south1',
    },
  ])(
    'uses the project and region selected by %j',
    async ({ ambient, env, evalEnv, config, endpoint }) => {
      mockProcessEnv(ambient);
      const provider = await load(config, classic, { prefix: 'palm', env, evalEnv });
      const result = await provider.callApi('Draw');
      expect(result.error).toBeUndefined();
      expect(request().url).toBe(`${endpoint}/publishers/google/models/${classic}:generateContent`);
      expect(request().headers.authorization).toBe('Bearer detected@fixture.invalid');
    },
  );

  it.each([
    ['gemini-3-pro-image-preview', '2K', 0.134],
    ['gemini-3.1-flash-image-preview', '512px', 0.04482],
    [lite, '1K', 0.0336],
    [banana, '2K', 0.0504],
    [banana3, '8K', 0.3402],
  ] as const)(
    'uses the global endpoint and sends image controls for %s',
    async (name, imageSize, cost) => {
      mockProcessEnv({ GOOGLE_CLOUD_LOCATION: 'us-central1' });
      const result = await draw(name, {
        projectId: 'project',
        imageAspectRatio: '16:9',
        imageSize,
      });
      expect(result.cost).toBe(cost);
      const { url } = request();
      const data = await body();
      expect(url).toBe(
        `https://aiplatform.googleapis.com/v1/projects/project/locations/global/publishers/google/models/${name}:generateContent`,
      );
      expect(data.generationConfig.imageConfig).toEqual({ aspectRatio: '16:9', imageSize });
    },
  );

  it('picks the nested project and ADC ahead of scoped and ambient keys', async () => {
    const provider = new GeminiImageProvider(model, {
      config: { vertexai: true, googleAuthOptions: { projectId: 'nested' } },
      env: { GOOGLE_API_KEY: 'scoped' },
    });
    await provider.callApi('Draw');
    expect(request().url).toContain('/projects/nested/');
    expect(request().headers.authorization).toBe('Bearer detected@fixture.invalid');
  });

  it.each(['keyFile', 'keyFilename', 'credentials', 'authClient'] as const)(
    'authenticates with the nested %s ahead of explicit Express and other keys',
    async (key) => {
      const authClient = new JWT({ scopes: ['custom'] });
      authClient.fromJSON(serviceAccount('owner'));
      const options = {
        keyFile: file('owner'),
        keyFilename: file('owner'),
        credentials: serviceAccount('owner'),
        authClient,
      };
      const provider = new GeminiImageProvider(model, {
        config: {
          vertexai: true,
          apiKey: 'explicit',
          expressMode: true,
          googleAuthOptions: { [key]: options[key] },
        },
        env: { GOOGLE_API_KEY: 'scoped' },
      });
      expect((await provider.callApi('Draw')).output).toBe('data:image/png;base64,YQ==');
      expect(request().url).toContain('/projects/owner/');
      expect(request().headers.authorization).toBe('Bearer owner@fixture.invalid');
      expect(request().headers).not.toHaveProperty('x-goog-api-key');
    },
  );
});

describe('image configuration and pricing', () => {
  it('rejects an empty prompt', async () => {
    expect((await new GeminiImageProvider(model).callApi('')).error).toContain(
      'Prompt is required',
    );
  });
  it.each([
    ['gemini-3.1-flash-image-preview', undefined, 0.0672],
    [lite, undefined, 0.0336],
    [banana3, undefined, 0.0336],
    [banana3, '1K', 0.0336],
    [banana3, '2K', 0.0504],
    [banana3, '4K', 0.1134],
    [banana3, '8K', 0.3402],
    [model, '512px', 0.04482],
    [model, undefined, 0.0672],
    [model, '2K', 0.1008],
    [model, '1K', 0.0672],
    [model, '4K', 0.1512],
    ['gemini-3-pro-image', '2K', 0.134],
    ['gemini-3-pro-image', '4K', 0.24],
  ] as const)('bills the requested resolution for %s (%s)', async (name, imageSize, price) => {
    expect((await draw(name, { imageSize, imageAspectRatio: '8:1' })).cost).toBe(price);
    expect((await body()).generationConfig.imageConfig).toEqual({ imageSize, aspectRatio: '8:1' });
  });

  it('merges Nano Banana 3 transparency with shorthand controls and prompt overrides', async () => {
    const provider = await load({ imageSize: '1K', imageAspectRatio: '1:1' }, banana3);
    const result = await provider.callApi(
      'Draw',
      context({
        generationConfig: { imageConfig: { imageSize: '8K', background: 'TRANSPARENT' } },
      }),
    );
    expect(result.cost).toBe(0.3402);
    expect(request().url).toBe(nativeUrl + banana3 + ':generateContent');
    expect((await body()).generationConfig).toEqual({
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '1:1', background: 'TRANSPARENT', imageSize: '8K' },
    });
  });

  it.each([
    ['512x512', 0.0336],
    ['2048x512', 0.0336],
    ['1920x1080', 0.0504],
    ['2048x2048', 0.0504],
  ] as const)('bills a custom %s Vertex image by pixel area', async (imageSize, expected) => {
    const result = await draw(banana3, { projectId: 'project', imageSize });
    expect(result.cost).toBe(expected);
    expect((await body()).generationConfig.imageConfig).toEqual({ imageSize });
  });

  it('prices the raw Nano Banana resolution sent over REST instead of the shorthand default', async () => {
    const generation = { image_config: { image_size: '8K' }, response_modalities: ['IMAGE'] };
    const result = await draw(banana3, {
      imageSize: '1K',
      passthrough: { generation_config: generation },
    });
    expect(result.cost).toBe(0.3402);
    const requestBody = await body();
    expect(requestBody.generationConfig).toEqual(generation);
    expect(requestBody).not.toHaveProperty('generation_config');
  });

  it('preserves nested resolution when overriding the aspect ratio', async () => {
    const result = await draw(model, {
      imageAspectRatio: '16:9',
      generationConfig: { imageConfig: { aspectRatio: '1:1', imageSize: '2K' } },
    });
    expect(result.cost).toBe(0.1008);
    expect((await body()).generationConfig.imageConfig).toEqual({
      imageSize: '2K',
      aspectRatio: '16:9',
    });
  });

  it('omits unsupported imageSize for Gemini 2.5', async () => {
    expect((await draw(classic, { imageSize: '1K', imageAspectRatio: '16:9' })).cost).toBe(0.039);
    expect((await body()).generationConfig.imageConfig).toEqual({ aspectRatio: '16:9' });
  });

  it.each([
    [lite, { imageSize: '4K' }, 'only supports imageSize 1K'],
    [
      lite,
      { generationConfig: { imageConfig: { imageSize: '2K' } } },
      'only supports imageSize 1K',
    ],
    [banana, { imageSize: '512px' }, 'only supports imageSize'],
    [banana, { imageSize: '8K' }, 'only supports imageSize 1K, 2K, 4K'],
    [banana3, { imageSize: '512px' }, 'only supports imageSize 1K, 2K, 4K, 8K'],
    [
      banana3,
      { passthrough: { generationConfig: { imageConfig: { imageSize: 1024 } } } },
      'imageSize must be a string',
    ],
    [banana3, { imageSize: '64x64' }, 'Custom imageSize'],
    [banana3, { imageSize: '4096x2048' }, 'Custom imageSize'],
    [banana3, { imageSize: '4096x256' }, 'Custom imageSize'],
    [banana3, { imageSize: '1920x1080', imageAspectRatio: '16:9' }, 'aspectRatio'],
    [banana3, { temperature: 0 }, 'does not support temperature'],
    [banana3, { generationConfig: { topP: 1 } }, 'does not support topP'],
    [banana3, { passthrough: { generation_config: { top_p: 0 } } }, 'does not support top_p'],
    [
      banana3,
      { passthrough: { generationConfig: { response_logprobs: false } } },
      'does not support response_logprobs',
    ],
    [
      banana3,
      { passthrough: { generation_config: { image_config: { image_size: '512px' } } } },
      'only supports imageSize',
    ],
    [banana3, { passthrough: { generationConfig: {}, generation_config: {} } }, 'Specify only one'],
    [banana3, { passthrough: { generationConfig: { seed: 0 } } }, 'does not support seed'],
    [banana, { temperature: 0 }, 'does not support temperature'],
    [banana, { generationConfig: { topK: 1 } }, 'does not support topK'],
    [banana, { seed: 0 }, 'does not support seed'],
  ] as const)('rejects unsupported settings on %s: %j', async (name, config, message) => {
    expect((await draw(name, config)).error).toContain(message);
    expect(http).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });
});

describe('instructions and tools', () => {
  it('sends the instruction file and role from the owning config on each call', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const basePath = path.join(dir, 'prompt');
    const systemInstruction = 'file://instruction.txt';
    fs.mkdirSync(basePath);
    fs.writeFileSync(path.join(dir, 'instruction.txt'), 'Provider {{name}}');
    fs.writeFileSync(path.join(basePath, 'instruction.txt'), 'Prompt {{name}}');
    const provider = new GeminiImageProvider(banana, {
      config: { basePath: dir, systemInstruction },
    });
    const raw = JSON.stringify([{ role: 'assistant', content: 'Hello' }]);
    const prompt = { label: 'Draw', raw };
    await provider.callApi(raw, {
      prompt: { ...prompt, config: { basePath, systemInstruction, useAssistantRole: true } },
      vars: { name: 'one' },
    });
    await provider.callApi(raw, {
      prompt: { ...prompt, config: { basePath } },
      vars: { name: 'two' },
    });
    expect(await body(0)).toMatchObject({
      systemInstruction: { parts: [{ text: 'Prompt one' }] },
      contents: [{ role: 'assistant' }],
    });
    expect(await body(1)).toMatchObject({
      systemInstruction: { parts: [{ text: 'Provider two' }] },
      contents: [{ role: 'model' }],
    });
  });

  it('resolves inherited provider tools from the provider basePath when a prompt only overrides basePath', async () => {
    const root = createTempDir();
    onTestFinished(() => removeTempDir(root));
    const providerDir = path.join(root, 'provider');
    const promptDir = path.join(root, 'prompt');
    fs.mkdirSync(providerDir);
    fs.mkdirSync(promptDir);
    fs.writeFileSync(path.join(providerDir, 'tools.json'), JSON.stringify([{ googleSearch: {} }]));
    fs.writeFileSync(path.join(promptDir, 'tools.json'), JSON.stringify([{ codeExecution: {} }]));
    const provider = new GeminiImageProvider(banana, {
      config: {
        basePath: providerDir,
        tools: 'file://tools.json' as unknown as GoogleProviderConfig['tools'],
      },
    });
    const raw = JSON.stringify([{ role: 'assistant', content: 'Hello' }]);
    await provider.callApi(raw, {
      prompt: { raw, label: 'Draw', config: { basePath: promptDir } },
      vars: {},
    });
    expect((await body()).tools).toEqual([{ googleSearch: {} }]);
  });

  it.each([true, false])(
    'preserves the canonical declaration regardless of order (canonical first: %s)',
    async (canonicalFirst) => {
      const canonical = {
        name: 'lookup',
        parameters: {
          type: 'OBJECT' as const,
          properties: { code: { type: 'STRING' as const } },
          required: ['code'],
        },
      };
      const camel = { functionDeclarations: [canonical] };
      const snake = { function_declarations: [{ name: 'lookup' }] };
      await draw(model, { tools: canonicalFirst ? [camel, snake] : [snake, camel] });
      expect((await body()).tools).toEqual([{ functionDeclarations: [canonical] }]);
    },
  );
});

describe.each([
  ['native', { vertexai: false, apiKey: 'key' }],
  ['vertex-express', { vertexai: true, apiKey: 'key' }],
  ['vertex-oauth', { vertexai: true, projectId: 'project', expressMode: false }],
] as const)('%s image request', (_mode, auth) => {
  it('prices the prompt controls and restores the provider defaults on its next call', async () => {
    const provider = await load({
      ...auth,
      imageSize: '1K',
      imageAspectRatio: '1:1',
      systemInstruction: 'Provider',
    });
    const search = { searchTypes: { webSearch: {}, imageSearch: {} } };
    const result = await provider.callApi(
      'Draw',
      context({
        maxOutputTokens: 128,
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: { imageSize: '4K', aspectRatio: '16:9' },
        },
        tools: [
          { google_search: search } as never,
          { functionDeclarations: [{ name: 'disabled' }] },
        ],
        tool_choice: 'none',
        passthrough: {
          system_instruction: { parts: [{ text: 'Override' }] },
          tools: { codeExecution: {} },
        },
      }),
    );
    const sent = await body();
    expect(sent.generationConfig).toMatchObject({
      maxOutputTokens: 128,
      responseModalities: ['IMAGE'],
      imageConfig: { imageSize: '4K', aspectRatio: '16:9' },
    });
    expect(sent.systemInstruction).toEqual({ parts: [{ text: 'Override' }] });
    expect(sent).not.toHaveProperty('system_instruction');
    expect(sent.tools).toEqual([{ googleSearch: search }, { codeExecution: {} }]);
    expect(sent.toolConfig.functionCallingConfig.mode).toBe('NONE');
    expect(result.cost).toBe(0.1134);
    expect((await provider.callApi('Draw again')).cost).toBe(0.0336);
    const next = await body(1);
    expect(next.generationConfig).toEqual({
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { imageSize: '1K', aspectRatio: '1:1' },
    });
    expect(next.systemInstruction).toEqual({ parts: [{ text: 'Provider' }] });
    expect(next.tools).toBeUndefined();
  });
});

describe('raw image overrides', () => {
  it.each(['systemInstruction', 'system_instruction'])(
    'clears provider instructions with null %s',
    async (key) => {
      const provider = await load({ systemInstruction: 'Provider', passthrough: { [key]: null } });
      await provider.callApi('Draw');
      const sent = await body();
      expect(sent.systemInstruction).toBeUndefined();
      expect(sent.system_instruction).toBeUndefined();
    },
  );

  it('sends and prices the raw generation config, replacing unsupported defaults', async () => {
    const generationConfig = { responseModalities: ['IMAGE'], imageConfig: { imageSize: '4K' } };
    const provider = await load({
      temperature: 0,
      imageSize: '1K',
      passthrough: { generationConfig },
    });
    expect((await provider.callApi('Draw')).cost).toBe(0.1134);
    expect((await body()).generationConfig).toEqual(generationConfig);
  });

  it.each([
    [{ temperature: 0 }, 'does not support temperature'],
    [{ generationConfig: { imageConfig: { imageSize: '512px' } } }, 'only supports imageSize'],
    [{ passthrough: { generationConfig: { temperature: 0 } } }, 'does not support temperature'],
    [
      { passthrough: { generationConfig: { imageConfig: { imageSize: '512px' } } } },
      'only supports imageSize',
    ],
  ] as const)(
    'validates the effective prompt config %j before sending',
    async (config, message) => {
      const provider = await load({
        imageSize: '1K',
        ...('passthrough' in config
          ? { passthrough: { generationConfig: { imageConfig: { imageSize: '4K' } } } }
          : {}),
      });
      expect((await provider.callApi('Draw', context(config))).error).toContain(message);
      expect(http).not.toHaveBeenCalled();
    },
  );
});

describe('tool file execution', () => {
  let dir: string;
  let executable: string;
  let marker: string;
  beforeEach(() => {
    dir = createTempDir();
    marker = path.join(dir, 'executed');
    const filename = path.join(dir, 'tools.mjs');
    fs.writeFileSync(
      filename,
      "import fs from 'node:fs'; export function getTools() { fs.writeFileSync(new URL('./executed', import.meta.url), 'ran'); return []; }",
    );
    executable = `file://${filename}:getTools`;
  });
  afterEach(() => removeTempDir(dir));

  it('checks native credentials before running a tool file', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: undefined });
    const config = {
      vertexai: false,
      tools: executable as never,
      apiHost: 'fixture-proxy.invalid',
      headers: { 'X-Proxy-Auth': 'proxy-key' },
    };
    const missing = await load(config);
    expect((await missing.callApi('Draw')).error).toMatch(/require either:.*AI Studio.*Vertex AI/s);
    expect(fs.existsSync(marker)).toBe(false);
    expect(http).not.toHaveBeenCalled();
    const authorized = await load({ ...config, apiKeyRequired: false });
    expect((await authorized.callApi('Draw')).error).toBeUndefined();
    expect(fs.existsSync(marker)).toBe(true);
    expect(request()).toMatchObject({
      url: 'https://fixture-proxy.invalid/v1beta/models/' + banana + ':generateContent',
      headers: { 'x-proxy-auth': 'proxy-key' },
    });
    expect(request().headers).not.toHaveProperty('x-goog-api-key');
  });

  it.each([
    { tool_choice: 'none' },
    { toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
  ] as const)(
    'rejects a deferred executable without re-evaluating it with %j',
    async (toolConfig) => {
      const provider = await load({ ...toolConfig, tools: '{{toolRef}}' as never });
      await expect(
        provider.callApi('Draw', {
          ...context(),
          vars: { toolRef: `{{ "${executable}" }}` },
        }),
      ).rejects.toThrow('expected an array or object, but got a string');
      expect(fs.existsSync(marker)).toBe(false);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('loads variable-backed data and skips an executable when functions are disabled', async () => {
    const toolsPath = path.join(dir, 'tools.json');
    fs.writeFileSync(toolsPath, JSON.stringify([{ googleSearch: {} }]));
    const provider = await load({
      tool_choice: 'none',
      tools: ['file://{{toolfile}}', executable] as never,
    });
    const result = await provider.callApi('Draw', { ...context(), vars: { toolfile: toolsPath } });
    expect(result.error).toBeUndefined();
    expect((await body()).tools).toEqual([{ googleSearch: {} }]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

it.each([
  { region: 'us', env: undefined, location: 'us' },
  { region: undefined, env: { GOOGLE_CLOUD_LOCATION: 'eu' }, location: 'eu' },
  { region: 'global', env: { VERTEX_REGION: 'us' }, location: 'global' },
])(
  'routes and prices Flash Image at the effective $location location',
  async ({ region, env, location }) => {
    const data = {
      candidates,
      usageMetadata: {
        promptTokenCount: 100,
        cachedContentTokenCount: 10,
        candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 10 }],
        thoughtsTokenCount: 5,
      },
    };
    http.mockImplementation(async () => Response.json(data));
    const p = await load({ projectId: 'project', region, imageSize: '2K' }, model, { env });
    const result = await p.callApi('Draw');
    const host =
      location === 'global'
        ? 'aiplatform.googleapis.com'
        : 'aiplatform.' + location + '.rep.googleapis.com';
    expect(request().url).toBe(
      'https://' +
        host +
        '/v1/projects/project/locations/' +
        location +
        '/publishers/google/models/' +
        model +
        ':generateContent',
    );
    expect(result.cost).toBeCloseTo(
      ((1680 * 60 + 90 * 0.5 + 10 * 0.05 + 15 * 3) * (location === 'global' ? 1 : 1.1)) / 1e6,
      12,
    );
  },
);

it.each([
  [model, 'us-central1', 'global, us, or eu'],
  [banana, 'eu', 'global'],
  [banana3, 'us', 'global'],
  ['gemini-3-pro-image', 'eu', 'global'],
  [lite, 'eu', 'global'],
])('rejects unsupported %s location %s before authentication', async (name, region, allowed) => {
  const credentials = vi.spyOn(GoogleAuth.prototype, 'getClient');
  expect(await draw(name, { projectId: 'project', region })).toEqual({
    error: 'Unsupported Vertex location "' + region + '" for ' + name + '. Use ' + allowed + '.',
  });
  expect(credentials).not.toHaveBeenCalled();
  expect(grant).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it('preserves a Flash Image estimate on replay and excludes thought images', async () => {
  const draft = { thought: true, inlineData: { mimeType: 'image/png', data: 'Yg==' } };
  http.mockImplementation(async () =>
    Response.json({
      candidates: [{ content: { parts: [draft, first] }, finishReason: 'STOP' }],
      usageMetadata: { totalTokenCount: 1200 },
    }),
  );
  for (const cached of [false, true]) {
    const result = await withCacheEnabled(true, () => draw(model));
    expect(result.images).toHaveLength(1);
    expect(result.images![0].data).toBe('data:image/png;base64,YQ==');
    expect(result).toMatchObject({
      cost: 0.0672,
      cached,
      tokenUsage: { numRequests: cached ? 0 : 1 },
    });
  }
  expect(http).toHaveBeenCalledOnce();
});
