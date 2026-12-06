import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { JWT } from 'google-auth-library';
import { aroundEach, beforeAll, beforeEach, vi } from 'vitest';
import { withCacheNamespace } from '../../../src/cache';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

let signingKey: string;
export function serviceAccount(project: string) {
  signingKey ??= generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  return {
    type: 'service_account',
    project_id: project,
    client_email: project + '@fixture.invalid',
    private_key: signingKey,
    quota_project_id: 'quota-project',
  };
}

export function claims(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
}

export function mockGoogleMedia() {
  const http = mockHttp('GOOGLE_');
  const grant = vi.fn(({ iss }: { iss: string }) =>
    Response.json({ access_token: iss, token_type: 'Bearer', expires_in: 3600 }),
  );
  const sdkFetch: typeof fetch = async (url, init) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(init?.body?.toString());
      return grant(claims(form.get('assertion')!));
    }
    return globalThis.fetch(url, init);
  };

  let dir: string;
  const file = (project: 'detected' | 'owner') => path.join(dir, project + '.json');
  beforeAll(() => {
    dir = createTempDir();
    for (const id of ['detected', 'owner'] as const) {
      writeFileSync(file(id), JSON.stringify(serviceAccount(id)));
    }
    return () => removeTempDir(dir);
  });
  beforeEach(() => {
    grant.mockClear();
    const restore = mockProcessEnv(
      { GOOGLE_APPLICATION_CREDENTIALS: file('detected') },
      { clearPrefixes: ['GEMINI_', 'PALM_', 'VERTEX_', 'GCLOUD_'] },
    );
    // Route the SDK's token exchange and authenticated requests through local HTTP fixtures.
    const fromJSON = JWT.prototype.fromJSON;
    const spy = vi.spyOn(JWT.prototype, 'fromJSON').mockImplementation(function (this: JWT, json) {
      fromJSON.call(this, json);
      this.transporter.defaults.fetchImplementation = sdkFetch;
    });
    return () => {
      spy.mockRestore();
      restore();
    };
  });
  aroundEach((run) => withCacheNamespace(randomUUID(), () => withFetchRetryContext(0, run)));

  const body = (index = 0) => http.mock.calls[index][0].clone().json();
  function request(index = 0) {
    const { url, method, redirect, headers } = http.mock.calls[index][0];
    return { url, method, redirect, headers: Object.fromEntries(headers) };
  }
  const reply = (data: unknown, init?: ResponseInit) =>
    http.mockResolvedValueOnce(Response.json(data, init));
  return { http, grant, file, body, request, reply };
}

export function stall({ signal }: Request) {
  return new Promise<Response>((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
