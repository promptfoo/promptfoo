import { z } from 'zod';
import { fetchWithProxy } from '../util/fetch/index';
import { TOKEN_REFRESH_BUFFER_MS } from '../util/oauth';
import { getRequestTimeoutMs } from './shared';

import type { HttpProviderConfig } from './http';

const tokenResponse = z.object({
  access_token: z.string().regex(/^\S+$/),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().positive().optional(),
  token_type: z
    .string()
    .regex(/^bearer$/i)
    .optional(),
});

// An unverified exp is only a scheduling hint. Opaque tokens work via a single 401 retry.
function jwtExpiry(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length === 3) {
    try {
      const { exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      if (Number.isFinite(exp)) {
        return exp * 1000;
      }
    } catch {
      // Not a JWT.
    }
  }
  return undefined;
}

type RefreshConfig = NonNullable<
  Extract<HttpProviderConfig['auth'], { type: 'bearer' }>['refresh']
>;
type AccessToken = { token: string; refreshAt?: number };

// Keep the rotated pair together, outside the response cache and the user's config.
export class HttpBearerSession {
  private current: AccessToken;
  private pending?: Promise<AccessToken>;

  constructor(
    token: string,
    private readonly config: RefreshConfig,
  ) {
    this.current = { token, refreshAt: jwtExpiry(token) };
  }

  async accessToken(rejected?: AccessToken): Promise<AccessToken> {
    if (this.pending) {
      return this.pending;
    }
    // A late 401 from another request must not spend the next refresh token.
    if (rejected ? rejected !== this.current : Date.now() < (this.current.refreshAt ?? Infinity)) {
      return this.current;
    }
    this.pending = this.exchange().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async exchange(): Promise<AccessToken> {
    const { clientId, tokenUrl, refreshToken } = this.config;
    const started = Date.now();
    let response: Response;
    try {
      response = await fetchWithProxy(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: refreshToken,
        }).toString(),
        redirect: 'error',
        skipCloudAuthInjection: true,
        disableTransientRetries: true,
        signal: AbortSignal.timeout(getRequestTimeoutMs()),
      });
    } catch {
      throw new Error('Bearer token refresh request failed');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Bearer token refresh failed (HTTP ${response.status})`);
    }

    // Never echo token endpoint responses or parser errors into scan logs.
    const result = tokenResponse.safeParse(await response.json().catch(() => null));
    if (!result.success) {
      throw new Error('Invalid bearer token refresh response');
    }
    const { access_token, refresh_token, expires_in } = result.data;
    const expires = expires_in ? started + expires_in * 1000 : jwtExpiry(access_token);
    const refreshAt =
      expires === undefined
        ? undefined
        : expires - Math.min(TOKEN_REFRESH_BUFFER_MS, (expires - started) * 0.1);
    this.config.refreshToken = refresh_token ?? refreshToken;
    this.current = { token: access_token, refreshAt };
    return this.current;
  }
}
