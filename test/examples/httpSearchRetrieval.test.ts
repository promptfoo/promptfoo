import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import logger from '../../src/logger';
import { HttpProvider } from '../../src/providers/http';
import { loadYaml } from '../../src/util/yamlLoad';

const example = new URL('../../examples/provider-http/search-retrieval/', import.meta.url);
const { createMockServer } = await import(new URL('mock-server.mjs', example).href);
const { default: reciprocalRank } = await import(new URL('reciprocal-rank.mjs', example).href);
const config = loadYaml(fs.readFileSync(new URL('promptfooconfig.yaml', example), 'utf8')) as any;

const KEY = 'test-key-never-logged';
const BODY = 'response-body-never-saved';
const thumbnail = 'data:image/png;base64,iVBORw0KGgo=';
const success = { search_metadata: { status: 'Success' } };
let server: http.Server | undefined;

async function search(query: string, backend: http.Server = createMockServer()) {
  server = backend;
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const { port } = backend.address() as AddressInfo;
  const settings = config.providers[0].config;
  const provider = new HttpProvider('http', {
    config: {
      ...settings,
      url: settings.url.replace(':8787', `:${port}`),
      transformResponse: `file://${fileURLToPath(new URL('transform-response.mjs', example))}`,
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

beforeEach(() => {
  vi.stubEnv('SEARCHAPI_API_KEY', KEY);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

it.each([
  { test: config.tests[0], rank: 1 },
  { test: config.tests[1], rank: 3 },
])('scores $test.vars.query by the rank of the expected site', async ({ test, rank }) => {
  const { output, error } = await search(test.vars.query);

  expect(error).toBeUndefined();
  expect(output.map((result: { rank: number }) => result.rank)).toEqual(
    output.map((_: unknown, index: number) => index + 1),
  );
  const score = reciprocalRank(output, { vars: test.vars });
  expect(score).toBe(1 / rank);
  expect(score).toBeGreaterThanOrEqual(test.assert[0].threshold);
  expect(reciprocalRank(output, { vars: { expectedSite: 'missing.example' } })).toBe(0);
});

it('sends the query as a parameter and the key only in the authorization header', async () => {
  const requests: http.IncomingMessage[] = [];
  const backend = respondWith(200, { ...success, organic_results: [] });
  backend.on('request', (req) => requests.push(req));

  await search('c++ & rust?', backend);

  expect(requests).toHaveLength(1);
  const { searchParams } = new URL(requests[0].url!, 'http://127.0.0.1');
  expect(Object.fromEntries(searchParams)).toEqual({ engine: 'google', q: 'c++ & rust?' });
  expect(requests[0].headers.authorization).toBe(`Bearer ${KEY}`);
});

it('returns an empty list, not an error, when nothing matches', async () => {
  const result = await search(config.tests[2].vars.query);

  expect(result).toMatchObject({ output: [] });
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
  expect(JSON.stringify(result)).not.toContain('data:image');
});

it.each([
  { name: 'rejected key', status: 401, body: { error: BODY }, error: 'HTTP 401' },
  { name: 'server error', status: 500, body: `oops ${BODY}`, error: 'HTTP 500' },
  { name: 'invalid JSON', status: 200, body: `<html>${BODY}`, error: 'not a JSON object' },
  {
    name: 'API error',
    status: 200,
    body: { ...success, error: BODY },
    error: 'the API reported an error',
  },
  {
    name: 'unfinished search',
    status: 200,
    body: { search_metadata: { status: 'Processing' }, note: BODY },
    error: 'did not complete',
  },
  {
    name: 'changed schema',
    status: 200,
    body: { ...success, organic_results: [{ url: BODY }] },
    error: 'no result has a usable link',
  },
])('reports $name as an error without keeping the body', async ({ status, body, error }) => {
  const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(logger, level).mockImplementation(() => undefined as any),
  );

  const result = await search('query', respondWith(status, body));

  expect(result.error).toContain(error);
  expect(result.output).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(BODY);
  const logged = JSON.stringify(logs.map((log) => log.mock.calls));
  expect(logged).toContain('/api/v1/search');
  expect(logged).not.toContain(KEY);
});

it('reports a missing key as an error', async () => {
  vi.stubEnv('SEARCHAPI_API_KEY', '');

  const result = await search(config.tests[0].vars.query);

  expect(result.error).toBe('Search failed: HTTP 401');
});
