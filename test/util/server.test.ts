import { ChildProcess } from 'node:child_process';

import opener from 'opener';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { VERSION } from '../../src/constants';
import { setLogCallback } from '../../src/logger';
import * as fetchModule from '../../src/util/fetch/index';
import * as readline from '../../src/util/readline';
import {
  __clearFeatureCache,
  BrowserBehavior,
  checkServerFeatureSupport,
  checkServerRunning,
  openAuthBrowser,
  openBrowser,
} from '../../src/util/server';
import { mockProcessEnv } from './utils';

vi.mock('opener', () => ({ default: vi.fn() }));

const auth = 'https://accounts.example/login';
const welcome = 'https://accounts.example/token';
const logs: string[] = [];
const urls = () => vi.mocked(opener).mock.calls.map(([url]) => url);
beforeEach(() => {
  onTestFinished(
    mockProcessEnv({
      API_PORT: '12345',
      PROMPTFOO_REMOTE_GENERATION_URL: 'https://grading.example/task',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'false',
      PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'false',
    }),
  );
  __clearFeatureCache();
  logs.length = 0;
  setLogCallback((message) => logs.push(message));
  vi.mocked(opener)
    .mockReset()
    .mockImplementation((_url, _options, callback) => {
      callback?.(null as unknown as Error, '', '');
      return new ChildProcess();
    });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLogCallback(null);
});

it('probes the configured port silently and reuses only an OK viewer of this version', async () => {
  const probe = vi
    .spyOn(fetchModule, 'fetchWithProxy')
    .mockResolvedValueOnce(Response.json({ status: 'OK', version: VERSION }))
    .mockResolvedValueOnce(Response.json({ status: 'OK', version: 'obsolete' }))
    .mockResolvedValueOnce(Response.json({ status: 'starting', version: VERSION }))
    .mockResolvedValueOnce(Response.json({ status: 'OK', version: VERSION }, { status: 503 }))
    .mockRejectedValueOnce(new Error('connection refused'));
  expect(await checkServerRunning()).toBe(true);
  expect(await checkServerRunning(9000)).toBe(false);
  expect(await checkServerRunning()).toBe(false);
  expect(await checkServerRunning()).toBe(false);
  expect(await checkServerRunning()).toBe(false);
  expect(probe.mock.calls[0][1]?.redirect).toBe('error');
  expect(probe.mock.calls[0][0]).toBe('http://localhost:12345/health');
  expect(new Headers(probe.mock.calls[0][1]?.headers).get('x-promptfoo-silent')).toBe('true');
  expect(probe.mock.calls[1][0]).toBe('http://localhost:9000/health');
});

it('uses the loopback address for both viewer discovery and browser launch when requested', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_VIEWER_LOOPBACK: 'true' }));
  const probe = vi
    .spyOn(fetchModule, 'fetchWithProxy')
    .mockResolvedValueOnce(Response.json({ status: 'OK', version: VERSION }));
  await expect(checkServerRunning(9000)).rejects.toThrow('Restart the viewer');
  expect(probe.mock.calls[0][0]).toBe('http://127.0.0.1:9000/health');
  await openBrowser(BrowserBehavior.OPEN_TO_REPORT, 9000);
  expect(urls()).toEqual(['http://127.0.0.1:9000/report']);
});

const boundary = '2024-03-01T10:00:00Z';
it('includes the version boundary across timezones and caches a decision independently per feature', async () => {
  const probe = vi
    .spyOn(fetchModule, 'fetchWithProxy')
    .mockResolvedValueOnce(Response.json({ buildDate: '2024-03-01T05:00:00-05:00' }))
    .mockResolvedValueOnce(Response.json({ buildDate: '2024-03-01T10:00:00Z' }));
  expect(await checkServerFeatureSupport('unblocking', boundary)).toBe(true);
  expect(await checkServerFeatureSupport('unblocking', boundary)).toBe(true);
  expect(probe).toHaveBeenCalledOnce();
  expect(probe.mock.calls[0][0]).toBe('https://grading.example/version');
  expect(await checkServerFeatureSupport('permissions', '2024-03-01T10:00:01Z')).toBe(false);
  expect(probe).toHaveBeenCalledTimes(2);
});

