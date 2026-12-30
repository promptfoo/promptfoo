import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache, getCache } from '../src/cache';
import { CLOUD_API_HOST, cloudConfig } from '../src/globalConfig/cloud';
import { CloudAuthRedirectError } from '../src/util/fetch/cloudAuthRedirects';
import { fetchWithProxy, fetchWithRetries } from '../src/util/fetch/index';
import { monkeyPatchFetch } from '../src/util/fetch/monkeyPatchFetch';
import { sleep } from '../src/util/time';

import type { FetchOptions } from '../src/util/fetch/types';

vi.mock('../src/util/time', () => ({ sleep: vi.fn() }));

const origin = 'https://cloud.example.test';
const start = origin + '/start';
const next = origin + '/next';
const provider = 'https://provider.example.test/start';
const foreign = 'https://other.example.test/landing';
const otherPort = 'https://cloud.example.test:8443/landing';
const downgrade = 'http://cloud.example.test/landing';
const headerName = 'X-Promptfoo-Api-Key';
const credential = 'Bearer saved-key';
let agent: MockAgent;

beforeEach(() => {
  agent = new MockAgent({ enableCallHistory: true });
  agent.disableNetConnect();
  // If a redirect escapes the guard, it reaches a working endpoint.
  for (const url of [foreign, otherPort, downgrade]) {
    route(url).reply(200, '{}');
  }
  cloudConfig.delete();
  saveSession();
  vi.mocked(sleep).mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await agent.close();
});

function saveSession() {
  cloudConfig.setApiHost(origin);
  cloudConfig.setApiKey('saved-key');
  cloudConfig.setAuthHeaderName(headerName);
}

function request(url: string | Request | URL, options: FetchOptions = {}) {
  const init = { ...options, dispatcher: agent };
  return monkeyPatchFetch(url, init);
}

function route(url: string) {
  const { origin, pathname } = new URL(url);
  return agent.get(origin).intercept({ path: pathname, method: /./ });
}

function redirect(url: string, location: string, status = 302) {
  route(url).reply(status, '', { headers: { location } });
}

function visited() {
  return agent
    .getCallHistory()!
    .calls()
    .map((req) => req.fullUrl);
}

function receivedHeaders() {
  return new Headers(agent.getCallHistory()!.lastCall()!.headers as HeadersInit);
}

async function expectBlocked(response: Promise<unknown>, ...urls: string[]) {
  await expect(response).rejects.toBeInstanceOf(CloudAuthRedirectError);
  expect(visited()).toEqual(urls);
}

