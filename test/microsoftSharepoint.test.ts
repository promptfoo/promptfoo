import { constants, generateKeyPairSync, verify } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTempDir, removeTempDir } from './util/utils';

const host = 'https://office.sharepoint.com';
const authority = 'https://login.microsoftonline.com/tenant';
const file = '/sites/research/Shared Documents/suite.csv';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = privateKey.export({ format: 'pem', type: 'pkcs8' });
const cert = '-----BEGIN CERTIFICATE-----\nQUJD\nREVG\n-----END CERTIFICATE-----';
const token = 'scoped-token';
const fetch = vi.fn<typeof globalThis.fetch>();
let dir: string;
let csv: Response;
let read: typeof import('../src/microsoftSharepoint').fetchCsvFromSharepoint;

beforeEach(async () => {
  dir = createTempDir();
  const path = join(dir, 'client.pem');
  await writeFile(path, key + '\n' + cert);
  vi.stubEnv('SHAREPOINT_BASE_URL', host);
  vi.stubEnv('SHAREPOINT_CLIENT_ID', 'app');
  vi.stubEnv('SHAREPOINT_TENANT_ID', 'tenant');
  vi.stubEnv('SHAREPOINT_CERT_PATH', path);
  csv = new Response('hello');
  fetch.mockReset().mockImplementation(async (url) => {
    if (new URL(String(url)).origin === host) {
      return csv;
    }
    if (String(url).startsWith(authority + '/oauth2/v2.0/token')) {
      return Response.json({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
    }
    throw new Error('Unexpected request ' + url);
  });
  vi.stubGlobal('fetch', fetch);
  vi.resetModules();
  read = (await import('../src/microsoftSharepoint')).fetchCsvFromSharepoint;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  removeTempDir(dir);
});

it('uses the certificate and tenant to sign the scoped token request and retrieves the encoded relative path', async () => {
  csv = new Response('question,__expected\n"Hi, Ada",contains: hello');
  expect(await read(host + file)).toEqual([{ question: 'Hi, Ada', __expected: 'contains: hello' }]);
  const [login, opts] = fetch.mock.calls[0];
  expect(String(login)).toContain(authority + '/oauth2/v2.0/token');
  const fields = new URLSearchParams(String(opts?.body));
  expect(fields.get('scope')).toBe(host + '/.default');
  expect(fields.get('client_id')).toBe('app');
  const [header, claims, sig] = fields.get('client_assertion')!.split('.');
  // SHA-256 thumbprint for the six decoded bytes ABCDEF.
  const thumbprint = '6cD4tXXL_LQqs7eOzIfvo7AR2aXRCwn6TpbyQL9qgvU';
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())['x5t#S256']).toBe(thumbprint);
  expect(
    verify(
      'sha256',
      Buffer.from(header + '.' + claims),
      { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING },
      Buffer.from(sig, 'base64url'),
    ),
  ).toBe(true);
  const [url, req] = fetch.mock.calls.at(-1)!;
  expect(String(url)).toBe(
    host +
      "/_api/web/GetFileByServerRelativeUrl('/sites/research/Shared%20Documents/suite.csv')/$value",
  );
  const headers = new Headers(req?.headers);
  expect(headers.get('authorization')).toBe('Bearer ' + token);
  expect(headers.get('accept')).toBe('text/csv');
});
it('accepts a relative path and trims trailing slashes on the host', async () => {
  vi.stubEnv('SHAREPOINT_BASE_URL', host + '/');
  csv = new Response('header');
  expect(await read('x.csv')).toEqual([]);
  expect(String(fetch.mock.calls.at(-1)![0])).toBe(
    host + "/_api/web/GetFileByServerRelativeUrl('/x.csv')/$value",
  );
});
it.each([
  ['invalid CSV', new Response('a,b\nwrong'), 'Failed to parse CSV data'],
  ['denied', new Response(null, { status: 403, statusText: 'Forbidden' }), '403 Forbidden'],
])('reports %s from the file service', async (_name, response, error) => {
  csv = response;
  await expect(read(file)).rejects.toThrow(error);
});
it.each(['BASE_URL', 'CLIENT_ID', 'TENANT_ID', 'CERT_PATH'])(
  'requires SHAREPOINT_%s before contacting either service',
  async (name) => {
    const env = 'SHAREPOINT_' + name;
    vi.stubEnv(env, undefined);
    await expect(read(file)).rejects.toThrow(env);
    expect(fetch).not.toHaveBeenCalled();
  },
);
it('explains a missing certificate in the configured PEM file', async () => {
  await writeFile(join(dir, 'client.pem'), key);
  await expect(read(file)).rejects.toThrow('Certificate not found');
  expect(fetch).not.toHaveBeenCalled();
});
it('reads a PEM file with Windows line endings', async () => {
  await writeFile(join(dir, 'client.pem'), (key + '\n' + cert).replace(/\r?\n/g, '\r\n'));
  csv = new Response('question\nhello');
  expect(await read(file)).toEqual([{ question: 'hello' }]);
  const fields = new URLSearchParams(String(fetch.mock.calls[0][1]?.body));
  const [header] = fields.get('client_assertion')!.split('.');
  // Same thumbprint as the LF file: line endings are not part of the certificate.
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())['x5t#S256']).toBe(
    '6cD4tXXL_LQqs7eOzIfvo7AR2aXRCwn6TpbyQL9qgvU',
  );
});
it('does not fetch a file without a valid token', async () => {
  fetch.mockResolvedValueOnce(Response.json({ token_type: 'Bearer' }));
  await expect(read(file)).rejects.toThrow('Failed to acquire SharePoint access token');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).host)).not.toContain(
    'office.sharepoint.com',
  );
});
