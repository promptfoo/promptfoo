import fs from 'fs';
import os from 'os';
import path from 'path';

import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeBlob } from '../../../src/blobs';
import { fetchWithCache } from '../../../src/cache';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import { GoogleInteractionsProvider } from '../../../src/providers/google/interactions';
import { mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/cache', () => ({ fetchWithCache: vi.fn() }));
vi.mock('../../../src/blobs', () => ({ storeBlob: vi.fn() }));
vi.mock('../../../src/util/fetch/index', () => ({ fetchWithTimeout: vi.fn() }));

describe('GoogleInteractionsProvider', () => {
  let restoreGoogleEnv: () => void;
  const mockFetchWithCache = vi.mocked(fetchWithCache);
  const mockStoreBlob = vi.mocked(storeBlob);

  // Self-contained text interactions are cached under a credential-free key.
  const uncachedInteraction = { bust: true, sanitizeResponse: expect.any(Function) };
  const cacheableInteraction = {
    sanitizeResponse: expect.any(Function),
    canCacheResponse: expect.any(Function),
    cacheKey: expect.stringMatching(/^google:interactions:v2:[0-9a-f]{64}$/),
  };

  function mockVertexTextInteraction() {
    const getRequestHeaders = vi
      .fn()
      .mockResolvedValue(new Headers({ Authorization: 'Bearer vertex-token' }));
    vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
      client: {
        getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }),
        getRequestHeaders,
      },
      projectId: 'detected-project',
    });
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });
    return getRequestHeaders;
  }

  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) so per-test persistent setters like
    // mockFetchWithCache.mockResolvedValue cannot leak across randomized test order.
    vi.resetAllMocks();
    // Each auth test supplies its own keys and project, independent of the developer shell.
    restoreGoogleEnv = mockProcessEnv({
      VERTEX_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_API_BASE_URL: undefined,
      GOOGLE_GENERATIVE_AI_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      PALM_API_KEY: undefined,
      VERTEX_PROJECT_ID: undefined,
      GOOGLE_PROJECT_ID: undefined,
      GOOGLE_CLOUD_PROJECT: undefined,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
      GOOGLE_LOCATION: undefined,
    });
    // Keep endpoint resolution hermetic: developers with gcloud configured often have
    // these set, which would silently redirect the Vertex endpoint assertions.
    vi.stubEnv('VERTEX_REGION', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    vi.stubEnv('VERTEX_API_HOST', '');
    vi.stubEnv('GOOGLE_API_HOST', '');
    vi.stubEnv('PALM_API_HOST', '');
    // Shell credentials must not override fixtures or satisfy missing-key checks.
    vi.stubEnv('GOOGLE_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('PALM_API_KEY', '');
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    mockStoreBlob.mockResolvedValue({
      ref: { uri: 'blob://video/omni', hash: 'omni', mimeType: 'video/mp4', sizeBytes: 5 },
      deduplicated: false,
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    restoreGoogleEnv();
    vi.useRealTimers();
  });

  it.each([
    {
      name: 'a provider passthrough format',
      config: {
        aspectRatio: '16:9',
        passthrough: { response_format: { type: 'video', aspect_ratio: '9:16' } },
      },
      expected: '9:16',
    },
    {
      name: 'a Vertex passthrough format array',
      config: {
        vertexai: true,
        aspectRatio: '16:9',
        passthrough: { response_format: [{ type: 'video', aspect_ratio: '9:16' }] },
      },
      expected: '9:16',
    },
    {
      name: 'a passthrough format without an aspect ratio',
      config: {
        aspectRatio: '16:9',
        passthrough: { response_format: { type: 'video', resolution: '360p' } },
      },
      expected: undefined,
    },
    { name: 'config.aspectRatio', config: { aspectRatio: '9:16' }, expected: '9:16' },
  ])('reports the aspect ratio sent by $name', async ({ config, expected }) => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'video', data: 'dmlkZW8=' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'test-key', ...config } as any,
    });

    const result = await provider.callApi('A city at dusk');

    const body = JSON.parse((mockFetchWithCache.mock.calls[0]?.[1] as RequestInit).body as string);
    const sentFormat = [body.response_format].flat()[0];
    expect(result.error).toBeUndefined();
    expect(sentFormat.aspect_ratio).toBe(expected);
    expect(result.video?.aspectRatio).toBe(expected);
  });

  for (const [alias, mimeTypeField] of [
    ['camelCase', 'responseMimeType'],
    ['snake_case', 'response_mime_type'],
  ]) {
    it(`merges a provider-owned schema with a prompt MIME type using the ${alias} alias`, async () => {
      mockFetchWithCache.mockResolvedValue({
        data: { status: 'completed', steps: [] },
        cached: false,
      } as any);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interactions-layered-schema-'));
      const providerBasePath = path.join(root, 'provider');
      const promptBasePath = path.join(root, 'prompt');
      fs.mkdirSync(providerBasePath);
      fs.mkdirSync(promptBasePath);
      fs.writeFileSync(
        path.join(providerBasePath, 'response-schema.json'),
        JSON.stringify({ type: 'object', properties: { provider: { type: 'string' } } }),
      );
      fs.writeFileSync(
        path.join(promptBasePath, 'response-schema.json'),
        JSON.stringify({ type: 'object', properties: { prompt: { type: 'string' } } }),
      );

      try {
        const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
          config: {
            apiKey: 'test-key',
            basePath: providerBasePath,
            responseSchema: 'file://response-schema.json',
            generationConfig: {
              response_mime_type: 'text/plain',
            },
          },
        });

        await provider.callApi('Locate the target.', {
          prompt: {
            config: {
              basePath: promptBasePath,
              generationConfig: {
                [mimeTypeField]: 'application/json',
              },
            },
          },
        } as any);

        const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
        expect(JSON.parse(request.body as string).response_format).toEqual([
          {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: { provider: { type: 'string' } },
            },
          },
        ]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it.each(['cached', 'coalesced'])('omits the ID on %s responses', async (source) => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'private-interaction',
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30 },
      },
      cached: source === 'cached',
      coalesced: source === 'coalesced',
      status: 200,
      statusText: 'OK',
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { model: 'robotics-deployment' },
        cost: 0.01,
      },
    });

    const result = await provider.callApi('Plan the next move');

    // The evaluator records a replay as incurring no cost; the response keeps the reported one.
    expect(result.error).toBeUndefined();
    expect(result.cached).toBe(true);
    expect(result.metadata).not.toHaveProperty('interactionId');
    expect(result.raw).toBeUndefined();
    expect(result.cost).toBeCloseTo(30 * 0.01, 12);
    expect(result.tokenUsage).toMatchObject({
      prompt: 10,
      completion: 20,
      total: 30,
      cached: 30,
      numRequests: 0,
    });
  });

  describe('response caching', () => {
    const completedText = {
      data: {
        id: 'interaction-text',
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30 },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    };

    let cacheProvider: GoogleInteractionsProvider;
    beforeEach(() => {
      cacheProvider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview');
    });

    async function getCacheArgument(
      config: Record<string, unknown>,
      context?: Record<string, unknown>,
      prompt = 'Plan the next move',
    ) {
      mockFetchWithCache.mockResolvedValue(completedText as any);
      cacheProvider.config = config;
      await cacheProvider.callApi(prompt, context as any);
      return mockFetchWithCache.mock.calls.at(-1)?.[4];
    }

    it('only caches completed jobs and strips response headers on both paths', async () => {
      const options = await getCacheArgument({ apiKey: 'test-key' });
      const bypass = await getCacheArgument({ apiKey: 'test-key', store: true });
      if (typeof options !== 'object' || typeof bypass !== 'object') {
        throw new Error('Expected explicit cache policies');
      }
      expect(options.canCacheResponse?.(completedText.data)).toBe(true);
      expect(options.canCacheResponse?.({ status: 'in_progress' })).toBe(false);
      expect(options.canCacheResponse?.({ status: 'failed' })).toBe(false);
      for (const policy of [options, bypass]) {
        const response = {
          data: { status: 'completed' },
          statusText: 'OK',
          headers: { trace: 'private' },
        };
        expect(policy.sanitizeResponse?.(response)).toEqual({ ...response, headers: {} });
      }
    });

    it('treats reordered but equivalent request objects as the same entry', async () => {
      const seedFirst = await getCacheArgument({
        apiKey: 'test-key',
        passthrough: { generation_config: { seed: 1, max_output_tokens: 20 } },
      });
      const limitFirst = await getCacheArgument({
        apiKey: 'test-key',
        passthrough: { generation_config: { max_output_tokens: 20, seed: 1 } },
      });
      const bodies = mockFetchWithCache.mock.calls.map(
        ([, request]) => (request as RequestInit).body,
      );

      // The wire body keeps its order; only the cache identity is canonicalized.
      expect(bodies[0]).not.toEqual(bodies[1]);
      expect(seedFirst).toEqual(cacheableInteraction);
      expect(limitFirst).toEqual(seedFirst);
    });

    it('keeps array order in the cache identity', async () => {
      const first = await getCacheArgument({
        apiKey: 'test-key',
        stopSequences: ['alpha', 'beta'],
      });
      const second = await getCacheArgument({
        apiKey: 'test-key',
        stopSequences: ['beta', 'alpha'],
      });

      expect(first).toEqual(cacheableInteraction);
      expect(second).toEqual(cacheableInteraction);
      expect(second).not.toEqual(first);
    });

    const describeImage = (image: Record<string, unknown>) =>
      JSON.stringify([image, { type: 'text', text: 'Describe the image.' }]);

    it.each([
      {
        name: 'an unsigned Cloud Storage URI',
        prompt: describeImage({
          type: 'image',
          uri: 'https://storage.googleapis.com/bucket/cat.png',
        }),
      },
      { name: 'a gs:// URI', prompt: describeImage({ type: 'image', uri: 'gs://bucket/cat.png' }) },
      {
        name: 'a signed Cloud Storage image URL',
        prompt: describeImage({
          type: 'image',
          mime_type: 'image/png',
          uri: 'https://storage.googleapis.com/bucket/cat.png?X-Goog-Signature=abc123&X-Goog-Expires=900',
        }),
      },
      {
        name: 'an image URL with a shared access signature',
        prompt: describeImage({
          type: 'image_url',
          image_url: {
            url: 'https://account.blob.core.windows.net/media/cat.png?sv=2026&sig=abc123',
          },
        }),
      },
      {
        name: 'an image URL with userinfo',
        prompt: describeImage({ type: 'image', uri: 'https://user:pass@media.example/cat.png' }),
      },
      {
        name: 'a URL with a query string inside prompt text',
        prompt: 'Describe https://media.example/cat.png?token=abc123 in one sentence.',
      },
      {
        name: 'a token-like string inside prompt text',
        prompt: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789',
      },
    ])('bypasses the cache for a request body carrying $name', async ({ prompt }) => {
      await expect(getCacheArgument({ apiKey: 'test-key' }, undefined, prompt)).resolves.toEqual(
        uncachedInteraction,
      );
      const body = (mockFetchWithCache.mock.calls[0]?.[1] as RequestInit).body as string;
      expect(body).toContain(prompt.includes('Bearer') ? 'Bearer' : '://');
    });

    it.each([
      { name: 'a header map', passthrough: { metadata: { headers: { 'x-tenant': 'test' } } } },
      { name: 'a secret-named field', passthrough: { api_key: 'not-a-real-key' } },
      {
        name: 'a private search store',
        passthrough: { tools: [{ type: 'file_search', file_search_store_names: ['private'] }] },
      },
      {
        name: 'a server-backed tool',
        passthrough: { tools: [{ type: 'mcp_server', url: 'https://docs.example' }] },
      },
      {
        name: 'a private cached context',
        passthrough: { cached_content: 'cachedContents/private' },
      },
      {
        name: 'a signed URL after serialization',
        passthrough: { source: new URL('https://example.com/image?sig=short') },
      },
    ])('bypasses the cache for a request body carrying $name', async ({ passthrough }) => {
      await expect(getCacheArgument({ apiKey: 'test-key', passthrough })).resolves.toEqual(
        uncachedInteraction,
      );
    });

    it('caches inline image bytes', async () => {
      await expect(
        getCacheArgument(
          { apiKey: 'test-key' },
          undefined,
          describeImage({ type: 'image', mime_type: 'image/png', data: 'A'.repeat(256) }),
        ),
      ).resolves.toEqual(cacheableInteraction);
    });

    it('reuses a credential-free identity only while the effective API key is unchanged', async () => {
      const config = { apiKey: 'first-key', passthrough: { generation_config: { seed: 1 } } };
      const first = await getCacheArgument(config);
      expect(first).toEqual(cacheableInteraction);
      expect(await getCacheArgument(config)).toEqual(first);
      expect(JSON.stringify(first)).not.toContain('first-key');
      const otherBody = await getCacheArgument({
        ...config,
        passthrough: { generation_config: { seed: 2 } },
      });
      expect(otherBody).toEqual(cacheableInteraction);
      expect(otherBody).not.toEqual(first);
      const otherCredential = await getCacheArgument({ ...config, apiKey: 'second-key' });
      expect(otherCredential).toEqual(cacheableInteraction);
      expect(otherCredential).not.toEqual(first);
      expect(await getCacheArgument(config)).not.toEqual(first);
    });

    it('rotates the namespace on OAuth credential changes within a single Vertex project', async () => {
      const getAccessToken = vi.fn().mockResolvedValue({ token: 'vertex-token' });
      vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValue({
        client: { getAccessToken },
        projectId: 'owner',
      });
      const config = { vertexai: true, projectId: 'owner' };
      const first = await getCacheArgument(config);
      expect(first).toEqual(cacheableInteraction);
      expect(await getCacheArgument(config)).toEqual(first);
      getAccessToken.mockResolvedValue({ token: 'rotated-token' });
      const next = await getCacheArgument(config);
      expect(next).toEqual(cacheableInteraction);
      expect(next).not.toEqual(first);
      expect(JSON.stringify(next)).not.toContain('rotated-token');
    });

    it('keeps response schemas with different property order in separate entries', async () => {
      // Structured output follows schema property order, so these requests can differ.
      const schema = (properties: Record<string, unknown>) => ({
        apiKey: 'test-key',
        responseSchema: { type: 'object', properties },
      });
      const answerFirst = await getCacheArgument(
        schema({ answer: { type: 'string' }, reasoning: { type: 'string' } }),
      );
      const reasoningFirst = await getCacheArgument(
        schema({ reasoning: { type: 'string' }, answer: { type: 'string' } }),
      );

      expect(answerFirst).toEqual(cacheableInteraction);
      expect(reasoningFirst).toEqual(cacheableInteraction);
      expect(reasoningFirst).not.toEqual(answerFirst);
    });

    it('keys requests by the serialized value of non-plain objects such as dates', async () => {
      // YAML timestamps load as Date objects and are sent as ISO strings.
      const first = await getCacheArgument({
        apiKey: 'test-key',
        passthrough: { metadata: { asOf: new Date('2026-01-01T00:00:00Z') } },
      });
      const second = await getCacheArgument({
        apiKey: 'test-key',
        passthrough: { metadata: { asOf: new Date('2026-02-01T00:00:00Z') } },
      });

      expect(second).not.toEqual(first);
    });

    it('scopes the cache key to the Vertex project endpoint', async () => {
      vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValue({
        client: { getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }) },
        projectId: 'detected-project',
      });
      const first = await getCacheArgument({
        vertexai: true,
        projectId: 'project-one',
      });
      const second = await getCacheArgument({
        vertexai: true,
        projectId: 'project-two',
      });

      expect(first).toEqual(cacheableInteraction);
      expect(second).toEqual(cacheableInteraction);
      expect(second).not.toEqual(first);
    });

    it.each([
      { name: 'context.bustCache', config: {}, context: { bustCache: true } },
      { name: 'the legacy debug flag', config: {}, context: { debug: true } },
      { name: 'a follow-up interaction', config: { previousInteractionId: 'interaction-0' } },
      {
        name: 'a passthrough follow-up interaction',
        config: { passthrough: { previous_interaction_id: 'interaction-0' } },
      },
      {
        name: 'a prompt-level camelCase passthrough follow-up',
        config: {},
        context: {
          prompt: { config: { passthrough: { previousInteractionId: 'interaction-0' } } },
        },
      },
      { name: 'an explicitly stored interaction', config: { store: true } },
      {
        name: 'a prompt-level stored interaction',
        config: {},
        context: { prompt: { config: { store: true } } },
      },
      { name: 'custom headers', config: { headers: { 'x-tenant': 'tenant-a' } } },
      {
        name: 'a credential in the endpoint',
        config: { apiBaseUrl: 'https://gateway.example?key=short' },
      },
    ])('bypasses the cache for $name', async ({ config, context }) => {
      await expect(getCacheArgument({ apiKey: 'test-key', ...config }, context)).resolves.toEqual(
        uncachedInteraction,
      );
    });

    it('caches an interaction that opts out of server-side storage', async () => {
      await expect(getCacheArgument({ apiKey: 'test-key', store: false })).resolves.toEqual(
        cacheableInteraction,
      );
    });

    it('bypasses the cache for video interactions', async () => {
      mockFetchWithCache.mockResolvedValue({
        data: {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'video', data: 'dmlkZW8=' }] }],
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-omni-1.1-flash', {
        config: { apiKey: 'test-key' },
      });

      const result = await provider.callApi('A city at dusk');

      expect(result.error).toBeUndefined();
      expect(mockFetchWithCache.mock.calls[0]?.[4]).toEqual(uncachedInteraction);
    });

    it.each([
      {
        name: 'a failed interaction',
        data: { id: 'interaction-failed', status: 'failed' },
        error: 'did not complete (status: failed)',
      },
      {
        name: 'a model output error',
        data: {
          status: 'completed',
          steps: [{ type: 'model_output', error: { message: 'output blocked' } }],
        },
        error: 'output blocked',
      },
      {
        name: 'a response without text',
        data: { status: 'completed', steps: [{ type: 'model_output', content: [] }] },
        error: 'did not return text output',
      },
    ])('removes $name from the cache', async ({ data, error }) => {
      const deleteFromCache = vi.fn().mockResolvedValue(undefined);
      mockFetchWithCache.mockResolvedValue({
        data,
        cached: false,
        status: 200,
        statusText: 'OK',
        deleteFromCache,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: { apiKey: 'test-key' },
      });

      const result = await provider.callApi('Plan the next move');

      expect(result.error).toContain(error);
      expect(deleteFromCache).toHaveBeenCalled();
    });

    it.each(['original', 'cached', 'coalesced'])(
      'evicts a pending %s interaction and only polls an ID this caller owns',
      async (source) => {
        const shared = source !== 'original';
        const deleteFromCache = vi.fn();
        const pending = { ...completedText, data: { id: 'current', status: 'in_progress' } };
        mockFetchWithCache.mockResolvedValueOnce({
          ...pending,
          data: { ...pending.data, id: shared ? 'other' : 'current' },
          cached: source === 'cached',
          coalesced: source === 'coalesced',
          deleteFromCache,
        });
        if (shared) {
          mockFetchWithCache.mockResolvedValueOnce(pending);
        }
        mockFetchWithCache.mockResolvedValueOnce(completedText);
        const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
          config: { apiKey: 'test-key' },
        });

        const result = await provider.callApi('Plan the next move');
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ output: 'robot plan', cached: false });
        expect(deleteFromCache).toHaveBeenCalledTimes(1);
        const [endpoint, request, timeout, format] = mockFetchWithCache.mock.calls[0];
        expect(mockFetchWithCache.mock.calls.slice(1)).toEqual([
          ...(shared ? [[endpoint, request, timeout, format, uncachedInteraction]] : []),
          [
            `${endpoint}/current`,
            expect.objectContaining({ method: 'GET' }),
            expect.any(Number),
            'json',
            uncachedInteraction,
          ],
        ]);
      },
    );

    it('keeps a completed interaction in the cache', async () => {
      const deleteFromCache = vi.fn().mockResolvedValue(undefined);
      mockFetchWithCache.mockResolvedValue({ ...completedText, deleteFromCache } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: { apiKey: 'test-key' },
      });

      const result = await provider.callApi('Plan the next move');

      expect(result).toMatchObject({ output: 'robot plan', cached: false });
      expect(result.tokenUsage).toMatchObject({ total: 30, numRequests: 1 });
      expect(deleteFromCache).not.toHaveBeenCalled();
    });
  });

  it('forwards native multimodal input and prompt-level interaction overrides', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'interaction-2',
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://video.example/2' }],
          },
        ],
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30 },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'base-key', apiBaseUrl: 'https://proxy.example/google' },
    });
    const input = [
      { type: 'image', mime_type: 'image/jpeg', data: 'aW1hZ2U=' },
      { type: 'text', text: 'Animate this image' },
    ];

    const result = await provider.callApi(JSON.stringify(input), {
      bustCache: true,
      prompt: { config: { aspectRatio: '16:9', previousInteractionId: 'interaction-1' } },
    } as any);

    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://proxy.example/google/v1beta/interactions',
      expect.objectContaining({
        body: JSON.stringify({
          model: 'gemini-omni-flash-preview',
          input,
          response_format: { type: 'video', aspect_ratio: '16:9' },
          previous_interaction_id: 'interaction-1',
          background: false,
          stream: false,
        }),
      }),
      expect.any(Number),
      'json',
      uncachedInteraction,
    );
    expect(mockStoreBlob).not.toHaveBeenCalled();
    expect(result.video?.url).toBe('https://video.example/2');
    expect(result.video?.aspectRatio).toBe('16:9');
    expect(result.cost).toBeCloseTo((10 * 1.5 + 20 * 9) / 1e6, 12);
  });

  it.each([
    {
      name: 'an explicit API key',
      config: { apiKey: 'vertex-express-key' },
      env: undefined,
    },
    {
      name: 'expressMode with VERTEX_API_KEY',
      config: { expressMode: true },
      env: { VERTEX_API_KEY: 'vertex-express-key' },
    },
    {
      name: 'expressMode overriding projectId with VERTEX_API_KEY',
      config: { expressMode: true, projectId: 'configured-project' },
      env: { VERTEX_API_KEY: 'vertex-express-key' },
    },
    {
      name: 'expressMode overriding googleAuthOptions.projectId',
      config: { expressMode: true, googleAuthOptions: { projectId: 'configured-project' } },
      env: { VERTEX_API_KEY: 'vertex-express-key' },
    },
    {
      name: 'an explicit API key overriding googleAuthOptions.projectId',
      config: {
        apiKey: 'vertex-express-key',
        googleAuthOptions: { projectId: 'configured-project' },
      },
      env: undefined,
    },
  ])('uses Vertex Express authentication for Robotics with $name', async ({ config, env }) => {
    const oauthSpy = vi
      .spyOn(GoogleAuthManager, 'getOAuthClient')
      .mockRejectedValue(new Error('OAuth must not run for Vertex Express'));
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'Move forward.' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: { vertexai: true, ...config },
      env,
    });

    const result = await provider.callApi('Move the block.');

    expect(result.error).toBeUndefined();
    expect(oauthSpy).not.toHaveBeenCalled();
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/interactions',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Api-Revision': '2026-05-20',
          'x-goog-api-key': 'vertex-express-key',
        }),
      }),
      expect.any(Number),
      'json',
      cacheableInteraction,
    );
  });

  it('prefers provider-scoped GOOGLE_API_KEY over process VERTEX_API_KEY for Vertex Express', async () => {
    vi.stubEnv('VERTEX_API_KEY', 'ambient-vertex-key');
    const oauthSpy = vi
      .spyOn(GoogleAuthManager, 'getOAuthClient')
      .mockRejectedValue(new Error('OAuth must not run for Vertex Express'));
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: { vertexai: true },
      env: { GOOGLE_API_KEY: 'provider-google-key' },
    });

    const result = await provider.callApi('Move the block.');

    expect(result.error).toBeUndefined();
    expect(oauthSpy).not.toHaveBeenCalled();
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/interactions',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-goog-api-key': 'provider-google-key' }),
      }),
      expect.any(Number),
      'json',
      cacheableInteraction,
    );
  });

  it('accepts provider-scoped global for Vertex Express over process VERTEX_REGION', async () => {
    vi.stubEnv('VERTEX_REGION', 'europe-west1');
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: { vertexai: true, apiKey: 'vertex-express-key' },
      env: { GOOGLE_CLOUD_LOCATION: 'global' },
    });

    const result = await provider.callApi('Move the block.');

    expect(result.error).toBeUndefined();
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/interactions',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-goog-api-key': 'vertex-express-key' }),
      }),
      expect.any(Number),
      'json',
      cacheableInteraction,
    );
  });

  it('uses provider-scoped VERTEX_API_KEY with global region for Vertex Express', async () => {
    const oauthSpy = vi
      .spyOn(GoogleAuthManager, 'getOAuthClient')
      .mockRejectedValue(new Error('OAuth must not run for Vertex Express'));
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: { vertexai: true, region: 'global' },
      env: { VERTEX_API_KEY: 'provider-vertex-key' },
    });

    const result = await provider.callApi('Move the block.');

    expect(result.error).toBeUndefined();
    expect(oauthSpy).not.toHaveBeenCalled();
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/interactions',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-goog-api-key': 'provider-vertex-key' }),
      }),
      expect.any(Number),
      'json',
      cacheableInteraction,
    );
  });

  it.each([
    {
      apiKeyName: 'VERTEX_API_KEY',
      apiKey: 'process-vertex-key',
      regionName: 'VERTEX_REGION',
    },
    {
      apiKeyName: 'GOOGLE_API_KEY',
      apiKey: 'process-google-key',
      regionName: 'GOOGLE_CLOUD_LOCATION',
    },
  ])(
    'uses process-scoped $apiKeyName with process-scoped global $regionName for Vertex Express',
    async ({ apiKeyName, apiKey, regionName }) => {
      vi.stubEnv(apiKeyName, apiKey);
      vi.stubEnv(regionName, 'global');
      const oauthSpy = vi
        .spyOn(GoogleAuthManager, 'getOAuthClient')
        .mockRejectedValue(new Error('OAuth must not run for Vertex Express'));
      mockFetchWithCache.mockResolvedValue({
        data: {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        id: 'vertex:gemini-robotics-er-2-preview',
        config: { vertexai: true },
      });

      const result = await provider.callApi('Move the block.');

      expect(result.error).toBeUndefined();
      expect(oauthSpy).not.toHaveBeenCalled();
      expect(mockFetchWithCache).toHaveBeenCalledWith(
        'https://aiplatform.googleapis.com/v1beta1/interactions',
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-goog-api-key': apiKey }),
        }),
        expect.any(Number),
        'json',
        cacheableInteraction,
      );
    },
  );

  it('keeps an explicit project on Vertex OAuth despite provider-scoped VERTEX_API_KEY', async () => {
    const endpoint =
      'https://aiplatform.googleapis.com/v1beta1/projects/configured-project/locations/global/interactions';
    const getRequestHeaders = vi
      .fn()
      .mockResolvedValue(new Headers({ Authorization: 'Bearer vertex-token' }));
    const getOAuthClient = vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
      client: {
        getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }),
        getRequestHeaders,
      },
      projectId: 'detected-project',
    });
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: { vertexai: true, projectId: 'configured-project' },
      env: { VERTEX_API_KEY: 'provider-vertex-key' },
    });

    const result = await provider.callApi('Move the block.');

    expect(result.error).toBeUndefined();
    expect(getOAuthClient).toHaveBeenCalledTimes(1);
    expect(getRequestHeaders).toHaveBeenCalledWith(endpoint);
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer vertex-token' }),
      }),
      expect.any(Number),
      'json',
      cacheableInteraction,
    );
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(request.headers).not.toHaveProperty('x-goog-api-key');
  });

  it.each([
    { name: 'projectId', googleAuthOptions: { projectId: 'auth-project' }, env: undefined },
    {
      name: 'keyFile',
      googleAuthOptions: { keyFile: '/test/service-account.json' },
      env: undefined,
    },
    { name: 'authClient', googleAuthOptions: { authClient: new OAuth2Client() }, env: undefined },
    {
      name: 'projectId with provider-scoped VERTEX_API_KEY',
      googleAuthOptions: { projectId: 'auth-project' },
      env: { VERTEX_API_KEY: 'provider-vertex-key' },
    },
  ])(
    'keeps googleAuthOptions.$name on Vertex OAuth despite an unrelated API key',
    async ({ googleAuthOptions, env }) => {
      vi.stubEnv('GOOGLE_API_KEY', 'unrelated-key');
      vi.stubEnv('VERTEX_API_KEY', '');
      vi.stubEnv('VERTEX_PROJECT_ID', '');
      vi.stubEnv('GOOGLE_PROJECT_ID', '');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      const endpoint =
        'https://aiplatform.googleapis.com/v1beta1/projects/auth-project/locations/global/interactions';
      const getRequestHeaders = vi.fn().mockResolvedValue(
        new Headers({
          Authorization: 'Bearer vertex-token',
          'x-goog-user-project': 'quota-project',
        }),
      );
      const getOAuthClient = vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
        client: {
          getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }),
          getRequestHeaders,
        },
        projectId: 'auth-project',
      });
      mockFetchWithCache.mockResolvedValue({
        data: {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: { vertexai: true, googleAuthOptions },
        env,
      });

      const result = await provider.callApi('Move the block.');

      expect(result.error).toBeUndefined();
      expect(getOAuthClient).toHaveBeenCalledExactlyOnceWith({
        credentials: undefined,
        googleAuthOptions,
        keyFilename: undefined,
        scopes: undefined,
      });
      expect(getRequestHeaders).toHaveBeenCalledWith(endpoint);
      expect(mockFetchWithCache).toHaveBeenCalledWith(
        endpoint,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer vertex-token',
            'x-goog-user-project': 'quota-project',
          }),
        }),
        expect.any(Number),
        'json',
        cacheableInteraction,
      );
      expect(mockFetchWithCache.mock.calls[0]?.[1]?.headers).not.toHaveProperty('x-goog-api-key');
    },
  );

  it('keeps a provider-scoped project on Vertex OAuth despite provider-scoped VERTEX_API_KEY', async () => {
    const endpoint =
      'https://aiplatform.googleapis.com/v1beta1/projects/provider-project/locations/global/interactions';
    const getRequestHeaders = vi
      .fn()
      .mockResolvedValue(new Headers({ Authorization: 'Bearer vertex-token' }));
    const getOAuthClient = vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
      client: {
        getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }),
        getRequestHeaders,
      },
      projectId: 'detected-project',
    });
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: { vertexai: true },
      env: {
        VERTEX_API_KEY: 'provider-vertex-key',
        GOOGLE_CLOUD_PROJECT: 'provider-project',
      },
    });

    const result = await provider.callApi('Move the block.');

    expect(result.error).toBeUndefined();
    expect(getOAuthClient).toHaveBeenCalledTimes(1);
    expect(getRequestHeaders).toHaveBeenCalledWith(endpoint);
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer vertex-token' }),
      }),
      expect.any(Number),
      'json',
      cacheableInteraction,
    );
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(request.headers).not.toHaveProperty('x-goog-api-key');
  });

  for (const { conflictingField, conflictingValue } of [
    { conflictingField: 'projectId', conflictingValue: 'configured-project' },
    { conflictingField: 'region', conflictingValue: 'global' },
  ]) {
    it(`rejects strict explicit apiKey with ${conflictingField}`, () => {
      expect(
        () =>
          new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
            config: {
              vertexai: true,
              apiKey: 'vertex-express-key',
              [conflictingField]: conflictingValue,
              strictMutualExclusivity: true,
            },
          }),
      ).toThrow('Project/location and API key are mutually exclusive');
    });
  }

  it.each([
    { name: 'provider-scoped', env: { GOOGLE_API_KEY: 'unrelated-key' } },
    { name: 'process-scoped', env: undefined },
  ])(
    'keeps project and regional Vertex OAuth when an unrelated $name GOOGLE_API_KEY exists',
    async ({ name, env }) => {
      if (name === 'process-scoped') {
        vi.stubEnv('GOOGLE_API_KEY', 'unrelated-key');
      }
      const endpoint =
        'https://europe-west1-aiplatform.googleapis.com/v1beta1/projects/configured-project/locations/europe-west1/interactions';
      const oauthHeaders = new Headers({
        Authorization: 'Bearer vertex-token',
        'x-goog-user-project': 'quota-project',
      });
      const getRequestHeaders = vi.fn().mockResolvedValue(oauthHeaders);
      const getOAuthClient = vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
        client: {
          getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }),
          getRequestHeaders,
        },
        projectId: 'detected-project',
      });
      mockFetchWithCache.mockResolvedValue({
        data: {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Move forward.' }] }],
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        id: 'vertex:gemini-robotics-er-2-preview',
        config: {
          vertexai: true,
          projectId: 'configured-project',
          region: 'europe-west1',
        },
        env,
      });

      const result = await provider.callApi('Move the block.');

      expect(result.error).toBeUndefined();
      expect(getOAuthClient).toHaveBeenCalledTimes(1);
      expect(getRequestHeaders).toHaveBeenCalledWith(endpoint);
      expect(mockFetchWithCache).toHaveBeenCalledWith(
        endpoint,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer vertex-token',
            'x-goog-user-project': 'quota-project',
          }),
        }),
        expect.any(Number),
        'json',
        cacheableInteraction,
      );
      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(request.headers).not.toHaveProperty('x-goog-api-key');
    },
  );

  it.each([
    {
      name: 'provider-scoped GOOGLE_CLOUD_PROJECT',
      env: { GOOGLE_API_KEY: 'unrelated-key', GOOGLE_CLOUD_PROJECT: 'provider-project' },
      processEnv: {},
      endpoint:
        'https://aiplatform.googleapis.com/v1beta1/projects/provider-project/locations/global/interactions',
    },
    {
      name: 'process-scoped GOOGLE_CLOUD_PROJECT',
      env: undefined,
      processEnv: {
        GOOGLE_API_KEY: 'unrelated-key',
        GOOGLE_CLOUD_PROJECT: 'process-project',
      },
      endpoint:
        'https://aiplatform.googleapis.com/v1beta1/projects/process-project/locations/global/interactions',
    },
    {
      name: 'provider-scoped GOOGLE_CLOUD_LOCATION',
      env: { GOOGLE_API_KEY: 'unrelated-key', GOOGLE_CLOUD_LOCATION: 'europe-west1' },
      processEnv: {},
      endpoint:
        'https://europe-west1-aiplatform.googleapis.com/v1beta1/projects/detected-project/locations/europe-west1/interactions',
    },
    {
      name: 'process-scoped GOOGLE_CLOUD_LOCATION',
      env: undefined,
      processEnv: {
        GOOGLE_API_KEY: 'unrelated-key',
        GOOGLE_CLOUD_LOCATION: 'europe-west1',
      },
      endpoint:
        'https://europe-west1-aiplatform.googleapis.com/v1beta1/projects/detected-project/locations/europe-west1/interactions',
    },
  ])(
    'treats $name as Vertex OAuth intent despite an unrelated API key',
    async ({ env, processEnv, endpoint }) => {
      vi.stubEnv('VERTEX_API_KEY', '');
      for (const [name, value] of Object.entries(processEnv)) {
        vi.stubEnv(name, value);
      }
      const getRequestHeaders = mockVertexTextInteraction();
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        id: 'vertex:gemini-robotics-er-2-preview',
        config: { vertexai: true },
        env,
      });

      const result = await provider.callApi('Move the block.');

      expect(result.error).toBeUndefined();
      expect(GoogleAuthManager.getOAuthClient).toHaveBeenCalledTimes(1);
      expect(getRequestHeaders).toHaveBeenCalledWith(endpoint);
      expect(mockFetchWithCache).toHaveBeenCalledWith(
        endpoint,
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer vertex-token' }),
        }),
        expect.any(Number),
        'json',
        cacheableInteraction,
      );
      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(request.headers).not.toHaveProperty('x-goog-api-key');
    },
  );

  it.each([
    {
      name: 'the us multi-region',
      config: { region: 'us' },
      env: {},
      region: 'us',
      host: 'aiplatform.us.rep.googleapis.com',
    },
    {
      name: 'the configured eu multi-region over a provider-scoped region',
      config: { region: 'eu' },
      env: { VERTEX_REGION: 'us' },
      region: 'eu',
      host: 'aiplatform.eu.rep.googleapis.com',
    },
    {
      name: 'a provider-scoped GOOGLE_CLOUD_LOCATION over the process region',
      config: {},
      env: { GOOGLE_CLOUD_LOCATION: 'us-central1' },
      region: 'us-central1',
      host: 'us-central1-aiplatform.googleapis.com',
    },
    {
      name: 'a provider-scoped multi-region over the process region',
      config: {},
      env: { VERTEX_REGION: 'eu' },
      region: 'eu',
      host: 'aiplatform.eu.rep.googleapis.com',
    },
    {
      name: 'apiBaseUrl over apiHost and a provider-scoped host',
      config: { region: 'us', apiBaseUrl: 'https://base.example/proxy/', apiHost: 'host.example' },
      env: { VERTEX_API_HOST: 'env.example' },
      region: 'us',
      host: 'base.example/proxy',
    },
    {
      name: 'apiHost over a provider-scoped host',
      config: { region: 'eu', apiHost: 'host.example' },
      env: { VERTEX_API_HOST: 'env.example' },
      region: 'eu',
      host: 'host.example',
    },
    {
      name: 'a provider-scoped host over the multi-region default',
      config: { region: 'us' },
      env: { VERTEX_API_HOST: 'https://env.example/' },
      region: 'us',
      host: 'env.example',
    },
  ])(
    'resolves the Vertex Interactions endpoint using $name',
    async ({ config, env, region, host }) => {
      vi.stubEnv('VERTEX_REGION', 'europe-west1');
      const getRequestHeaders = mockVertexTextInteraction();
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: { vertexai: true, projectId: 'configured-project', ...config },
        env,
      });

      const result = await provider.callApi('Move the block.');

      const endpoint = `https://${host}/v1beta1/projects/configured-project/locations/${region}/interactions`;
      expect(result.error).toBeUndefined();
      expect(getRequestHeaders).toHaveBeenCalledWith(endpoint);
      expect(mockFetchWithCache).toHaveBeenCalledWith(
        endpoint,
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer vertex-token' }),
        }),
        expect.any(Number),
        'json',
        cacheableInteraction,
      );
    },
  );

  it.each([
    { name: 'config', config: { previousInteractionId: 'interaction-0' } },
    {
      name: 'a snake_case passthrough key',
      config: { passthrough: { previous_interaction_id: 'interaction-0' } },
    },
    {
      name: 'a camelCase passthrough key',
      config: { passthrough: { previousInteractionId: 'interaction-0' } },
    },
  ])('forwards an explicitly stored Vertex Omni follow-up from $name', async ({ config }) => {
    vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
      client: { getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }) },
      projectId: 'configured-project',
    });
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'interaction-1',
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'video', data: 'dmlkZW8=' }] }],
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { vertexai: true, projectId: 'configured-project', store: true, ...config },
    });

    const result = await provider.callApi('Make it brighter');

    expect(result.error).toBeUndefined();
    expect(result.metadata?.interactionId).toBe('interaction-1');
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/projects/configured-project/locations/global/interactions',
      expect.any(Object),
      expect.any(Number),
      'json',
      uncachedInteraction,
    );
    const body = JSON.parse(
      (mockFetchWithCache.mock.calls[0]?.[1] as RequestInit).body as string,
    ) as Record<string, unknown>;
    expect(body.store).toBe(true);
    expect(body.previous_interaction_id).toBe('interaction-0');
    expect(body).not.toHaveProperty('previousInteractionId');
  });

  it.each([
    {
      name: 'AI Studio',
      providerConfig: { vertexai: false, apiKey: 'provider-key' },
      promptConfig: { vertexai: true },
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions',
      usesOAuth: false,
    },
    {
      name: 'Vertex',
      providerConfig: { vertexai: true, projectId: 'provider-project' },
      promptConfig: { vertexai: false, apiKey: 'prompt-key' },
      endpoint:
        'https://aiplatform.googleapis.com/v1beta1/projects/provider-project/locations/global/interactions',
      usesOAuth: true,
    },
  ])(
    'does not let a prompt switch the provider-scoped $name authentication mode',
    async (testCase) => {
      const oauthHeaders = new Headers({ Authorization: 'Bearer provider-token' });
      const getOAuthClient = vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValue({
        client: {
          getAccessToken: vi.fn().mockResolvedValue({ token: 'provider-token' }),
          getRequestHeaders: vi.fn().mockResolvedValue(oauthHeaders),
        },
        projectId: 'detected-project',
      });
      mockFetchWithCache.mockResolvedValue({
        data: {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'safe' }] }],
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: testCase.providerConfig,
      });

      const result = await provider.callApi('move the block', {
        prompt: { config: testCase.promptConfig },
      } as any);

      expect(result.error).toBeUndefined();
      expect(mockFetchWithCache).toHaveBeenCalledWith(
        testCase.endpoint,
        expect.any(Object),
        expect.any(Number),
        'json',
        cacheableInteraction,
      );
      expect(getOAuthClient).toHaveBeenCalledTimes(testCase.usesOAuth ? 1 : 0);
    },
  );
});
