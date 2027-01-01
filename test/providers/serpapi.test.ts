import { aroundEach, expect, it, vi } from 'vitest';
import { getCache } from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { SerpApiProvider } from '../../src/providers/serpapi';
import { isProviderResponseRateLimited } from '../../src/scheduler/types';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { checkProviderApiKeys } from '../../src/util/provider';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';

const http = mockHttp('SERPAPI_');
aroundEach(withCompletedCache);
const provider = (engine = 'google_light') =>
  new SerpApiProvider(engine, { config: { apiKey: 'fixture' } });
const success = {
  search_metadata: { id: 'search-1', status: 'Success' },
  search_information: { organic_results_state: 'Results for exact spelling' },
  organic_results: [
    { position: 1, title: 'Docs', link: 'https://example.com/docs', snippet: 'A guide.' },
  ],
};
const empty = {
  search_metadata: { id: 'search-2', status: 'Success' },
  search_information: { organic_results_state: 'Fully empty' },
  error: "Google hasn't returned any results for this query.",
};

it('sends the query and engine parameters and returns organic results', async () => {
  http.mockResolvedValueOnce(Response.json(success));
  const api = await loadApiProvider('serpapi:search_index', {
    env: { SERPAPI_API_KEY: 'suite-key' },
    options: {
      env: { SERPAPI_API_KEY: 'provider-key' },
      config: { params: { gl: 'us', num: 5, engine: 'google', output: 'html' } },
    },
  });
  expect(api.id()).toBe('serpapi:search_index');
  const result = await api.callApi('R&D "exact" + 日本');
  const [request] = http.mock.calls[0];
  const url = new URL(request.url);
  expect(url.origin + url.pathname).toBe('https://serpapi.com/search.json');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    engine: 'search_index',
    q: 'R&D "exact" + 日本',
    output: 'json',
    gl: 'us',
    num: '5',
    api_key: 'provider-key',
  });
  expect(request.redirect).toBe('error');
  expect(result).toMatchObject({
    cached: false,
    output: [{ title: 'Docs', link: 'https://example.com/docs', snippet: 'A guide.' }],
    metadata: { searchId: 'search-1' },
  });
  expect(await api.callApi('R&D "exact" + 日本')).toMatchObject({
    cached: true,
    output: result.output,
  });
  expect(http).toHaveBeenCalledOnce();
});

