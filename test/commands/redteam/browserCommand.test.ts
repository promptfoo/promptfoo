import fs from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { redteamReportCommand } from '../../../src/commands/redteam/report';
import { redteamSetupCommand } from '../../../src/commands/redteam/setup';
import { getDefaultPort } from '../../../src/constants';
import logger from '../../../src/logger';
import { startServer } from '../../../src/server/server';
import telemetry from '../../../src/telemetry';
import { getConfigDirectoryPath, setConfigDirectoryPath } from '../../../src/util/config/manage';
import { BrowserBehavior, checkServerRunning, openBrowser } from '../../../src/util/server';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

vi.mock('../../../src/server/server', () => ({ startServer: vi.fn() }));
vi.mock('../../../src/telemetry', () => ({ default: { record: vi.fn() } }));
vi.mock('../../../src/util/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/server')>()),
  checkServerRunning: vi.fn(),
  openBrowser: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe.each([
  ['report', redteamReportCommand, BrowserBehavior.OPEN_TO_REPORT],
  ['setup', redteamSetupCommand, BrowserBehavior.OPEN_TO_REDTEAM_CREATE],
] as const)('redteam %s', (name, register, destination) => {
  function run(...args: string[]) {
    const program = new Command().exitOverride();
    register(program);
    return program.parseAsync([name, ...args], { from: 'user' });
  }

  it('opens the destination on an existing server', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const previousDir = getConfigDirectoryPath();
    vi.mocked(checkServerRunning).mockResolvedValue(true);
    await run();
    expect(openBrowser).toHaveBeenCalledTimes(1);
    const [behavior, port = getDefaultPort()] = vi.mocked(openBrowser).mock.calls[0];
    expect(Number(port)).toBe(getDefaultPort());
    expect(behavior).toBe(destination);
    expect(startServer).not.toHaveBeenCalled();
    expect(telemetry.record).toHaveBeenCalledExactlyOnceWith('redteam ' + name, {});
    expect(getConfigDirectoryPath()).toBe(previousDir);
    expect(warn).not.toHaveBeenCalled();
  });

  it('starts the destination on the default port', async () => {
    vi.mocked(checkServerRunning).mockResolvedValue(false);
    await run();
    const [port, behavior] = vi.mocked(startServer).mock.calls[0];
    expect(Number(port)).toBe(getDefaultPort());
    expect(behavior).toBe(destination);
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ['--port', '--env-file'],
    ['-p', '--env-path'],
  ])(
    'applies %s, %s and the project directory before starting the server',
    async (portFlag, envFlag) => {
      const warn = vi.spyOn(logger, 'warn');
      const dir = createTempDir();
      const env = path.join(dir, 'env');
      onTestFinished(() => {
        setConfigDirectoryPath(undefined);
        removeTempDir(dir);
      });
      onTestFinished(mockProcessEnv({ PROMPTFOO_BROWSER_TEST: 'before' }));
      fs.writeFileSync(env, 'PROMPTFOO_BROWSER_TEST=after\n');
      vi.mocked(checkServerRunning).mockResolvedValue(false);
      vi.mocked(startServer).mockImplementation(async () => {
        expect(process.env.PROMPTFOO_BROWSER_TEST).toBe('after');
        expect(getConfigDirectoryPath()).toBe(dir);
      });
      await run(dir, portFlag, '3017', envFlag, env, '--filter-description', 'legacy');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/--filter-description.*deprecated/));
      expect(telemetry.record).toHaveBeenCalledExactlyOnceWith('redteam ' + name, {});
      expect(startServer).toHaveBeenCalledTimes(1);
      const [port, behavior] = vi.mocked(startServer).mock.calls[0];
      expect(Number(port)).toBe(3017);
      expect(behavior).toBe(destination);
      expect(openBrowser).not.toHaveBeenCalled();
    },
  );
});
