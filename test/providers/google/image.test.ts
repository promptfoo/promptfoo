import { GoogleAuth } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { GoogleImageProvider } from '../../../src/providers/google/image';
import { ProviderOptionsSchema } from '../../../src/validators/providers';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { claims, mockGoogleMedia, stall } from './mediaFixtures';

const { http, body, request, file, reply } = mockGoogleMedia();
const model = 'imagen-4.0-fast-generate-001';
const png = { bytesBase64Encoded: 'YQ==', mimeType: 'image/png' };
const jpeg = { bytesBase64Encoded: 'Yg==', mimeType: 'image/jpeg' };
const predictions = { predictions: [png] };

beforeEach(() => {
  mockProcessEnv({ GOOGLE_API_KEY: 'ambient' });
  http.mockImplementation(async () => Response.json(predictions));
});
afterEach(() => vi.restoreAllMocks());

describe('Imagen via AI Studio', () => {
  it('uses the scoped key, sends compatible controls and bills all returned images', async () => {
    const provider = new GoogleImageProvider(
      '4.0-fast-generate-001',
      ProviderOptionsSchema.parse({
        env: { GOOGLE_API_KEY: 'scoped-key' },
        config: {
          n: 3,
          aspectRatio: '16:9',
          safetyFilterLevel: 'block_few',
          personGeneration: 'allow_adult',
          addWatermark: false,
          seed: 0,
        },
      }),
    );
    reply({ predictions: [png, {}, jpeg] });
    expect(provider.id()).toBe('google:image:4.0-fast-generate-001');
    const run = () => withCacheEnabled(true, () => provider.callApi(' Draw '));
    const result = await run();
    const { url } = request();
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-fast-generate-001:predict',
    );
    expect(request()).toMatchObject({
      method: 'POST',
      headers: { 'x-goog-api-key': 'scoped-key', 'content-type': 'application/json' },
    });
    expect(await body()).toEqual({
      instances: [{ prompt: 'Draw' }],
      parameters: {
        sampleCount: 3,
        aspectRatio: '16:9',
        safetySetting: 'block_low_and_above',
        personGeneration: 'allow_adult',
      },
    });
    expect(result).toMatchObject({
      output: 'data:image/png;base64,YQ==',
      cached: false,
      cost: 0.04,
    });
    expect(result.images).toEqual([
      { data: 'data:image/png;base64,YQ==', mimeType: 'image/png' },
      { data: 'data:image/jpeg;base64,Yg==', mimeType: 'image/jpeg' },
    ]);
    const replay = await run();
    expect(replay.cached).toBe(true);
    expect(replay.images).toEqual(result.images);
    expect(replay.cost).toBeUndefined();
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    [{ GOOGLE_GENERATIVE_AI_API_KEY: 'scoped' }, undefined],
    [{ GEMINI_API_KEY: 'scoped' }, undefined],
    [
      {
        GOOGLE_API_KEY: 'scoped',
        GOOGLE_GENERATIVE_AI_API_KEY: 'scoped',
        GEMINI_API_KEY: 'scoped',
      },
      'explicit',
    ],
  ] as const)(
    'selects a Studio key from %j and %s despite competing projects',
    async (env, apiKey) => {
      mockProcessEnv({ GOOGLE_PROJECT_ID: 'ambient' });
      const provider = new GoogleImageProvider(
        model,
        ProviderOptionsSchema.parse({
          config: { vertexai: false, apiKey },
          env: { GOOGLE_CLOUD_PROJECT: 'scoped', VERTEX_PROJECT_ID: 'scoped', ...env },
        }),
      );
      expect(provider.requiresApiKey()).toBe(true);
      expect((await provider.callApi('Draw')).images).toHaveLength(1);
      expect(request()).toMatchObject({
        url: 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':predict',
        headers: { 'x-goog-api-key': apiKey ?? 'scoped' },
      });
    },
  );

  it('uses the ambient Gemini key and prices the legacy Imagen 3 shorthand', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: undefined, GEMINI_API_KEY: 'legacy' });
    expect((await new GoogleImageProvider('3.0-fast-generate-001').callApi('Draw')).cost).toBe(
      0.02,
    );
    expect(request().headers['x-goog-api-key']).toBe('legacy');
  });

  it('requires a Google key until the provider opts in to proxy-only authentication', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: undefined });
    const config = {
      vertexai: false,
      apiHost: 'fixture-proxy.invalid/google//',
      headers: { 'X-Proxy-Auth': 'proxy-key' },
    };
    const missing = new GoogleImageProvider(model, { config });
    expect(missing.requiresApiKey()).toBe(true);
    expect((await missing.callApi('Draw')).error).toMatch(/AI Studio.*GOOGLE_API_KEY.*Vertex AI/s);
    expect(http).not.toHaveBeenCalled();
    const proxy = new GoogleImageProvider(model, { config: { ...config, apiKeyRequired: false } });
    expect(proxy.requiresApiKey()).toBe(false);
    expect((await proxy.callApi('Draw')).images).toHaveLength(1);
    expect(request()).toMatchObject({
      url: 'https://fixture-proxy.invalid/google/v1beta/models/' + model + ':predict',
      headers: { 'x-proxy-auth': 'proxy-key' },
    });
    expect(request().headers).not.toHaveProperty('x-goog-api-key');
  });

  it('surfaces the API error', async () => {
    reply({ error: { message: 'Invalid request' } }, { status: 400 });
    expect((await new GoogleImageProvider(model).callApi('Draw')).error).toBe('Invalid request');
  });

  it.each([
    ['imagen-4.0-ultra-generate-001', 0.06],
    ['imagen-4.0-generate-001', 0.04],
    ['imagen-4.0-fast-generate-001', 0.02],
    ['imagen-4.0-ultra-generate-preview-06-06', 0.06],
    ['imagen-4.0-generate-preview-06-06', 0.04],
    ['imagen-4.0-fast-generate-preview-06-06', 0.02],
  ] as const)('prices a single image from %s', async (name, cost) => {
    expect((await new GoogleImageProvider(name).callApi('Draw')).cost).toBe(cost);
  });
});

