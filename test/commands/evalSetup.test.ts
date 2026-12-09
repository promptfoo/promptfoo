import fs from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import opener from 'opener';
import { expect, it, onTestFinished, vi } from 'vitest';
import { evalSetupCommand } from '../../src/commands/evalSetup';
import { VERSION } from '../../src/constants';
import { startServer } from '../../src/server/server';
import telemetry from '../../src/telemetry';
import { getConfigDirectoryPath, setConfigDirectoryPath } from '../../src/util/config/manage';
import { BrowserBehavior } from '../../src/util/server';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('opener', () => ({ default: vi.fn((_url, _opts, done) => done(null)) }));
vi.mock('../../src/server/server', () => ({ startServer: vi.fn() }));
vi.mock('../../src/telemetry');

async function setup(...args: string[]) {
  const cmd = new Command();
  evalSetupCommand(cmd);
  await cmd.parseAsync(['setup', ...args], { from: 'user' });
}
function health(version: string) {
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ status: 'OK', version }));
  onTestFinished(() => request.mockRestore());
  return request;
}

it('opens the setup page on a compatible running server at the configured port', async () => {
  onTestFinished(mockProcessEnv({ API_PORT: '15582' }));
  const probe = health(VERSION);
  await setup();
  expect(String(probe.mock.calls[0][0])).toBe('http://localhost:15582/health');
  expect(vi.mocked(opener).mock.calls[0][0]).toBe('http://localhost:15582/setup');
  expect(telemetry.record).toHaveBeenCalledWith('eval setup', {});
  expect(startServer).not.toHaveBeenCalled();
});

it.each([
  [15582, []],
  [15583, ['-p', '15583']],
] as const)(
  'applies the directory and env and starts port %s if the server version differs',
  async (expectedPort, args) => {
    health('incompatible');
    const dir = createTempDir();
    onTestFinished(() => {
      setConfigDirectoryPath(undefined);
      removeTempDir(dir);
    });
    onTestFinished(mockProcessEnv({ API_PORT: '15582', PROMPTFOO_SETUP_TEST: 'before' }));
    const env = path.join(dir, 'env');
    fs.writeFileSync(env, 'PROMPTFOO_SETUP_TEST=after\n');
    vi.mocked(startServer).mockImplementationOnce(async (port, behavior) => {
      expect(Number(port)).toBe(expectedPort);
      expect(behavior).toBe(BrowserBehavior.OPEN_TO_EVAL_SETUP);
      expect(getConfigDirectoryPath()).toBe(dir);
      expect(process.env.PROMPTFOO_SETUP_TEST).toBe('after');
    });
    await setup(dir, '--env-file', env, ...args);
    expect(startServer).toHaveBeenCalledOnce();
    expect(opener).not.toHaveBeenCalled();
  },
);
