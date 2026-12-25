import { MockAgent } from 'undici';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { XAIVideoProvider } from '../../../src/providers/xai/video';
import { resetMediaStorage } from '../../../src/storage';
import * as config from '../../../src/util/config/manage';
import * as transport from '../../../src/util/fetch/index';
import { createTempDir, mockProcessEnv, PROXY_ENV_KEYS, removeTempDir } from '../../util/utils';

const api = 'https://api.x.ai';
const cdn = 'https://vidgen.x.ai';
let agent: MockAgent;
let dir: string;
let restoreEnv: () => void;
let seen: Headers[];

beforeEach(() => {
  restoreEnv = mockProcessEnv({
    ...Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, undefined])),
    PROMPTFOO_MEDIA_PATH: undefined,
    PROMPTFOO_CA_CERT_PATH: undefined,
  });
  dir = createTempDir();
  vi.spyOn(config, 'getConfigDirectoryPath').mockReturnValue(dir);
  resetMediaStorage();
  agent = new MockAgent();
  agent.disableNetConnect();
  seen = [];
  const fetch = transport.fetchWithProxy;
  vi.spyOn(transport, 'fetchWithProxy').mockImplementation((url, options) => {
    const request = { ...options, dispatcher: agent };
    return fetch(url, request);
  });
});

afterEach(async () => {
  await agent.close();
  resetMediaStorage();
  vi.restoreAllMocks();
  restoreEnv();
  removeTempDir(dir);
});

function download(origin = api) {
  agent
    .get(api)
    .intercept({ path: '/v1/videos/generations', method: 'POST' })
    .reply(200, { request_id: 'job' });
  agent
    .get(api)
    .intercept({ path: '/v1/videos/job' })
    .reply(200, { status: 'done', video: { url: origin + '/0' } });
  return new XAIVideoProvider('grok-imagine-video', {
    config: { apiBaseUrl: api + '/v1', apiKey: 'test-key', headers: { 'X-Custom-Auth': 'custom' } },
  }).callApi('A red ball bouncing');
}

function reply(origin: string, step: number, location?: string, status = location ? 302 : 200) {
  agent
    .get(origin)
    .intercept({ path: '/' + step })
    .reply((request) => {
      seen.push(new Headers(request.headers as HeadersInit));
      return {
        statusCode: status,
        data: 'video-bytes',
        responseOptions: { headers: location ? { location } : {} },
      };
    });
}

it.each([api, cdn])(
  'keeps credentials off external hops and any return from %s',
  async (origin) => {
    reply(origin, 0, cdn + '/1');
    reply(cdn, 1, api + '/2');
    reply(api, 2);
    expect((await download(origin)).error).toBeUndefined();
    expect(seen.map((headers) => headers.get('authorization'))).toEqual([
      origin === api ? 'Bearer test-key' : null,
      null,
      null,
    ]);
    expect(seen.map((headers) => headers.get('x-custom-auth'))).toEqual([
      origin === api ? 'custom' : null,
      null,
      null,
    ]);
  },
);

it('authenticates five relative redirects within the configured origin', async () => {
  for (let i = 0; i < 5; i++) {
    reply(api, i, '/' + (i + 1));
  }
  reply(api, 5);
  expect((await download()).error).toBeUndefined();
  expect(seen).toHaveLength(6);
  for (const headers of seen) {
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.get('x-custom-auth')).toBe('custom');
  }
});

it('bounds redirect cycles across origins', async () => {
  for (let i = 0; i < 3; i++) {
    reply(api, 0, cdn + '/1');
    reply(cdn, 1, api + '/0');
  }
  expect((await download()).error).toContain('Too many redirects');
  expect(seen).toHaveLength(6);
});

it('ignores Location on a non-redirect status', async () => {
  reply(api, 0, cdn + '/1', 304);
  expect((await download()).error).toContain('HTTP 304');
  expect(seen).toHaveLength(1);
});
