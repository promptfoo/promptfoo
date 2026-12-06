import { expect, it, vi } from 'vitest';
import { fetchOAuthToken } from '../../src/util/oauth';
import { mockHttp } from '../providers/mockHttp';

const http = mockHttp('PROMPTFOO_API_KEY');
const tokenUrl = 'https://auth.example.test/token';
const clientGrant = { tokenUrl, grantType: 'client_credentials' } as const;

it('posts scoped client credentials without sending password-grant fields', async () => {
  http.mockResolvedValueOnce(Response.json({ access_token: 'scoped-token' }));
  const result = await fetchOAuthToken({
    ...clientGrant,
    clientId: 'client+id',
    clientSecret: 'secret&value',
    scopes: ['read', 'write'],
    username: 'private user',
    password: 'private password',
  });
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(tokenUrl);
  expect(request.method).toBe('POST');
  expect(request.headers.get('Content-Type')).toMatch(/^application\/x-www-form-urlencoded\b/);
  expect(Object.fromEntries(await request.formData())).toEqual({
    grant_type: 'client_credentials',
    client_id: 'client+id',
    client_secret: 'secret&value',
    scope: 'read write',
  });
  expect(result.accessToken).toBe('scoped-token');
});

it('sends client and user credentials for the password grant', async () => {
  http.mockResolvedValueOnce(Response.json({ access_token: 'password-token' }));
  const result = await fetchOAuthToken({
    tokenUrl,
    grantType: 'password',
    clientId: 'client',
    clientSecret: 'secret',
    username: 'user+test@example.test',
    password: 'pass&word=1',
  });
  expect(Object.fromEntries(await http.mock.calls[0][0].formData())).toEqual({
    grant_type: 'password',
    client_id: 'client',
    client_secret: 'secret',
    username: 'user+test@example.test',
    password: 'pass&word=1',
  });
  expect(result.accessToken).toBe('password-token');
});

it.each(['client_credentials', 'password'] as const)(
  'omits absent credentials and empty scopes for %s',
  async (grantType) => {
    http.mockResolvedValueOnce(Response.json({ access_token: 'minimal' }));
    await fetchOAuthToken({ tokenUrl, grantType, scopes: [] });
    expect(Object.fromEntries(await http.mock.calls[0][0].formData())).toEqual({
      grant_type: grantType,
    });
  },
);

it.each([
  [30, 31_000],
  [undefined, 3_601_000],
])('computes the expiry timestamp for expires_in %s', async (expiresIn, expected) => {
  vi.useFakeTimers({ now: 1000, toFake: ['Date'] });
  try {
    http.mockResolvedValueOnce(Response.json({ access_token: 'temporary', expires_in: expiresIn }));
    expect((await fetchOAuthToken(clientGrant)).expiresAt).toBe(expected);
  } finally {
    vi.useRealTimers();
  }
});

it('reports the status and reason for a failed exchange', async () => {
  http.mockResolvedValueOnce(
    Response.json({ error: 'invalid_client' }, { status: 401, statusText: 'Unauthorized' }),
  );
  await expect(fetchOAuthToken(clientGrant)).rejects.toThrow(/401 Unauthorized.*invalid_client/);
});

it('rejects a successful response missing the access token', async () => {
  http.mockResolvedValueOnce(Response.json({ token_type: 'Bearer' }));
  await expect(fetchOAuthToken(clientGrant)).rejects.toThrow('missing access_token');
});
