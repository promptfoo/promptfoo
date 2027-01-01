import { MockAgent } from 'undici';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import logger from '../../../src/logger';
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
    // A download URL can point at a host with saved Promptfoo Cloud credentials.
    vi.spyOn(cloudConfig, 'getApiHost').mockReturnValue(cdn);
    vi.spyOn(cloudConfig, 'getApiKey').mockReturnValue('test-cloud-key');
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

it.each([false, true])(
  'rejects URL credentials before dispatch (redirect: %s)',
  async (redirect) => {
    const origin = 'https://user:secret@vidgen.x.ai';
    if (redirect) {
      reply(api, 0, origin + '/1');
    }
    reply(cdn, redirect ? 1 : 0);
    const debug = vi.spyOn(logger, 'debug');
    expect((await download(redirect ? api : origin)).error).toContain(
      'must not contain credentials',
    );
    expect(seen).toHaveLength(redirect ? 1 : 0);
    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('user:secret'));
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

it.each([302, 403])(
  'discards a streaming HTTP %i body even if the logger cloned it',
  async (status) => {
    const fetch = vi.mocked(transport.fetchWithProxy);
    const forward = fetch.getMockImplementation()!;
    let aborted = false;
    fetch.mockImplementation((url, options) => {
      if (url !== api + '/0') {
        return forward(url, options);
      }
      const body = new ReadableStream({
        start(stream) {
          options?.signal?.addEventListener('abort', () => {
            aborted = true;
            stream.close();
          });
        },
      });
      const response = new Response(body, { status, headers: { location: '/1' } });
      void response.clone().text();
      return Promise.resolve(response);
    });
    reply(api, 1);
    const result = await download();
    expect(aborted).toBe(true);
    if (status === 302) {
      expect(result.error).toBeUndefined();
    } else {
      expect(result.error).toContain('HTTP 403');
      expect(seen).toHaveLength(0);
    }
  },
);
