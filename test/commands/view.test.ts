import fs from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { expect, it, onTestFinished, vi } from 'vitest';
import { viewCommand } from '../../src/commands/view';
import logger from '../../src/logger';
import { startServer } from '../../src/server/server';
import { getConfigDirectoryPath, setConfigDirectoryPath } from '../../src/util/config/manage';
import { BrowserBehavior } from '../../src/util/server';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/server/server', () => ({ startServer: vi.fn() }));

async function run(...args: string[]) {
  const program = new Command();
  viewCommand(program);
  await program.parseAsync(['view', ...args], { from: 'user' });
}

it.each([
  [[], BrowserBehavior.ASK],
  [['--no'], BrowserBehavior.SKIP],
  [['-y'], BrowserBehavior.OPEN],
  [['-n', '--yes'], BrowserBehavior.OPEN],
] as const)('starts the configured port with the browser policy for %j', async (args, policy) => {
  onTestFinished(mockProcessEnv({ API_PORT: '15581' }));
  const config = getConfigDirectoryPath();
  await run(...args);
  expect(startServer).toHaveBeenCalledExactlyOnceWith(15581, policy);
  expect(getConfigDirectoryPath()).toBe(config);
});

it('applies the directory and env file before starting and reports the obsolete filter', async () => {
  const dir = createTempDir();
  onTestFinished(() => {
    setConfigDirectoryPath(undefined);
    removeTempDir(dir);
  });
  onTestFinished(mockProcessEnv({ PROMPTFOO_VIEW_TEST: 'before' }));
  const env = path.join(dir, 'env');
  fs.writeFileSync(env, 'PROMPTFOO_VIEW_TEST=after\n');
  const warn = vi.spyOn(logger, 'warn');
  onTestFinished(() => {
    warn.mockRestore();
  });
  vi.mocked(startServer).mockImplementationOnce(async () => {
    expect(getConfigDirectoryPath()).toBe(dir);
    expect(process.env.PROMPTFOO_VIEW_TEST).toBe('after');
  });
  await run(dir, '--env-file', env, '--port', '15582', '--filter-description', 'abc');
  expect(startServer).toHaveBeenCalledExactlyOnceWith(15582, BrowserBehavior.ASK);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/filter-description.*deprecated/));
});

it.each([
  [[], BrowserBehavior.ASK],
  [['--no'], BrowserBehavior.SKIP],
  [['--yes'], BrowserBehavior.OPEN],
] as const)('preserves %j when opening a specific eval', async (args, policy) => {
  await run('--port', '15582', '--id', 'imported/eval?#1', ...args);
  expect(startServer).toHaveBeenCalledExactlyOnceWith(
    15582,
    policy,
    '/eval/imported%2Feval%3F%231',
  );
});
