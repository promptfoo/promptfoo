import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../../../src/server/server';
import { getLatestVersion } from '../../../src/updates';
import { isRunningUnderNpx } from '../../../src/util/promptfooCommand';
import { setupTestServer } from '../../util/testServer';
import { mockProcessEnv } from '../../util/utils';

const current = vi.hoisted(() => ({ version: '1.0.0' }));
vi.mock('../../../src/constants', async (original) => ({
  ...(await original<typeof import('../../../src/constants')>()),
  get VERSION() {
    return current.version;
  },
}));
vi.mock('../../../src/updates');
vi.mock('../../../src/util/promptfooCommand');

const api = setupTestServer(createApp);
const fetchLatest = vi.mocked(getLatestVersion);
const endpoint = '/api/version';
async function check() {
  return (await api.get(endpoint).expect(200)).body;
}

const minute = 60000;
let restoreEnv: (() => void) | undefined;
let start = Date.UTC(2030, 0, 1);
function at(minutes: number) {
  vi.setSystemTime(start + minutes * minute);
}

beforeEach(() => {
  current.version = '1.0.0';
  vi.mocked(isRunningUnderNpx).mockReturnValue(false);
  fetchLatest.mockResolvedValue('2.0.0');
  vi.useFakeTimers({ toFake: ['Date'] });
  // Expire any process-local cache entry left by an earlier test.
  start += 60 * minute;
  at(0);
});
afterEach(() => {
  vi.useRealTimers();
  restoreEnv?.();
  restoreEnv = undefined;
  vi.resetAllMocks();
});

it.each([
  ['1.0.0', '0.9.0', false],
  ['1.0.0', '1.0.0', false],
  ['1.0.0-beta.1', '1.0.0', true],
  ['1.0.1-rc.1', '1.0.0', false],
  ['0.0.0-development', '99.0.0', false],
  ['0.0.0', '99.0.0', false],
  ['1.0.0', null, false],
  ['custom-build', 'custom-release', true],
  ['custom-build', 'custom-build', false],
] as const)(
  'compares installed %s with upstream %s',
  async (currentVersion, latestVersion, updateAvailable) => {
    current.version = currentVersion;
    fetchLatest.mockResolvedValueOnce(latestVersion as string);
    expect(await check()).toMatchObject({
      currentVersion,
      latestVersion: latestVersion ?? currentVersion,
      updateAvailable,
    });
  },
);

it('uses a cached version for five minutes and throttles retries while serving a stale version', async () => {
  fetchLatest
    .mockResolvedValueOnce('2.0.0')
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue('3.0.0');
  expect((await check()).latestVersion).toBe('2.0.0');
  at(5);
  expect((await check()).latestVersion).toBe('2.0.0');
  expect(fetchLatest).toHaveBeenCalledTimes(1);
  at(6);
  expect(await check()).toMatchObject({ latestVersion: '2.0.0', updateAvailable: true });
  at(6.5);
  expect((await check()).latestVersion).toBe('2.0.0');
  expect(fetchLatest).toHaveBeenCalledTimes(2);
  at(7.1);
  expect((await check()).latestVersion).toBe('3.0.0');
});

it('rechecks when the clock moves behind a successful fetch or a failed attempt', async () => {
  expect((await check()).latestVersion).toBe('2.0.0');
  fetchLatest.mockResolvedValueOnce('3.0.0');
  at(-1);
  expect((await check()).latestVersion).toBe('3.0.0');
  at(10);
  fetchLatest.mockRejectedValueOnce(new Error('offline'));
  expect((await check()).latestVersion).toBe('3.0.0');
  at(6);
  fetchLatest.mockResolvedValueOnce('4.0.0');
  expect((await check()).latestVersion).toBe('4.0.0');
});

it('suppresses a cached update and new lookups when update checks are disabled', async () => {
  expect((await check()).updateAvailable).toBe(true);
  restoreEnv = mockProcessEnv({ PROMPTFOO_DISABLE_UPDATE: 'true' });
  at(6);
  expect(await check()).toMatchObject({
    currentVersion: '1.0.0',
    latestVersion: '1.0.0',
    updateAvailable: false,
  });
  expect(fetchLatest).toHaveBeenCalledTimes(1);
});

const install = 'npm install -g promptfoo@latest';
const npx = 'npx promptfoo@latest';
const standard = { primary: install, alternative: npx, commandType: 'npm' };

it.each([
  { deployment: 'self hosted', env: 'PROMPTFOO_SELF_HOSTED', commands: standard },
  {
    deployment: 'npx',
    env: undefined,
    commands: { primary: npx, alternative: install, commandType: 'npx' },
  },
  {
    deployment: 'official image',
    env: 'PROMPTFOO_OFFICIAL_DOCKER_IMAGE',
    commands: {
      primary: 'docker pull ghcr.io/promptfoo/promptfoo:latest',
      alternative: null,
      commandType: 'docker',
    },
  },
  {
    deployment: 'custom image',
    env: 'PROMPTFOO_RUNNING_IN_DOCKER',
    commands: {
      primary: '',
      alternative: null,
      commandType: 'npm',
      isCustomContainer: true,
    },
  },
])('returns the update commands for $deployment', async ({ deployment, env, commands }) => {
  if (env) {
    restoreEnv = mockProcessEnv({ [env]: 'true' });
  }
  const isNpx = deployment === 'npx';
  vi.mocked(isRunningUnderNpx).mockReturnValue(isNpx);
  const response = await check();
  expect(response).toMatchObject({
    isNpx,
    selfHosted: deployment === 'self hosted',
    commandType: commands.commandType,
  });
  expect(response.updateCommands).toEqual(commands);
});

it('provides the installed version and update guidance when response validation fails', async () => {
  fetchLatest.mockResolvedValueOnce(123 as unknown as string);
  const response = await api.get(endpoint).expect(500);
  expect(response.body).toMatchObject({
    error: 'Failed to check version',
    currentVersion: '1.0.0',
    latestVersion: '1.0.0',
    updateAvailable: false,
    updateCommands: standard,
  });
});