it('treats unavailable versions conservatively and assumes support for local generation', async () => {
  const probe = vi
    .spyOn(fetchModule, 'fetchWithProxy')
    .mockResolvedValueOnce(Response.json({}))
    .mockRejectedValue(new Error('connection refused'));
  expect(await checkServerFeatureSupport('missing', boundary)).toBe(false);
  expect(await checkServerFeatureSupport('offline', boundary)).toBe(false);
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true' }));
  expect(await checkServerFeatureSupport('local', boundary)).toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it.each([
  [BrowserBehavior.OPEN, ''],
  [BrowserBehavior.OPEN_TO_REPORT, '/report'],
  [BrowserBehavior.OPEN_TO_REDTEAM_CREATE, '/redteam/setup'],
  [BrowserBehavior.OPEN_TO_EVAL_SETUP, '/setup'],
] as const)('opens destination %s at the selected port', async (behavior, path) => {
  await openBrowser(behavior, 9000);
  expect(urls()).toEqual(['http://localhost:9000' + path]);
});

it('opens the configured viewer only after consent in ask mode', async () => {
  const ask = vi
    .spyOn(readline, 'promptYesNo')
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await openBrowser(BrowserBehavior.SKIP);
  expect(ask).not.toHaveBeenCalled();
  await openBrowser(BrowserBehavior.ASK);
  expect(urls()).toEqual([]);
  await openBrowser(BrowserBehavior.ASK);
  expect(ask.mock.calls[0][1]).toBe(false);
  expect(urls()).toEqual(['http://localhost:12345']);
});

it.each([BrowserBehavior.ASK, BrowserBehavior.SKIP])(
  'prints both manual login URLs in mode %s',
  async (behavior) => {
    const ask = vi.spyOn(readline, 'promptYesNo').mockResolvedValue(false);
    await openAuthBrowser(auth, welcome, behavior);
    expect(ask).toHaveBeenCalledTimes(behavior === BrowserBehavior.ASK ? 1 : 0);
    expect(urls()).toEqual([]);
    expect(logs.join()).toContain(auth);
    expect(logs.join()).toContain(welcome);
  },
);

it.each(['viewer', 'auth'])(
  'bounds the foreground %s launcher wait and reports late failures',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ask = vi.spyOn(readline, 'promptYesNo').mockResolvedValue(true);
    const open = () =>
      kind === 'auth'
        ? openAuthBrowser(auth, welcome, BrowserBehavior.ASK)
        : openBrowser(BrowserBehavior.OPEN);
    await open();
    expect(vi.getTimerCount()).toBe(0);
    logs.length = 0;
    vi.mocked(opener)
      .mockClear()
      .mockImplementation(() => new ChildProcess());
    let settled = false;
    const opening = open().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    if (kind === 'auth') {
      expect(ask.mock.calls[0][1]).toBe(true);
      expect(urls()).toEqual([auth]);
      expect(logs.join()).toContain(welcome);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await opening;
    logs.length = 0;
    vi.mocked(opener).mock.calls[0][2]?.(new Error('late launcher failure'), '', '');
    await vi.advanceTimersByTimeAsync(0);
    expect(logs.join()).toContain('late launcher failure');
    if (kind === 'auth') {
      expect(logs.join()).toContain(auth);
    }
  },
);

it('offers manual login when launching fails synchronously', async () => {
  vi.mocked(opener).mockImplementation(() => {
    throw new Error('launcher unavailable');
  });
  await openAuthBrowser(auth, welcome, BrowserBehavior.OPEN);
  expect(logs.join()).toContain('launcher unavailable');
  expect(logs.find((line) => line.includes('Please visit'))).toContain(auth);
  expect(logs.join()).toContain(welcome);
});

it('reports a prompt viewer launch failure before returning', async () => {
  vi.mocked(opener).mockImplementation((_url, _options, callback) => {
    setImmediate(() => callback?.(new Error('launcher unavailable'), '', ''));
    return new ChildProcess();
  });
  await openBrowser(BrowserBehavior.OPEN);
  expect(logs.join()).toContain('launcher unavailable');
});
