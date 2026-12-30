import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import { VertexResponsesProvider } from '../../../src/providers/google/responses';
import { mockProcessEnv } from '../../util/utils';
import { createMockFetchResponse } from '../mockProviderResponses';

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cache')>()),
  fetchWithCache: vi.fn(),
}));

describe('Vertex Responses', () => {
  let restoreEnv: () => void;
  const getRequestHeaders = vi.fn();
  const response = {
    id: 'resp_vertex',
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hello from Google Cloud' }],
      },
    ],
    usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    restoreEnv = mockProcessEnv({
      GOOGLE_APPLICATION_CREDENTIALS: '/ambient.json',
      GOOGLE_CLOUD_PROJECT: undefined,
      GOOGLE_PROJECT_ID: undefined,
      VERTEX_PROJECT_ID: undefined,
      VERTEX_REGION: undefined,
      VERTEX_API_HOST: undefined,
      GOOGLE_CLOUD_LOCATION: undefined,
      OPENAI_API_KEY: 'unrelated-openai-key',
      OPENAI_API_HOST: 'unrelated.example',
      OPENAI_API_BASE_URL: 'https://unrelated.example/v1',
      OPENAI_ORGANIZATION: 'unrelated-org',
    });
    getRequestHeaders.mockResolvedValue(
      new Headers({ Authorization: 'Bearer google-token', 'x-goog-user-project': 'quota-project' }),
    );
    vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValue({
      client: { getRequestHeaders },
      projectId: 'credential-project',
    });
    vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse(response));
  });

  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it.each(['vertex:responses', 'vertex:responses:gpt-6-luna', 'vertex:gpt-6-luna'])(
    'sends the selected model for %s',
    async (id) => {
      const model = 'gpt-6-luna';
      const provider = await loadApiProvider(id, {
        options: { config: { projectId: 'project', model, passthrough: { model } } },
      });
      expect(await provider.callApi('Hello')).toMatchObject({ output: 'Hello from Google Cloud' });
      expect(JSON.parse(vi.mocked(fetchWithCache).mock.calls[0][1]!.body as string).model).toBe(
        model,
      );
    },
  );

  it('routes the Astra shorthand to Responses without a model override', async () => {
    const provider = await loadApiProvider('vertex:gpt-6.3-astra', {
      options: { config: { projectId: 'project' } },
    });
    await provider.callApi('Hello');
    expect(JSON.parse(vi.mocked(fetchWithCache).mock.calls[0][1]!.body as string)).toMatchObject({
      model: 'gpt-6.3-astra',
    });
  });

  it.each([{ model: 'other' }, { passthrough: { model: 'other' } }])(
    'rejects prompt-level overrides before sending: %j',
    async (config) => {
      const provider = new VertexResponsesProvider('gpt-6-luna', {
        config: { projectId: 'project' },
      });
      await expect(
        provider.callApi('Hello', { vars: {}, prompt: { raw: 'Hello', label: 'Hello', config } }),
      ).rejects.toThrow(/must match/);
      expect(fetchWithCache).not.toHaveBeenCalled();
    },
  );

  it('uses the publisher Responses endpoint and preserves reasoning, tools, and usage', async () => {
    const tools = [
      { type: 'function' as const, name: 'lookup', parameters: { type: 'object', properties: {} } },
    ];
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: {
        projectId: 'customer-project',
        max_output_tokens: 100,
        reasoning: { effort: 'low' },
        response_format: { type: 'json_object' },
        store: false,
        tools,
      },
    });

    const result = await provider.callApi('Hello');

    expect(result).toMatchObject({
      output: 'Hello from Google Cloud',
      tokenUsage: { prompt: 12, completion: 6, total: 18 },
    });
    expect(result.cost).toBeUndefined();
    const [url, , , , bustCache] = vi.mocked(fetchWithCache).mock.calls[0];
    const request = vi.mocked(fetchWithCache).mock.calls[0][1]!;
    expect(url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/customer-project/locations/global/publishers/openai/v1/responses',
    );
    expect(JSON.parse(request.body as string)).toMatchObject({
      model: 'gpt-6-luna',
      input: 'Hello',
      max_output_tokens: 100,
      reasoning: { effort: 'low' },
      text: { format: { type: 'json_object' } },
      store: false,
      tools,
    });
    expect(request.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(request.getAuthHeaders).toEqual(expect.any(Function));
    expect(bustCache).toBe(true);
    expect(provider.id()).toBe('vertex:responses:gpt-6-luna');
  });

  it('refreshes Google auth for each HTTP attempt and preserves quota-project headers', async () => {
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'customer-project', keyFilename: '/credentials/service-account.json' },
    });
    await provider.callApi('Hello');
    const authenticate = vi.mocked(fetchWithCache).mock.calls[0][1]!.getAuthHeaders!;

    expect(Object.fromEntries(new Headers(await authenticate()))).toEqual({
      authorization: 'Bearer google-token',
      'x-goog-user-project': 'quota-project',
    });
    getRequestHeaders.mockResolvedValue(new Headers({ Authorization: 'Bearer refreshed-token' }));
    expect(new Headers(await authenticate()).get('authorization')).toBe('Bearer refreshed-token');
    expect(GoogleAuthManager.getOAuthClient).toHaveBeenCalledTimes(1);
    expect(GoogleAuthManager.getOAuthClient).toHaveBeenCalledWith(
      expect.objectContaining({ keyFilename: '/credentials/service-account.json' }),
      false,
    );
    expect(getRequestHeaders).toHaveBeenCalledWith(provider.getApiUrl());
    expect(getRequestHeaders).toHaveBeenCalledTimes(2);
  });

  it('keeps scoped credentials and background jobs separate even when the gateway reuses an ID', async () => {
    vi.mocked(GoogleAuthManager.getOAuthClient).mockImplementation(async (options) => ({
      client: {
        getRequestHeaders: () => ({
          Authorization:
            typeof options === 'object' ? options.env?.GOOGLE_APPLICATION_CREDENTIALS : '',
        }),
      },
      projectId: 'project',
    }));
    vi.mocked(fetchWithCache).mockImplementation(async (_url, request) => {
      const account = new Headers(await request!.getAuthHeaders!()).get('authorization');
      return createMockFetchResponse(
        request!.method === 'POST'
          ? { id: 'job-1', status: 'queued' }
          : {
              ...response,
              id: 'job-1',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: account }],
                },
              ],
            },
      );
    });
    const accounts = ['/one.json', '/two.json'];
    const results = await Promise.all(
      accounts.map((account) =>
        new VertexResponsesProvider('gpt-6-luna', {
          config: { apiBaseUrl: 'https://gateway.example/v1', background: true, cost: 0.01 },
          env: { GOOGLE_APPLICATION_CREDENTIALS: account },
        }).callApi('Hello'),
      ),
    );
    expect(results.map((result) => result.output)).toEqual(accounts);
    for (const result of results) {
      expect(result.cached).not.toBe(true);
      expect(result.cost).toBeCloseTo(0.18);
    }
    expect(fetchWithCache).toHaveBeenCalledTimes(4);
  });

  it('refuses to fall back to ambient ADC when the scoped credential path is empty', async () => {
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'project' },
      env: { GOOGLE_APPLICATION_CREDENTIALS: '' },
    });
    expect((await provider.callApi('Hello')).error).toContain('credential file path is empty');
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('passes the scoped quota project through real ADC client construction', async () => {
    vi.mocked(GoogleAuthManager.getOAuthClient).mockRestore();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-vertex-responses-'));
    const file = path.join(dir, 'adc.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'fixture-id',
        client_secret: 'fixture-secret',
        refresh_token: 'fixture-refresh-token',
        quota_project_id: 'file-quota',
      }),
    );
    try {
      const { UserRefreshClient } = await import('google-auth-library');
      vi.spyOn(UserRefreshClient.prototype, 'getRequestHeaders').mockImplementation(async function (
        this: InstanceType<typeof UserRefreshClient>,
      ) {
        return new Headers({ 'x-goog-user-project': this.quotaProjectId ?? '' });
      });
      const provider = new VertexResponsesProvider('gpt-6-luna', {
        config: { projectId: 'project' },
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: file,
          GOOGLE_CLOUD_QUOTA_PROJECT: 'scoped-quota',
        },
      });
      await provider.callApi('Hello');
      const authenticate = vi.mocked(fetchWithCache).mock.calls[0][1]!.getAuthHeaders!;
      expect(new Headers(await authenticate()).get('x-goog-user-project')).toBe('scoped-quota');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves explicitly configured auth options ahead of the scoped path', async () => {
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'project', googleAuthOptions: { keyFile: '/explicit.json' } },
      env: { GOOGLE_APPLICATION_CREDENTIALS: '/scoped.json' },
    });
    await provider.callApi('Hello');
    await vi.mocked(fetchWithCache).mock.calls[0][1]!.getAuthHeaders!();
    expect(GoogleAuthManager.getOAuthClient).toHaveBeenCalledWith(
      expect.objectContaining({
        googleAuthOptions: { keyFile: '/explicit.json' },
        keyFilename: undefined,
      }),
      false,
    );
  });

  it('can retry credential initialization after an authentication failure', async () => {
    vi.mocked(GoogleAuthManager.getOAuthClient).mockRejectedValueOnce(new Error('ADC unavailable'));
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'customer-project' },
    });
    await provider.callApi('Hello');
    const authenticate = vi.mocked(fetchWithCache).mock.calls[0][1]!.getAuthHeaders!;

    await expect(authenticate()).rejects.toThrow('ADC unavailable');
    expect(new Headers(await authenticate()).get('authorization')).toBe('Bearer google-token');
    expect(GoogleAuthManager.getOAuthClient).toHaveBeenCalledTimes(2);
  });

  it('does not acquire credentials for an aborted request', async () => {
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'customer-project' },
    });
    await provider.callApi('Hello');
    const authenticate = vi.mocked(fetchWithCache).mock.calls[0][1]!.getAuthHeaders!;
    await expect(authenticate(AbortSignal.abort())).rejects.toThrow();
    expect(GoogleAuthManager.getOAuthClient).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 503])(
    'returns HTTP %s errors without successful output',
    async (status) => {
      vi.mocked(fetchWithCache).mockResolvedValue(
        createMockFetchResponse({ error: { message: 'Google Cloud request failed' } }, { status }),
      );
      const provider = new VertexResponsesProvider('gpt-6-luna', {
        config: { projectId: 'customer-project' },
      });
      const result = await provider.callApi('Hello');
      expect(result.error).toContain('Google Cloud request failed');
      expect(result.output).toBeUndefined();
    },
  );

  it('reports transport timeouts as provider errors', async () => {
    vi.mocked(fetchWithCache).mockRejectedValue(new Error('Request timed out'));
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'customer-project' },
    });
    expect((await provider.callApi('Hello')).error).toContain('Request timed out');
  });

  it('uses provider-scoped project aliases before process-wide aliases', () => {
    const restoreProject = mockProcessEnv({ VERTEX_PROJECT_ID: 'ambient-project' });
    try {
      const provider = new VertexResponsesProvider('gpt-6-luna', {
        env: { GOOGLE_CLOUD_PROJECT: 'provider-project' },
      });
      expect(provider.getApiUrl()).toContain('/projects/provider-project/');
      const explicit = new VertexResponsesProvider('gpt-6-luna', {
        env: { GOOGLE_CLOUD_PROJECT: 'provider-project' },
        config: { projectId: 'explicit-project' },
      });
      expect(explicit.getApiUrl()).toContain('/projects/explicit-project/');
    } finally {
      restoreProject();
    }
  });

  it.each([
    [{ apiHost: 'proxy.example/' }, 'ambient.example', 'https://proxy.example'],
    [{}, 'scoped.example', 'https://scoped.example'],
  ] as const)(
    'keeps the configured Vertex host for shorthand GPT %j',
    async (config, host, root) => {
      const provider = await loadApiProvider('vertex:gpt-6.2-sol', {
        options: {
          env: { VERTEX_API_HOST: host },
          config: { projectId: 'p', headers: { 'X-Route': 'private' }, ...config },
        },
      });
      await provider.callApi('Hello');
      const [url, request] = vi.mocked(fetchWithCache).mock.calls[0];
      const baseUrl = `${root}/v1/projects/p/locations/global/publishers/openai/v1`;
      expect(url).toBe(`${baseUrl}/responses`);
      expect(request?.headers).toMatchObject({ 'X-Route': 'private' });
      await request!.getAuthHeaders!();
      expect(getRequestHeaders).toHaveBeenCalledWith(baseUrl);
    },
  );

  it.each([
    { apiHost: 'gateway.example/unsupported' },
    { apiHost: 'http://gateway.example' },
    { apiHost: '/relative/path' },
    { apiHost: 'https://private.example@wrong.example' },
    { apiBaseUrl: 'https://gateway.example/path?redirect=other' },
    { apiBaseUrl: 'ftp://gateway.example/' },
  ])('rejects invalid Vertex endpoints before authentication %j', (config) => {
    expect(
      () =>
        new VertexResponsesProvider('gpt-6-luna', {
          config: { projectId: 'p', ...config },
        }),
    ).toThrow(/Vertex.*endpoint/);
    expect(GoogleAuthManager.getOAuthClient).not.toHaveBeenCalled();
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('requires a project or an explicit endpoint', () => {
    expect(() => new VertexResponsesProvider('gpt-6-luna')).toThrow('config.projectId');
  });

  it('rejects a regional setting instead of silently sending to the global endpoint', () => {
    expect(
      () =>
        new VertexResponsesProvider('gpt-6-luna', {
          config: { projectId: 'customer-project', region: 'europe-west1' },
        }),
    ).toThrow('global endpoint');
  });

  it('cancels while resolving Google credentials', async () => {
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'customer-project' },
    });
    await provider.callApi('Hello');
    getRequestHeaders.mockReturnValue(new Promise(() => {}));
    const authenticate = vi.mocked(fetchWithCache).mock.calls[0][1]!.getAuthHeaders!;
    const controller = new AbortController();
    const pending = authenticate(controller.signal);
    const rejected = expect(pending).rejects.toThrow('Cancelled');
    controller.abort(new Error('Cancelled'));
    await rejected;
  });

  it('honors an explicit endpoint, label, headers, and custom token prices', async () => {
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      id: 'Google preview',
      env: { VERTEX_API_HOST: 'ambient.example' },
      config: {
        apiBaseUrl: 'https://gateway.example/google/v1/',
        headers: { 'X-Customer-Route': 'google' },
        cost: 0.01,
      },
    });
    expect(provider.id()).toBe('Google preview');
    expect((await provider.callApi('Hello')).cost).toBeCloseTo(0.18);
    expect(fetchWithCache).toHaveBeenCalledWith(
      'https://gateway.example/google/v1/responses',
      expect.objectContaining({
        headers: { 'Content-Type': 'application/json', 'X-Customer-Route': 'google' },
      }),
      expect.any(Number),
      'json',
      true,
      undefined,
    );
  });

  it.each([
    { pricing: { cost: 0.01 }, expectedCost: 0.18 },
    { pricing: { inputCost: 0.01, outputCost: 0.02 }, expectedCost: 0.24 },
  ])('excludes OpenAI hosted-tool fees with $pricing', async ({ pricing, expectedCost }) => {
    vi.mocked(fetchWithCache).mockResolvedValue(
      createMockFetchResponse({
        ...response,
        output: [
          ...response.output,
          { type: 'file_search_call' },
          { type: 'web_search_call', action: { type: 'search' } },
        ],
      }),
    );
    const provider = new VertexResponsesProvider('gpt-6-luna', {
      config: { projectId: 'customer-project', ...pricing },
    });

    expect((await provider.callApi('Hello')).cost).toBeCloseTo(expectedCost, 8);
  });
});