it('uses prompt-level parameters and honors bustCache', async () => {
  http.mockImplementation(async () => Response.json(success));
  const context = {
    vars: {},
    prompt: { raw: 'query', label: 'query', config: { params: { gl: 'de' } } },
    bustCache: true,
  };
  await provider().callApi('query', context);
  expect((await provider().callApi('query', context)).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(2);
  expect(new URL(http.mock.calls[0][0].url).searchParams.get('gl')).toBe('de');
});

it('links patents that have no web link', async () => {
  const patent = { title: 'Patent', patent_link: 'https://patents.google.com/patent/US1/en' };
  http.mockResolvedValueOnce(Response.json({ ...success, organic_results: [patent] }));
  expect((await provider('google_patents').callApi('query')).output).toEqual([
    { title: 'Patent', link: patent.patent_link },
  ]);
});

it.each([empty, { ...success, organic_results: [] }])(
  'returns an empty array when nothing matches',
  async (body) => {
    http.mockResolvedValueOnce(Response.json(body));
    const result = await provider().callApi('query');
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual([]);
  },
);

it.each([
  [{ error: 'Unsupported `foo` engine.' }, 200, 'SerpApi error: Unsupported `foo` engine.'],
  [
    { ...empty, search_metadata: { status: 'Error' }, error: 'Failed.' },
    200,
    'SerpApi error: Failed.',
  ],
  [{ ...success, search_metadata: { status: 'Error' } }, 200, 'SerpApi error: Search failed.'],
  [
    { search_metadata: { status: 'Success' }, images_results: [] },
    200,
    'SerpApi error: google_light returned no organic_results.',
  ],
  [null, 200, 'SerpApi error: google_light returned no organic_results.'],
  [{ error: { code: 'blocked' } }, 200, 'SerpApi error: {"code":"blocked"}'],
  [{ error: 'Invalid API key.' }, 401, 'SerpApi error: HTTP 401 Invalid API key.'],
])('reports a failed search: %j', async (body, status, error) => {
  http.mockResolvedValueOnce(Response.json(body, { status }));
  expect(await provider().callApi('query')).toEqual({ error });
});

it('does not cache a failed search that includes results', async () => {
  http
    .mockResolvedValueOnce(Response.json({ ...success, search_metadata: { status: 'Error' } }))
    .mockResolvedValueOnce(Response.json(success));
  expect((await provider().callApi('query')).error).toBeDefined();
  expect(await provider().callApi('query')).toMatchObject({ cached: false, output: [{}] });
});

it.each([
  ['Your account has run out of searches.', 'quota', false],
  ['Hourly throughput limit exceeded.', 'rate_limit', true],
])('classifies HTTP 429 %s', async (message, rateLimitKind, retryable) => {
  http.mockResolvedValueOnce(Response.json({ error: message }, { status: 429 }));
  const result = await withFetchRetryContext(0, () => provider().callApi('query'));
  expect(result.error).toContain(message);
  expect(result.metadata).toMatchObject({ rateLimitKind, http: { status: 429 } });
  expect(isProviderResponseRateLimited(result, undefined)).toBe(retryable);
});

it.each([
  [{ error: { message: 'Slow down.' } }, 'Slow down.'],
  [null, 'HTTP 429'],
  ['Slow down.', 'HTTP 429'],
])('reports HTTP 429 with the gateway body %j', async (body, message) => {
  http.mockResolvedValueOnce(Response.json(body, { status: 429 }));
  const result = await withFetchRetryContext(0, () => provider().callApi('query'));
  expect(result.error).toContain(message);
  expect(result.metadata).toMatchObject({ rateLimitKind: 'rate_limit' });
});

it('returns only rate limit headers, without the key', async () => {
  const apiKey = 'k/e+y';
  const url = `https://serpapi.com/search.json?api_key=${encodeURIComponent(apiKey)}`;
  http.mockResolvedValueOnce(
    Response.json(
      { error: 'Slow down.' },
      {
        status: 429,
        statusText: `Limited ${url}`,
        headers: {
          'content-location': url,
          'retry-after': '3',
          'x-ratelimit-limit': `10 ${apiKey}`,
          'x-ratelimit-remaining': '0',
        },
      },
    ),
  );
  const api = new SerpApiProvider('google', { config: { apiKey } });
  const result = await withFetchRetryContext(0, () => api.callApi('query'));
  expect(result.metadata?.http).toEqual({
    status: 429,
    statusText: 'Limited https://serpapi.com/search.json?api_key=[REDACTED]',
    headers: {
      'retry-after': '3',
      'x-ratelimit-limit': '10 [REDACTED]',
      'x-ratelimit-remaining': '0',
    },
  });
  expect(result.error).not.toContain(encodeURIComponent(apiKey));
});

it('stores only the fields it reads, without the key', async () => {
  const apiKey = 'k/e+y';
  const url = `https://serpapi.com/search.json?api_key=${encodeURIComponent(apiKey)}`;
  const body = {
    ...success,
    search_metadata: { ...success.search_metadata, json_endpoint: url },
    organic_results: [{ title: apiKey, link: url, snippet: 'A guide.', serpapi_link: url }],
  };
  http.mockResolvedValueOnce(
    Response.json(body, { statusText: url, headers: { 'content-location': url } }),
  );
  const store = vi.spyOn(getCache().stores[0], 'set');
  const api = new SerpApiProvider('google', { config: { apiKey } });
  const { output } = await api.callApi('query');
  expect(store).toHaveBeenCalledOnce();
  const [key, value] = store.mock.calls[0];
  store.mockRestore();
  const redactedUrl = 'https://serpapi.com/search.json?api_key=[REDACTED]';
  expect(output).toEqual([{ title: '[REDACTED]', link: redactedUrl, snippet: 'A guide.' }]);
  expect(JSON.parse(String(value))).toEqual({
    data: {
      search_metadata: { id: 'search-1', status: 'Success' },
      search_information: { organic_results_state: 'Results for exact spelling' },
      organic_results: output,
    },
    status: 200,
    statusText: redactedUrl,
    headers: {},
    latencyMs: expect.any(Number),
  });
  expect(key).not.toContain(apiKey);
  expect(await api.callApi('query')).toMatchObject({ cached: true, output });
});

it('caches each query and parameter set separately', async () => {
  http.mockImplementation(async () => Response.json(success));
  const withParams = (params: Record<string, string>) =>
    new SerpApiProvider('google', { config: { apiKey: 'fixture', params } });
  await withParams({ gl: 'us', hl: 'en' }).callApi('query');
  expect((await withParams({ hl: 'en', gl: 'us' }).callApi('query')).cached).toBe(true);
  expect((await withParams({ gl: 'de', hl: 'en' }).callApi('query')).cached).toBe(false);
  expect((await withParams({ gl: 'us', hl: 'en' }).callApi('other')).cached).toBe(false);
  expect((await provider('bing').callApi('query')).cached).toBe(false);
});

it('keeps every encoding of the key out of errors and logs', async () => {
  const apiKey = "k/e+y s=3'~";
  const forms = [apiKey, encodeURIComponent(apiKey), 'k%2Fe%2By+s%3D3%27%7E'];
  const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(logger, level).mockImplementation(() => {}),
  );
  const api = new SerpApiProvider('google', { config: { apiKey } });
  const failures = [
    () => http.mockRejectedValueOnce(new Error('failed', { cause: new Error(forms.join(' ')) })),
    () => http.mockImplementationOnce(async ({ url }) => Promise.reject(new Error(url))),
    () => http.mockImplementationOnce(async ({ url }) => new Response(url)),
    () => http.mockResolvedValueOnce(Response.json({ error: forms.join(' ') })),
    () => http.mockResolvedValueOnce(Response.json({ error: forms.join(' ') }, { status: 429 })),
  ];
  for (const failure of failures) {
    failure();
    const result = await withFetchRetryContext(0, () => api.callApi('query'));
    expect(result.error).toContain('REDACTED');
    for (const form of forms) {
      expect(JSON.stringify(result)).not.toContain(form);
    }
  }
  http.mockResolvedValueOnce(Response.json(success));
  await api.callApi('query');
  const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
  logs.forEach((log) => log.mockRestore());
  for (const form of forms) {
    expect(logged).not.toContain(form);
  }
});

it('reports missing keys before evaluation and respects an explicit credential selector', async () => {
  const api = await loadApiProvider('serpapi:google');
  expect(checkProviderApiKeys([api]).get('SERPAPI_API_KEY')).toEqual(['serpapi:google']);
  await expect(api.callApi('query')).rejects.toThrow('SERPAPI_API_KEY');
  const alternate = new SerpApiProvider('google', {
    env: { SERPAPI_API_KEY: 'do-not-use' },
    config: { apiKeyEnvar: 'SERPAPI_ALT_KEY' },
  });
  await expect(alternate.callApi('query')).rejects.toThrow('SERPAPI_ALT_KEY');
  expect(http).not.toHaveBeenCalled();
});

it.each(['serpapi:', 'serpapi:google:light'])('rejects the invalid route %s', async (path) => {
  await expect(loadApiProvider(path)).rejects.toThrow('Use serpapi:<engine>');
});

it('forwards cancellation to the HTTP request', async () => {
  const controller = new AbortController();
  const pending = holdRequest(http);
  const result = provider().callApi('query', undefined, { abortSignal: controller.signal });
  const signal = await pending.started;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal.aborted).toBe(true);
});