describe('Cloud authentication across redirects', () => {
  it.each([
    [301, 'GET'],
    [302, 'GET'],
    [303, 'GET'],
    [307, 'POST'],
    [308, 'POST'],
  ] as const)(
    'follows a same-origin %i from POST as %s with saved auth',
    async (status, method) => {
      redirect(start, '/next', status);
      route(next).reply(200, 'ok');
      const headers: [string, string][] = [
        ['Content-Type', 'text/plain'],
        ['X-Request-Id', 'id-1'],
      ];
      const response = await request(start, { method: 'POST', body: 'private input', headers });

      expect(await response.text()).toBe('ok');
      const hop = agent.getCallHistory()!.lastCall()!;
      expect(hop.method).toBe(method);
      expect(hop.body).toBe(method === 'POST' ? 'private input' : null);
      const sent = receivedHeaders();
      expect(sent.get('content-type')).toBe(method === 'POST' ? 'text/plain' : null);
      expect(sent.get(headerName)).toBe(credential);
      expect(sent.get('x-request-id')).toBe('id-1');
      expect(sent.has('authorization')).toBe(false);
      expect(new Headers(headers).has(headerName)).toBe(false);
    },
  );

  it.each([
    [301, foreign],
    [302, foreign],
    [303, foreign],
    [307, otherPort],
    [308, downgrade],
  ] as const)('stops a Cloud POST before a %i to %s', async (status, target) => {
    redirect(start, '/next', 307);
    redirect(next, target, status);
    const options = { method: 'POST', body: 'private input', dispatcher: agent };
    await expectBlocked(fetchWithRetries(start, options, 5000), start, next);
    expect(sleep).not.toHaveBeenCalled();
    expect(receivedHeaders().get(headerName)).toBe(credential);
  });

  it('binds an explicit Cloud credential different from the saved one to its initial origin', async () => {
    redirect(start, '/next');
    redirect(next, foreign);
    const headers = new Headers({ [headerName]: 'Bearer candidate' });
    await expectBlocked(request(start, { headers }), start, next);
    expect(receivedHeaders().get(headerName)).toBe('Bearer candidate');
    expect(receivedHeaders().has('authorization')).toBe(false);
    expect(headers.get(headerName)).toBe('Bearer candidate');
  });

  it.each(['first login', 'rotation', 'host change'])(
    'protects the new validation header during %s',
    async (session) => {
      if (session === 'first login') {
        cloudConfig.delete();
      } else if (session === 'host change') {
        cloudConfig.setApiHost('https://previous.example.test');
      }
      redirect(start, '/next');
      redirect(next, foreign);
      const headers = { 'X-New-Auth': 'Bearer candidate', 'X-Request-Id': 'id-1' };
      await expectBlocked(request(start, { headers, skipCloudAuthInjection: true }), start, next);
      expect(receivedHeaders().get('X-New-Auth')).toBe('Bearer candidate');
      expect(receivedHeaders().get('X-Request-Id')).toBe('id-1');
      expect(receivedHeaders().has(headerName)).toBe(false);
      expect(headers).toEqual({ 'X-New-Auth': 'Bearer candidate', 'X-Request-Id': 'id-1' });
    },
  );

  it('recognizes the saved credential in Request headers at an alternate Cloud endpoint', async () => {
    redirect(provider, foreign);
    const input = new Request(provider, { headers: { [headerName]: 'bEaReR   saved-key' } });
    await expectBlocked(request(input), provider);
    expect(receivedHeaders().get(headerName)).toBe('bEaReR   saved-key');

    redirect(provider, foreign);
    const response = await request(input, { headers: { Accept: 'application/json' } });
    expect(response.url).toBe(foreign);
    expect(receivedHeaders().has(headerName)).toBe(false);
    expect(input.headers.get(headerName)).toBe('bEaReR   saved-key');
  });

  it.each(['logged in', 'logged out'])(
    'follows provider redirects with a shared header name when %s',
    async (session) => {
      if (session === 'logged out') {
        cloudConfig.delete();
      }
      cloudConfig.setAuthHeaderName('X-Provider-Auth');
      redirect(provider, foreign);
      await request(provider, { headers: { 'x-provider-auth': 'Bearer provider-key' } });
      expect(visited()).toEqual([provider, foreign]);
      expect(receivedHeaders().get('X-Provider-Auth')).toBe('Bearer provider-key');
    },
  );

  it.each(['', 'Basic gateway-credentials'])(
    'preserves an explicit non-Bearer header %j through a redirect',
    async (value) => {
      redirect(start, foreign);
      await request(start, { headers: { 'x-promptfoo-api-key': value } });
      expect(visited()).toEqual([start, foreign]);
      expect(receivedHeaders().get(headerName)).toBe(value);
    },
  );

  it.each(['Authorization', headerName])(
    'lets fetch strip standard Authorization and forward unrelated provider credentials with auth header %s',
    async (name) => {
      cloudConfig.setAuthHeaderName(name);
      if (name === headerName) {
        cloudConfig.setApiKey('');
      }
      redirect(start, foreign);
      await request(start, {
        headers: { Authorization: credential, 'X-Provider-Auth': 'Bearer provider-key' },
      });
      expect(visited()).toEqual([start, foreign]);
      const initial = new Headers(agent.getCallHistory()!.firstCall()!.headers as HeadersInit);
      expect(initial.get('Authorization')).toBe(credential);
      expect(receivedHeaders().has('Authorization')).toBe(false);
      expect(receivedHeaders().get('X-Provider-Auth')).toBe('Bearer provider-key');
    },
  );

  it('respects manual redirects and rejects redirect: error even for same-origin hops', async () => {
    redirect(start, foreign);
    const manual = await request(start, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(manual.headers.get('location')).toBe(foreign);

    redirect(start, '/next');
    route(next).reply(200, 'ok');
    await expect(request(start, { redirect: 'error' })).rejects.toThrow();
    expect(visited()).toEqual([start, start]);
  });

  it('passes POST data through a frozen dispatcher with transport metadata', async () => {
    route(start).reply(200, 'ok');
    const dispatcher = Object.freeze({ isMockActive: true, dispatch: agent.dispatch.bind(agent) });
    const init = { dispatcher, method: 'POST', body: 'hello' };
    expect(await (await monkeyPatchFetch(start, init)).text()).toBe('ok');
    expect(agent.getCallHistory()!.lastCall()?.body).toBe('hello');
  });

  it('protects credentials injected after a login during compression', async () => {
    cloudConfig.delete();
    redirect(start, foreign, 307);
    const response = request(start, { method: 'POST', body: 'private input', compress: true });
    saveSession();
    await expectBlocked(response, start);
    expect(receivedHeaders().get(headerName)).toBe(credential);
  });

  it('honors cancellation before dispatch', async () => {
    const signal = AbortSignal.abort(new Error('request cancelled'));
    await expect(request(start, { signal })).rejects.toThrow('request cancelled');
    expect(visited()).toEqual([]);
  });

  it('keeps concurrent requests bound to their own origins on a shared dispatcher', async () => {
    redirect(start, provider);
    route(provider).reply(200, 'ok').persist();
    const options = { headers: { [headerName]: credential }, dispatcher: agent };
    const rejected = monkeyPatchFetch(start, options);
    const accepted = monkeyPatchFetch(provider, options);
    await Promise.all([
      expect(rejected).rejects.toThrow('Use the final API URL with promptfoo auth login --host'),
      expect(accepted.then((response) => response.text())).resolves.toBe('ok'),
    ]);
    expect(visited().sort()).toEqual([start, provider]);
    expect(options.dispatcher).toBe(agent);
  });
});

describe.each(['logout', 'host change'])('Cloud redirect protection during %s', (change) => {
  function changeSession() {
    cloudConfig.delete();
    if (change === 'host change') {
      cloudConfig.setApiHost('https://new-cloud.example.test');
      cloudConfig.setApiKey('new-key');
      cloudConfig.setAuthHeaderName('X-New-Auth');
    }
  }

  it.each(['proxy', 'retries'])(
    'persists across a retry in %s and stops retrying on rejection',
    async (layer) => {
      if (layer === 'proxy') {
        route(start).reply(503, '');
      } else {
        route(start).replyWithError(new Error('connection failure'));
      }
      vi.mocked(sleep).mockImplementationOnce(async () => changeSession());
      redirect(start, foreign, 307);
      const options = { headers: { [headerName]: credential }, dispatcher: agent };
      const attempt =
        layer === 'proxy' ? fetchWithProxy(start, options) : fetchWithRetries(start, options, 5000);
      await expectBlocked(attempt, start, start);
      expect(receivedHeaders().get(headerName)).toBe(credential);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(options).toEqual({ headers: { [headerName]: credential }, dispatcher: agent });
    },
  );

  it('persists across an asynchronous cache miss', async () => {
    vi.spyOn(getCache(), 'get').mockImplementationOnce(async () => {
      changeSession();
      return undefined;
    });
    redirect(start, foreign);
    const options = { headers: { [headerName]: credential }, dispatcher: agent };
    await expectBlocked(
      fetchWithCache(start, options, 5000, 'json', { cacheKey: 'account' }),
      start,
    );
    expect(cloudConfig.getApiKey()).not.toBe('saved-key');
    expect(receivedHeaders().get(headerName)).toBe(credential);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(['explicit', 'injected'])(
    'persists while compressing a request with %s auth',
    async (source) => {
      redirect(start, foreign, 303);
      const response = request(start, {
        method: 'POST',
        body: 'private input',
        compress: true,
        headers: source === 'explicit' ? { [headerName]: credential } : undefined,
      });
      changeSession();
      await expectBlocked(response, start);
      expect(receivedHeaders().get('content-encoding')).toBe('gzip');
    },
  );
});

describe('Cloud credentials in monkeyPatchFetch', () => {
  const task = CLOUD_API_HOST + '/api/v1/task';
  const onPrem = 'https://onprem.example.com:8443';
  const teamHeader = 'x-promptfoo-team-id';

  beforeEach(() => {
    cloudConfig.delete();
    cloudConfig.setApiKey('saved-token');
    cloudConfig.setCurrentOrganization('org-1');
    cloudConfig.setCurrentTeamId('team-other', 'org-2');
    cloudConfig.setCurrentTeamId('team-current', 'org-1');
  });

  async function sentHeaders(input: Request | URL | string, options?: FetchOptions) {
    route(input instanceof Request ? input.url : String(input)).reply(200, '{}');
    await request(input, options);
    return receivedHeaders();
  }

  it('merges the saved token and current organization’s team into a task Request', async () => {
    const request = new Request(task, { headers: { 'X-Request-Id': '123' } });
    const headers = await sentHeaders(request);
    expect(headers.get('authorization')).toBe('Bearer saved-token');
    expect(headers.get(teamHeader)).toBe('team-current');
    expect(headers.get('X-Request-Id')).toBe('123');
    expect(request.headers.has('authorization')).toBe(false);
    expect(request.headers.has(teamHeader)).toBe(false);
  });

  it.each([
    ['/api/v1/task/', 'team-current'],
    ['/api/v1/task/harmful', 'team-current'],
    ['/api/v1/task-status', null],
  ] as const)('routes the task team under an on-prem prefix for %s', async (path, team) => {
    cloudConfig.setApiHost(onPrem + '/app');
    const headers = await sentHeaders(new URL(onPrem + '/app' + path));
    expect(headers.get('authorization')).toBe('Bearer saved-token');
    expect(headers.get(teamHeader)).toBe(team);
  });

  it('withholds the persisted team from task requests without a credential', async () => {
    cloudConfig.setApiKey('');
    const headers = await sentHeaders(task);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has(teamHeader)).toBe(false);
  });

  it.each([
    [CLOUD_API_HOST, CLOUD_API_HOST + '.evil.example/api/v1/task'],
    [onPrem, 'https://onprem.example.com/api/v1/task'],
    [onPrem, 'http://onprem.example.com:8443/api/v1/task'],
    ['/', task],
    ['api.promptfoo.app', task],
  ])('withholds credentials for configured host %j and target %s', async (host, url) => {
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', host);
    const headers = await sentHeaders(url);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has(teamHeader)).toBe(false);
  });

  it('preserves inherited credentials and respects replacement headers', async () => {
    const input = new Request(task, {
      headers: { authorization: 'Bearer inherited', 'X-Request-Id': 'only-inherited' },
    });
    const inherited = await sentHeaders(input);
    expect(inherited.get('authorization')).toBe('Bearer inherited');
    expect(inherited.get(teamHeader)).toBe('team-current');

    const headers = await sentHeaders(input, {
      headers: { authorization: 'Bearer explicit', 'X-Promptfoo-Team-Id': 'team-explicit' },
    });
    expect(headers.get('authorization')).toBe('Bearer explicit');
    expect(headers.get(teamHeader)).toBe('team-explicit');
    expect(headers.has('X-Request-Id')).toBe(false);
    expect(input.headers.get('authorization')).toBe('Bearer inherited');
    expect(input.headers.has(teamHeader)).toBe(false);
  });
});

it('validates login tokens only on the chosen origin, including standard Authorization', async () => {
  const me = origin + '/api/v1/users/me';
  redirect(me, foreign);
  vi.spyOn(await import('../src/util/fetch/index'), 'fetchWithProxy').mockImplementation(request);
  await expectBlocked(cloudConfig.validateApiToken('candidate', origin, 'Authorization'), me);
});
