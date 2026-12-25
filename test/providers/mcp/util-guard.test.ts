import { describe, expect, it, vi } from 'vitest';
import { getOAuthTokenWithExpiry } from '../../../src/providers/mcp/util';
import { withPrivateRangeGuard } from '../../../src/util/fetch/guardContext';
import { createDeferred } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { MCPOAuthClientCredentialsAuth } from '../../../src/providers/mcp/types';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

const http = mockHttp('MCP_');
const authFor = (clientId: string): MCPOAuthClientCredentialsAuth => ({
  type: 'oauth',
  grantType: 'client_credentials',
  clientId,
  clientSecret: 'fixture-secret',
  tokenUrl: 'https://example.com/token',
});
const token = (access_token: string) => Response.json({ access_token, expires_in: 3600 });

describe('guarded MCP OAuth token requests', () => {
  it('neither reads nor replaces an ordinary evaluation’s cached token', async () => {
    const auth = authFor('cached');
    http.mockResolvedValueOnce(token('ordinary')).mockResolvedValueOnce(token('guarded'));
    const get = () => getOAuthTokenWithExpiry(auth);
    expect((await get()).accessToken).toBe('ordinary');
    expect((await withPrivateRangeGuard(get)).accessToken).toBe('guarded');
    expect((await get()).accessToken).toBe('ordinary');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('rejects a private token URL even when an ordinary request cached its token', async () => {
    const auth = { ...authFor('private'), tokenUrl: 'http://127.0.0.1/token' };
    http.mockResolvedValueOnce(token('ordinary'));
    const get = () => getOAuthTokenWithExpiry(auth);
    expect((await get()).accessToken).toBe('ordinary');
    await expect(withPrivateRangeGuard(get)).rejects.toThrow('PROMPTFOO_BLOCK_PRIVATE_RANGES');
    expect(http).toHaveBeenCalledOnce();
  });

  it('does not join an ordinary request while it is pending', async () => {
    const auth = authFor('pending');
    const pending = createDeferred<Response>();
    http.mockImplementationOnce(() => pending.promise).mockResolvedValueOnce(token('guarded'));
    const first = getOAuthTokenWithExpiry(auth);
    try {
      await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
      const guarded = withPrivateRangeGuard(() => getOAuthTokenWithExpiry(auth));
      await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
      expect((await guarded).accessToken).toBe('guarded');
    } finally {
      pending.resolve(token('ordinary'));
    }
    expect((await first).accessToken).toBe('ordinary');
  });
});
