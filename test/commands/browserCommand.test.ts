import fs from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import opener from 'opener';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { evalSetupCommand } from '../../src/commands/evalSetup';
import { redteamReportCommand } from '../../src/commands/redteam/report';
import { redteamSetupCommand } from '../../src/commands/redteam/setup';
import { getDefaultPort, VERSION } from '../../src/constants';
import logger from '../../src/logger';
import { ServerError } from '../../src/server/errors';
import { startServer } from '../../src/server/server';
import telemetry from '../../src/telemetry';
import { getConfigDirectoryPath, setConfigDirectoryPath } from '../../src/util/config/manage';
import { BrowserBehavior } from '../../src/util/server';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('opener', () => ({ default: vi.fn((_url, _opts, done) => done(null)) }));
vi.mock('../../src/server/server', () => ({ startServer: vi.fn() }));
vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));

afterEach(() => {
  vi.restoreAllMocks();
});

function health(version: string) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ status: 'OK', version }));
}

it('rejects the legacy redteam filter on eval setup', async () => {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  evalSetupCommand(program);
  await expect(
    program.parseAsync(['setup', '--filter-description', 'legacy'], { from: 'user' }),
  ).rejects.toMatchObject({ code: 'commander.unknownOption' });
});

describe.each([
  ['eval setup', evalSetupCommand, BrowserBehavior.OPEN_TO_EVAL_SETUP, '/setup'],
  ['redteam setup', redteamSetupCommand, BrowserBehavior.OPEN_TO_REDTEAM_CREATE, '/redteam/setup'],
  ['redteam report', redteamReportCommand, BrowserBehavior.OPEN_TO_REPORT, '/report'],
] as const)('%s', (event, register, destination, route) => {
  function run(...args: string[]) {
    const program = new Command().exitOverride();
    register(program);
    return program.parseAsync([event.split(' ')[1], ...args], { from: 'user' });
  }

  it.each([undefined, '15582'])('opens the destination with API_PORT=%s', async (apiPort) => {
    onTestFinished(mockProcessEnv({ API_PORT: apiPort }));
    const port = apiPort ?? getDefaultPort();
    const probe = health(VERSION);
    const warn = vi.spyOn(logger, 'warn');
    const previousDir = getConfigDirectoryPath();
    await run();
    expect(String(probe.mock.calls[0][0])).toBe(`http://localhost:${port}/health`);
    expect(opener).toHaveBeenCalledOnce();
    expect(vi.mocked(opener).mock.calls[0][0]).toBe(`http://localhost:${port}${route}`);
    expect(startServer).not.toHaveBeenCalled();
    expect(telemetry.record).toHaveBeenCalledExactlyOnceWith(event, {});
    expect(getConfigDirectoryPath()).toBe(previousDir);
    expect(warn).not.toHaveBeenCalled();
  });

  const envFile = null;
  it.each([
    [15582, '15582', ['--env-file', envFile]],
    [15583, '15582', ['--port', '15583', '--env-file', envFile]],
    [15583, '15582', ['--env-file', envFile, '-p', '15583']],
    [15583, '15582', ['-p', '15583', '--env-path', envFile]],
    [3017, undefined, ['--port', '3017', '--env-file', envFile]],
    [3017, undefined, ['-p', '3017', '--env-path', envFile]],
  ] as const)(
    'starts port %s in the project with API_PORT=%s and arguments %j',
    async (expectedPort, apiPort, args) => {
      onTestFinished(mockProcessEnv({ API_PORT: apiPort, PROMPTFOO_BROWSER_TEST: 'before' }));
      const healthPort = apiPort ?? getDefaultPort();
      const probe = health('incompatible');
      const warn = vi.spyOn(logger, 'warn');
      const dir = createTempDir();
      onTestFinished(() => {
        setConfigDirectoryPath(undefined);
        removeTempDir(dir);
      });
      const env = path.join(dir, 'env');
      fs.writeFileSync(env, 'PROMPTFOO_BROWSER_TEST=after\n');
      vi.mocked(startServer).mockImplementationOnce(async (port, behavior) => {
        expect(Number(port)).toBe(expectedPort);
        expect(behavior).toBe(destination);
        expect(getConfigDirectoryPath()).toBe(dir);
        expect(process.env.PROMPTFOO_BROWSER_TEST).toBe('after');
      });
      const filter = event === 'eval setup' ? [] : ['--filter-description', 'legacy'];
      await run(dir, ...args.map((arg) => arg ?? env), ...filter);
      expect(String(probe.mock.calls[0][0])).toBe(`http://localhost:${healthPort}/health`);
      if (filter.length) {
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/--filter-description.*deprecated/),
        );
      }
      expect(telemetry.record).toHaveBeenCalledExactlyOnceWith(event, {});
      expect(startServer).toHaveBeenCalledOnce();
      expect(startServer).toHaveResolved();
      expect(opener).not.toHaveBeenCalled();
    },
  );

  it.each(['shutdown', 'error', 'server error'])('starts once by default (%s)', async (end) => {
    onTestFinished(mockProcessEnv({ API_PORT: undefined }));
    const probe = health('incompatible');
    if (end === 'shutdown') {
      await run();
    } else {
      const cause = new Error('Port unavailable');
      const error =
        end === 'server error' ? new ServerError(cause, getDefaultPort(), 'startup') : cause;
      vi.mocked(startServer).mockRejectedValueOnce(error);
      const startup = run();
      await expect(startup).rejects.toThrow('Port unavailable');
      await expect(startup).rejects.toBe(error);
    }
    expect(startServer).toHaveBeenCalledOnce();
    expect(String(probe.mock.calls[0][0])).toBe(`http://localhost:${getDefaultPort()}/health`);
    const [port, behavior] = vi.mocked(startServer).mock.calls[0];
    expect(Number(port)).toBe(getDefaultPort());
    expect(behavior).toBe(destination);
    expect(opener).not.toHaveBeenCalled();
  });
});
