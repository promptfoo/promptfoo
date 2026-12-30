import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import { GoogleDecisionsProvider } from '../../../src/providers/google/decisions';
import { mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cache')>()),
  fetchWithCache: vi.fn(),
}));

const id = 'vertex:decisions:gemini-decision-2';
const questions = { relevant: { type: 'noul', instructions: 'Is it relevant?' } };
const ok = { status: 200, statusText: 'OK', cached: false };
const mockFetch = vi.mocked(fetchWithCache);
const answer = { type: 'noul', confidence: 1, noul: 1 };
const usage = { total_input_tokens: 100, total_output_tokens: 0, total_tokens: 100 };

describe('Vertex Decisions', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = mockProcessEnv(
      { GOOGLE_API_KEY: 'studio-key', GOOGLE_CLOUD_PROJECT: 'project' },
      { clearPrefixes: ['VERTEX_', 'GOOGLE_', 'GEMINI_'] },
    );
    vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValue({
      projectId: 'detected',
      client: { getRequestHeaders: async () => new Headers({ authorization: 'Bearer adc-token' }) },
    });
    mockFetch
      .mockReset()
      .mockResolvedValue({ ...ok, data: { answers: { relevant: answer }, usage } });
  });

  afterEach(() => {
    mockFetch.mockReset();
    vi.restoreAllMocks();
    restoreEnv();
  });

  function load(config: Record<string, unknown> = {}) {
    return loadApiProvider(id, { options: { config: { questions, ...config } } });
  }

  it.each([
    [undefined, 'aiplatform.googleapis.com', 'standard', 0.1],
    ['us', 'aiplatform.us.rep.googleapis.com', 'priority', 0.198],
    ['eu', 'aiplatform.eu.rep.googleapis.com', 'standard', 0.11],
  ] as const)('sends an uncached OAuth request in %s', async (region, host, service_tier, rate) => {
    const provider = await load({ region, service_tier });
    expect(provider).toBeInstanceOf(GoogleDecisionsProvider);
    expect(provider.id()).toBe(id);
    expect((provider as GoogleDecisionsProvider).requiresApiKey()).toBe(false);
    const result = await provider.callApi('sample');
    expect(result.output).toEqual({ relevant: answer });
    expect(result.tokenUsage?.completion).toBe(0);
    expect(result.cost).toBeCloseTo((rate * 100) / 1e6, 12);
    const [url, request, , , bypassCache] = mockFetch.mock.calls[0];
    expect(url).toBe(
      `https://${host}/v1beta1/projects/project/locations/${region ?? 'global'}/decisions`,
    );
    expect(request?.redirect).toBe('error');
    const headers = new Headers(request?.headers);
    expect(headers.get('authorization')).toBe('Bearer adc-token');
    expect(headers.has('x-goog-user-project')).toBe(false);
    expect(headers.has('x-goog-api-key')).toBe(false);
    expect(headers.get('x-vertex-ai-llm-shared-request-type')).toBe(
      service_tier === 'priority' ? 'priority' : null,
    );
    expect(JSON.parse(request?.body as string)).toEqual({
      model: 'gemini-decision-2',
      input: 'sample',
      questions,
    });
    expect(bypassCache).toBe(true);
  });

  it.each([undefined, 'override'])(
    'uses the ADC quota project unless overridden with %s',
    async (quota) => {
      vi.mocked(GoogleAuthManager.getOAuthClient).mockResolvedValueOnce({
        projectId: 'detected',
        client: {
          getRequestHeaders: async () => ({
            authorization: 'Bearer adc-token',
            'x-goog-user-project': 'adc-quota',
          }),
        },
      });
      const headers = quota && { 'X-Goog-User-Project': quota };
      await (await load({ headers })).callApi('sample');
      expect(new Headers(mockFetch.mock.calls[0][1]?.headers).get('x-goog-user-project')).toBe(
        quota ?? 'adc-quota',
      );
    },
  );

  it.each([
    'vertex:gemini-decision-2',
    'vertex:decisions:gemini-decision-1',
    'vertex:decisions',
    'vertex:decisions:unknown',
    'vertex:chat:gemini-decision-2',
  ])('explains the supported route for %s', async (path) => {
    await expect(loadApiProvider(path)).rejects.toThrow(id);
  });

  it.each([
    { region: 'us-central1' },
    { headers: { Host: 'proxy.test' } },
    { projectId: '../other' },
    { apiBaseUrl: 'https://example.com' },
    { apiKey: 'wrong' },
    { service_tier: 'flex' },
    { service_tier: 'unsupported' },
    { apiVersion: 'v1beta' },
  ])('rejects unsupported configuration before OAuth: %j', async (config) => {
    expect((await (await load(config)).callApi('sample')).error).toMatch(/Vertex Decisions/);
    expect(GoogleAuthManager.getOAuthClient).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects Decision 1 on a directly constructed Vertex provider', async () => {
    const provider = new GoogleDecisionsProvider('gemini-decision-1', {
      config: { questions, vertexai: true },
    });
    expect((await provider.callApi('sample')).error).toContain(id);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns a safety error for a blocked input and redacts access tokens on API errors', async () => {
    const provider = await load();
    mockFetch.mockResolvedValueOnce({
      ...ok,
      data: { prompt_feedback: { block_reason: 'safety' } },
    });
    expect((await provider.callApi('sample')).error).toMatch(/blocked: safety/);
    mockFetch.mockResolvedValueOnce({
      ...ok,
      status: 403,
      data: { error: { message: 'bad adc-token' } },
    });
    expect((await provider.callApi('sample')).error).toMatch(/bad \[REDACTED\]/);
  });

  it('protects credential details and respects cancellation while obtaining credentials', async () => {
    const provider = await load();
    vi.mocked(GoogleAuthManager.getOAuthClient).mockRejectedValueOnce(
      new Error('private credential data'),
    );
    const failure = await provider.callApi('sample');
    expect(failure.error).toContain('authentication failed');
    expect(failure.error).not.toContain('private credential data');
    vi.mocked(GoogleAuthManager.getOAuthClient).mockResolvedValueOnce({
      projectId: 'detected',
      client: { getRequestHeaders: async () => ({ authorization: 'Bearer private\ntoken' }) },
    });
    expect((await provider.callApi('sample')).error).toBe(failure.error);
    const controller = new AbortController();
    vi.mocked(GoogleAuthManager.getOAuthClient).mockReturnValueOnce(new Promise(() => {}));
    const result = provider.callApi('sample', undefined, { abortSignal: controller.signal });
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('uses the processed tier when a priority request runs at the standard rate', async () => {
    const provider = await load({ service_tier: 'priority' });
    mockFetch.mockResolvedValueOnce({
      ...ok,
      headers: { 'X-Gemini-Service-Tier': 'standard' },
      data: { answers: { relevant: answer }, usage },
    });
    expect((await provider.callApi('sample')).cost).toBeCloseTo(0.00001, 12);
  });

  it('supports an explicit project and cost with the stable API and zero probabilities', async () => {
    const provider = await load({ projectId: 'explicit', inputCost: 0.003, apiVersion: 'v1' });
    mockFetch.mockResolvedValueOnce({
      ...ok,
      data: { answers: { relevant: { ...answer, noul: 0 } }, usage },
    });
    const result = await provider.callApi('sample');
    expect(mockFetch.mock.calls[0][0]).toContain('/v1/projects/explicit/');
    expect(result.output).toMatchObject({ relevant: { noul: 0 } });
    expect(result.cost).toBeCloseTo(0.3);
  });
});
