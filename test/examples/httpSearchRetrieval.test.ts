import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import logger from '../../src/logger';
import { HttpProvider } from '../../src/providers/http';
import { loadYaml } from '../../src/util/yamlLoad';
import { listen } from '../providers/http/receiver';
import { mockProcessEnv } from '../util/utils';

const example = new URL('../../examples/provider-http/search-retrieval/', import.meta.url);
const { createMockServer } = await import(new URL('mock-server.mjs', example).href);
const { default: reciprocalRank } = await import(new URL('reciprocal-rank.mjs', example).href);
const { providers, tests } = loadYaml(
  fs.readFileSync(new URL('promptfooconfig.yaml', example), 'utf8'),
) as {
  providers: { config: { url: string; transformResponse: string } }[];
  tests: { vars: { query: string; expectedSite?: string }; assert: { threshold: number }[] }[];
};

const KEY = 'test-key-never-logged';
const BODY = 'response-body-never-saved';
const thumbnail = 'data:image/png;base64,iVBORw0KGgo=';
const success = { search_metadata: { status: 'Success' } };
const noResults = "Google didn't return any results.";
const invalidList = 'organic_results is not a list';
const apiError = 'the API reported an error';

async function search(query: string, backend: http.Server = createMockServer()) {
  const origin = await listen(backend);
  const settings = providers[0].config;
  const provider = new HttpProvider('http', {
    config: {
      ...settings,
      url: origin + new URL(settings.url).pathname,
      transformResponse: settings.transformResponse.replace(
        'file://',
        `file://${fileURLToPath(example)}`,
      ),
    },
  });
  return withCacheEnabled(false, () => provider.callApi(query));
}

function respondWith(status: number, body: unknown) {
  return http.createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

beforeEach(() => mockProcessEnv({ SEARCHAPI_API_KEY: KEY }));
afterEach(() => vi.restoreAllMocks());

it.each([
  { test: tests[0], ranks: [1, 2], score: 1 },
  { test: tests[1], ranks: [1, 2, 3], score: 1 / 3 },
])('scores $test.vars.query by the rank of the expected site', async ({ test, ranks, score }) => {
  const { output, error } = await search(test.vars.query);

  expect(error).toBeUndefined();
  expect(output.map((result: { rank: number }) => result.rank)).toEqual(ranks);
  expect(reciprocalRank(output, test)).toBe(score);
  expect(score).toBeGreaterThanOrEqual(test.assert[0].threshold);
  expect(reciprocalRank(output, { vars: { expectedSite: 'missing.example' } })).toBe(0);
});

it('sends the query as a parameter and the key only in the authorization header', async () => {
  expect(providers[0].config.url).toBe('http://127.0.0.1:8787/api/v1/search');
  const requests: http.IncomingMessage[] = [];
  const backend = respondWith(200, { ...success, organic_results: [] });
  backend.on('request', (req) => requests.push(req));

  const result = await search('c++ & rust?', backend);
  expect(result.output).toEqual([]);

  expect(requests).toHaveLength(1);
  const { searchParams } = new URL(requests[0].url!, 'http://127.0.0.1');
  expect(Object.fromEntries(searchParams)).toEqual({ engine: 'google', q: 'c++ & rust?' });
  expect(requests[0].headers.authorization).toBe(`Bearer ${KEY}`);
});

it.each([tests[2].vars.query, '__proto__'])('returns an empty list for %s', async (query) => {
  const result = await search(query);

  expect(result.output).toEqual([]);
  expect(result.error).toBeUndefined();
});

it('keeps the original rank when an earlier result is unusable', async () => {
  const organic_results = [{ title: 'No link' }, { link: 'https://www.docs.example.com/a' }];
  const { output } = await search('query', respondWith(200, { ...success, organic_results }));

  expect(output).toEqual([
    expect.objectContaining({ rank: 2, site: 'docs.example.com', title: organic_results[1].link }),
  ]);
});

it('drops inline images at every level of the response', async () => {
  const organic_results = [
    {
      title: 'Title',
      link: 'https://docs.example.com/a',
      snippet: 'Snippet',
      favicon: thumbnail,
      nested: { images: [{ thumbnail }] },
    },
  ];
  const result = await search('query', respondWith(200, { ...success, organic_results }));

  expect(result.output).toEqual([
    {
      rank: 1,
      title: 'Title',
      link: 'https://docs.example.com/a',
      site: 'docs.example.com',
      snippet: 'Snippet',
    },
  ]);
  expect(result.raw).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('data:image');
});

it.each<[number, unknown, string]>([
  [401, { error: BODY }, 'HTTP 401'],
  [500, `oops ${BODY}`, 'HTTP 500'],
  [200, `<html>${BODY}`, 'response is not a JSON object'],
  [200, { ...success, error: BODY }, apiError],
  [200, { ...success, error: [noResults] }, apiError],
  [200, { ...success, error: `Authentication failed. ${noResults}` }, apiError],
  [200, success, invalidList],
  [200, { ...success, results: [{ link: 'https://example.org/' }] }, invalidList],
  [200, { ...success, organic_results: null, note: BODY }, invalidList],
  [
    200,
    { search_metadata: { status: ['Success'] }, organic_results: [] },
    'search did not complete',
  ],
  [200, { search_metadata: { status: 'Processing' }, note: BODY }, 'search did not complete'],
  [200, { ...success, organic_results: [{ url: BODY }] }, 'no result has a usable link'],
])('rejects HTTP %i with %j without retaining the body', async (status, body, error) => {
  const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(logger, level).mockReturnThis(),
  );

  const result = await search('query', respondWith(status, body));

  expect(result.error).toBe(`Search failed: ${error}`);
  expect(result.output).toBeUndefined();
  expect(result.raw).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(BODY);
  const logged = JSON.stringify(logs.map((log) => log.mock.calls));
  expect(logged).toContain('/api/v1/search');
  expect(logged).not.toContain(KEY);
});

it('reports a missing key as an error', async () => {
  onTestFinished(mockProcessEnv({ SEARCHAPI_API_KEY: undefined }));

  const result = await search(tests[0].vars.query);

  expect(result.error).toBe('Search failed: HTTP 401');
});
