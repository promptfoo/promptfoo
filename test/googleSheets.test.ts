import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../src/cliState';
import {
  fetchCsvFromGoogleSheet,
  fetchCsvFromGoogleSheetAuthenticated,
  writeCsvToGoogleSheet,
} from '../src/googleSheets';
import { readTests } from '../src/util/testCaseReader';

const sheets = 'https://docs.google.com/spreadsheets/d/';
const root = sheets + 'workbook';
const edit = root + '/edit';
const api = 'https://sheets.googleapis.com/v4/spreadsheets/workbook';
const fetch = vi.fn<typeof globalThis.fetch>();
const metadata = {
  sheets: [
    { properties: { sheetId: 51, title: 'First' } },
    { properties: { sheetId: 0, title: 'Selected' } },
  ],
};
let client: OAuth2Client;
beforeEach(() => {
  vi.stubEnv('GOOGLE_CLOUD_UNIVERSE_DOMAIN', undefined);
  fetch.mockReset().mockRejectedValue(new Error('Unexpected request'));
  vi.stubGlobal('fetch', fetch);
  client = new OAuth2Client({ transporterOptions: { fetchImplementation: fetch } });
  client.setCredentials({ access_token: 'test' });
  vi.spyOn(GoogleAuth.prototype, 'getClient').mockResolvedValue(client);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function reply(...data: unknown[]) {
  for (const item of data) {
    fetch.mockResolvedValueOnce(Response.json(item));
  }
}
function request(index: number) {
  const [u, opts] = fetch.mock.calls[index];
  const url = new URL(String(u));
  const headers = new Headers(opts?.headers);
  expect(headers.get('authorization')).toBe('Bearer test');
  if (opts?.method === 'GET') {
    expect(headers.get('accept-encoding')).toBe('gzip');
    expect(headers.get('user-agent')).toContain('(gzip)');
  }
  return {
    href: url.href,
    path: url.origin + decodeURIComponent(url.pathname),
    method: opts?.method,
    query: url.searchParams,
    body: opts?.body && JSON.parse(String(opts.body)),
  };
}

// Both forms are valid A1 notation for these simple titles.
function expectRange(path: string, sheet: string, cells = '') {
  expect([`${api}/values/${sheet}${cells}`, `${api}/values/'${sheet}'${cells}`]).toContain(path);
}

it('loads numbered cases from each public workbook and its selected tab', async () => {
  fetch.mockImplementation(async (url) => {
    const page = new URL(String(url));
    if (page.pathname.endsWith('/edit')) {
      return new Response('<html>page</html>');
    }
    page.searchParams.sort();
    return new Response(`q,__expected\n"Export, ${page.href}",ok\nnext,`);
  });
  const metadata = { __promptfoo: { remote: true } };
  const rows = (url: string) => [
    {
      description: 'Row #1',
      vars: { q: 'Export, ' + url },
      assert: [{ type: 'equals', value: 'ok' }],
      metadata,
    },
    { description: 'Row #2', vars: { q: 'next' }, metadata },
  ];
  await expect(readTests(edit + '?gid=51#gid=0')).resolves.toMatchObject(
    rows(root + '/export?format=csv&gid=51'),
  );
  for (const suffix of ['#gid=0', '?gid=0']) {
    await expect(readTests(root + suffix)).resolves.toMatchObject(
      rows(root + '/export?format=csv&gid=0'),
    );
  }
  await expect(readTests([edit + '#gid=0', sheets + 'another/edit'])).resolves.toMatchObject([
    ...rows(root + '/export?format=csv&gid=0'),
    ...rows(sheets + 'another/export?format=csv'),
  ]);
});
it('imports only the selected range from an existing CSV export URL', async () => {
  fetch.mockImplementation(async (url) => {
    const { searchParams } = new URL(String(url));
    const csv = searchParams.get('range') === 'A1:B10' ? 'q\nselected' : 'q\nselected\noutside';
    return new Response(csv, { headers: { 'content-type': 'text/csv' } });
  });
  const cases = await readTests(root + '/export?format=csv&gid=0&range=A1:B10#gid=0');
  expect(cases.map((testCase) => testCase.vars?.q)).toEqual(['selected']);
});
it('reads a CSV with an HTML-like header after an unreachable probe without the optional SDK', async () => {
  vi.resetModules();
  // Vitest wraps a rejected mock factory in an error with the original as its cause.
  const errors = await import('../src/util/packageImportErrors');
  const classify = errors.isMissingPackageImportError;
  vi.spyOn(errors, 'isMissingPackageImportError').mockImplementation((error, name) =>
    classify(error instanceof Error ? error.cause : error, name),
  );
  vi.doMock('google-auth-library', () => {
    throw new Error("Cannot find package 'google-auth-library'");
  });
  try {
    const fresh = await import('../src/googleSheets');
    fetch
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        new Response('<html>,name\nx,Ada', { headers: { 'content-type': 'text/csv' } }),
      );
    expect(await fresh.fetchCsvFromGoogleSheet(edit)).toEqual([{ '<html>': 'x', name: 'Ada' }]);
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(fresh.fetchCsvFromGoogleSheet(edit)).rejects.toThrow(
      'npm install google-auth-library',
    );
  } finally {
    vi.doUnmock('google-auth-library');
    vi.resetModules();
  }
});
it.each([
  ['inaccessible probe', [new Response(null, { status: 403 })]],
  [
    'unreachable probe and denied export',
    [new Error('offline'), new Response(null, { status: 401 })],
  ],
  [
    'HTML MIME',
    [new Response(), new Response('login', { headers: { 'content-type': 'text/html' } })],
  ],
  [
    'doctype prefix',
    [new Response(), new Response(new TextEncoder().encode('  <!DOCTYPE html>login'))],
  ],
  ['HTML prefix', [new Response(), new Response(' <html>login')]],
] as const)('reads the first authenticated tab after %s', async (_name, replies) => {
  for (const res of replies) {
    if (res instanceof Error) {
      fetch.mockRejectedValueOnce(res);
    } else {
      fetch.mockResolvedValueOnce(res);
    }
  }
  reply(metadata, { values: [['x'], ['private']] });
  expect(await fetchCsvFromGoogleSheet(edit)).toEqual([{ x: 'private' }]);
  expect(request(replies.length).path).toBe(api);
  expectRange(request(replies.length + 1).path, 'First');
});
it('reports an unsuccessful public export', async () => {
  fetch
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(fetchCsvFromGoogleSheet(edit)).rejects.toThrow('Failed to fetch CSV');
  expect(GoogleAuth.prototype.getClient).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});
it.each([edit + '#gid=0', root + '#gid=0', root + '?gid=0'])(
  'reads a non-first authenticated tab and fills absent cells for %s',
  async (url) => {
    reply(metadata, { values: [['question', 'rating', 'flag'], ['q', 0, false], ['another']] });
    expect(await fetchCsvFromGoogleSheetAuthenticated(url)).toEqual([
      { question: 'q', rating: 0, flag: false },
      { question: 'another', rating: '', flag: '' },
    ]);
    expect(vi.mocked(GoogleAuth.prototype.getClient).mock.contexts[0]).toEqual(
      expect.objectContaining({
        scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
      }),
    );
    expectRange(request(1).path, 'Selected');
  },
);
it.each([
  ['https://docs.google.com/', [], 'Invalid Google Sheets URL'],
  [edit, [{}], 'No sheets found'],
  [edit + '?gid=8', [metadata], 'Sheet not found for gid: 8'],
  [edit, [metadata, {}], 'No data found'],
])('explains read failure %s %j', async (url, responses, message) => {
  reply(...responses);
  await expect(fetchCsvFromGoogleSheetAuthenticated(url)).rejects.toThrow(message);
});

it('updates the selected tab in header order without adding a tab', async () => {
  reply(metadata, {});
  await writeCsvToGoogleSheet(
    [
      { a: 'one', b: 'two' },
      { b: 'three', a: 'four' },
    ],
    edit + '#gid=0',
  );
  const update = request(1);
  expectRange(update.path, 'Selected', '!A1:B3');
  expect(vi.mocked(GoogleAuth.prototype.getClient).mock.contexts[0]).toEqual(
    expect.objectContaining({ scopes: ['https://www.googleapis.com/auth/spreadsheets'] }),
  );
  expect(update.method).toBe('PUT');
  expect(update.query.get('valueInputOption')).toBe('USER_ENTERED');
  expect(update.body.values).toEqual([
    ['a', 'b'],
    ['one', 'two'],
    ['four', 'three'],
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it.each([
  [26, 'Z'],
  [27, 'AA'],
  [703, 'AAA'],
] as const)('adds a sheet covering all %s columns and the header', async (count, column) => {
  const row = Object.fromEntries(Array.from({ length: count }, (_, n) => ['col' + n, String(n)]));
  reply({}, {});
  await writeCsvToGoogleSheet([row], edit);
  const add = request(0);
  expect(add.path).toBe(api + ':batchUpdate');
  const title = add.body.requests[0].addSheet.properties.title;
  expect(title).toBeTruthy();
  const update = request(1);
  expectRange(update.path, title, '!A1:' + column + '2');
  expect(update.body.values).toEqual([Object.keys(row), Object.values(row)]);
});
it('does not write when the requested tab is missing', async () => {
  reply(metadata);
  await expect(writeCsvToGoogleSheet([{ a: 'value' }], edit + '#gid=9')).rejects.toThrow('gid: 9');
  expect(fetch).toHaveBeenCalledOnce();
});

it('keeps reserved title characters in one segment at the matching credential universe', async () => {
  vi.stubEnv('GOOGLE_CLOUD_UNIVERSE_DOMAIN', 'example.test');
  client.universeDomain = 'example.test';
  reply({ sheets: [{ properties: { title: 'Sales / Q1?#' } }] }, { values: [['total'], ['51']] });
  expect(await fetchCsvFromGoogleSheetAuthenticated(edit)).toEqual([{ total: '51' }]);
  const host = 'https://sheets.example.test/v4/spreadsheets/workbook';
  expect(request(0)).toMatchObject({ href: host, method: 'GET' });
  expect(request(1)).toMatchObject({
    href: host + '/values/Sales%20%2F%20Q1%3F%23',
    method: 'GET',
  });
});

it('uses invocation-local credentials and never falls back to a masked host identity', async () => {
  vi.mocked(GoogleAuth.prototype.getClient).mockRestore();
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', 'ambient-missing.json');
  const write = (file: string) =>
    cliState.withEnvFileOverrides({ GOOGLE_APPLICATION_CREDENTIALS: file }, () =>
      writeCsvToGoogleSheet([{ result: 'private' }], edit),
    );
  await expect(write('scoped-missing.json')).rejects.toThrow('scoped-missing.json');
  await expect(write('')).rejects.toThrow('GOOGLE_APPLICATION_CREDENTIALS is empty');
  expect(fetch).not.toHaveBeenCalled();
  expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBe('ambient-missing.json');
});

it('rejects traversal and mismatched credential universes before sending requests', async () => {
  await expect(fetchCsvFromGoogleSheetAuthenticated(sheets + '../edit')).rejects.toThrow(
    'Invalid Google Sheets path segment',
  );
  client.universeDomain = 'different.example';
  await expect(fetchCsvFromGoogleSheetAuthenticated(edit)).rejects.toThrow('does not match');
  expect(fetch).not.toHaveBeenCalled();
});

it('reads a hundred columns by sheet name and retains trailing empty cells', async () => {
  const headers = Array.from({ length: 100 }, (_, n) => 'Column ' + (n + 1));
  const data = headers.map((_, n) => (n < 98 ? 'Value ' + (n + 1) : ''));
  reply(metadata, { values: [headers, data] });
  const rows = await fetchCsvFromGoogleSheetAuthenticated(edit);
  expect(rows).toHaveLength(1);
  expect(Object.keys(rows[0])).toEqual(headers);
  expect(Object.values(rows[0])).toEqual(data);
  expectRange(request(1).path, 'First');
});

it('preserves prototype-named columns when converting authenticated rows', async () => {
  const { testCaseFromCsvRow } = await import('../src/csv');
  const keys = ['__proto__', 'constructor', 'toString', 'name'];
  const values = ['proto', 'ctor', 'str', 'normal'];
  reply(metadata, { values: [keys, values] });
  const [row] = await fetchCsvFromGoogleSheetAuthenticated(edit + '#gid=0');
  for (const item of [row, testCaseFromCsvRow(row).vars!]) {
    expect(Object.getPrototypeOf(item)).toBe(Object.prototype);
    expect(Object.entries(item)).toEqual(keys.map((k, i) => [k, values[i]]));
  }
});
