import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { JWT } from 'google-auth-library';
import { aroundEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import { getBlobByHash, getShareAuthorizedBlob } from '../../../src/blobs';
import { withCacheNamespace } from '../../../src/cache';
import { getDb } from '../../../src/database';
import { blobAssetsTable, blobReferencesTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { prepareBlobStore } from '../../blobs/localStore';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { ProviderResponse } from '../../../src/types';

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
      {
        GOOGLE_APPLICATION_CREDENTIALS: file('detected'),
        gcloud_project: undefined,
        google_cloud_project: undefined,
      },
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
  async function expectRequestTimeout(ms: number, call: () => Promise<ProviderResponse>) {
    mockProcessEnv({ REQUEST_TIMEOUT_MS: String(ms) });
    const deadline = new AbortController();
    using timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    http.mockImplementationOnce((request) => {
      const pending = stall(request);
      deadline.abort(new DOMException('timed out', 'TimeoutError'));
      return pending;
    });
    const result = await call();
    expect(timeout).toHaveBeenCalledWith(ms);
    expect(http.mock.calls[0][0].signal.aborted).toBe(true);
    expect(result.error).toMatch(/timeout|timed out/i);
  }
  return { http, grant, file, body, request, reply, expectRequestTimeout };
}

export const bytes = Buffer.from([0, 255, 65, 128]);

export function useVideoStore() {
  beforeAll(async () => {
    await runDbMigrations();
  });
  beforeEach(async () => {
    await prepareBlobStore();
  });
}

export const videoOwner = { evaluationId: 'local', promptIdx: 4, testIdx: 9 };

export async function expectStoredVideo(result: ProviderResponse, mimeType: string) {
  const ref = result.video?.blobRef;
  expect(ref, result.error).toBeDefined();
  const hash = ref!.hash;
  expect(ref).toMatchObject({ mimeType, sizeBytes: bytes.length, uri: 'promptfoo://blob/' + hash });
  expect(result.video?.url).toBe(ref!.uri);
  expect(await getBlobByHash(hash)).toMatchObject({ data: bytes, metadata: { mimeType } });
  return hash;
}

export async function expectOwnedVideo(result: ProviderResponse, mimeType: string) {
  const hash = await expectStoredVideo(result, mimeType);
  expect((await getShareAuthorizedBlob(hash, 'local'))?.data).toEqual(bytes);
  expect(await (await getDb()).select().from(blobReferencesTable)).toMatchObject([
    {
      blobHash: hash,
      evalId: 'local',
      promptIdx: 4,
      testIdx: 9,
      kind: 'video',
      location: 'response.video',
    },
  ]);
}

export async function expectNoAssets() {
  expect(await (await getDb()).select().from(blobAssetsTable)).toEqual([]);
}

export function stall({ signal }: Request) {
  return new Promise<Response>((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