describe('Imagen via Vertex OAuth', () => {
  it('authenticates with the configured options and decodes a nested prediction', async () => {
    reply({ predictions: [{ image: jpeg }] });
    const provider = new GoogleImageProvider('custom-imagen-model', {
      config: {
        keyFilename: file('owner'),
        scopes: ['scope-a', 'scope-b'],
        googleAuthOptions: { universeDomain: 'provider.example' },
        projectId: 'scoped',
        seed: 0,
        addWatermark: false,
      },
    });
    const result = await provider.callApi('Draw');
    expect(request()).toMatchObject({
      method: 'POST',
      url: 'https://us-central1-aiplatform.googleapis.com/v1/projects/scoped/locations/us-central1/publishers/google/models/imagen-custom-imagen-model:predict',
      headers: { 'content-type': 'application/json' },
    });
    expect(claims(request().headers.authorization)).toMatchObject({
      iss: 'owner@fixture.invalid',
      scope: 'scope-a scope-b',
    });
    expect(await body()).toMatchObject({
      instances: [{ prompt: 'Draw' }],
      parameters: { seed: 0, addWatermark: false },
    });
    expect(result.cost).toBe(0.04);
    expect(result.output).toBe('data:image/jpeg;base64,Yg==');
    expect(result.images).toEqual([
      { data: 'data:image/jpeg;base64,Yg==', mimeType: 'image/jpeg' },
    ]);
  });

  it.each([
    [
      { VERTEX_PROJECT_ID: 'scoped', GOOGLE_CLOUD_LOCATION: 'global' },
      'global',
      'https://aiplatform.googleapis.com',
    ],
    [
      { VERTEX_PROJECT_ID: 'scoped', VERTEX_REGION: 'asia-south1' },
      'asia-south1',
      'https://asia-south1-aiplatform.googleapis.com',
    ],
    [
      { GOOGLE_CLOUD_PROJECT: 'scoped', GOOGLE_CLOUD_LOCATION: 'europe-west4' },
      'europe-west4',
      'https://europe-west4-aiplatform.googleapis.com',
    ],
  ] as const)(
    'uses the parsed, scoped Vertex project and location %j over ambient settings',
    async (env, location, host) => {
      mockProcessEnv({ VERTEX_PROJECT_ID: 'ambient', VERTEX_REGION: 'ambient' });
      const provider = new GoogleImageProvider(model, ProviderOptionsSchema.parse({ env }));
      expect(provider.requiresApiKey()).toBe(false);
      expect((await provider.callApi('Draw')).images).toHaveLength(1);
      expect(request().url).toBe(
        host +
          '/v1/projects/scoped/locations/' +
          location +
          '/publishers/google/models/' +
          model +
          ':predict',
      );
      expect(request().headers.authorization).toBe('Bearer detected@fixture.invalid');
    },
  );

  it('requires a project for Vertex and uses the scoped project if ADC supplies none', async () => {
    vi.spyOn(GoogleAuth.prototype, 'getProjectId').mockImplementation(async () => '');
    const missing = new GoogleImageProvider(model, { config: { vertexai: true, apiKey: 'key' } });
    expect((await missing.callApi('Draw')).error).toContain(
      'Google project ID is required for Vertex AI',
    );
    expect(http).not.toHaveBeenCalled();
    const provider = new GoogleImageProvider(
      model,
      ProviderOptionsSchema.parse({ env: { GOOGLE_CLOUD_PROJECT: 'scoped' } }),
    );
    expect((await provider.callApi('Draw')).images).toHaveLength(1);
    expect(request().url).toContain('/projects/scoped/locations/us-central1/');
  });

  it('reports malformed account credentials before dispatch', async () => {
    const provider = new GoogleImageProvider(model, {
      config: { projectId: 'scoped', credentials: 'invalid' },
    });
    expect((await provider.callApi('Draw')).error).toMatch(
      /Failed to call Vertex AI.*credentials JSON/,
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('recovers a Vertex prediction after a temporary outage', async () => {
    const provider = new GoogleImageProvider(model, { config: { projectId: 'scoped' } });
    provider.baseRetryDelay = 1;
    reply({ error: { message: 'Unavailable' } }, { status: 503 });
    const result = await provider.callApi('Draw');
    expect(result.images?.[0].data).toBe('data:image/png;base64,YQ==');
    expect(await body(1)).toEqual(await body(0));
  });

  it('cancels a stalled Vertex prediction at the configured timeout', async () => {
    mockProcessEnv({ REQUEST_TIMEOUT_MS: '40' });
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const started = createDeferred<void>();
    http.mockImplementationOnce((request) => {
      const pending = stall(request);
      started.resolve();
      return pending;
    });
    const provider = new GoogleImageProvider(model, { config: { projectId: 'scoped' } });
    provider.maxRetries = 1;
    const run = provider.callApi('Draw');
    await started.promise;
    expect(timeout).toHaveBeenCalledWith(40);
    controller.abort(new DOMException('timed out', 'TimeoutError'));
    expect((await run).error).toMatch(/timeout|timed out/i);
    expect(http.mock.calls[0][0].signal.aborted).toBe(true);
  });
});

it('rejects an explicit slash-only host without sending a request', async () => {
  const provider = new GoogleImageProvider('imagen-4.0-generate-001', {
    config: { apiHost: '///' },
  });
  expect(await provider.callApi('Test prompt')).toEqual({
    error: 'Google AI Studio apiHost must contain a host',
  });
  expect(http).not.toHaveBeenCalled();
});
