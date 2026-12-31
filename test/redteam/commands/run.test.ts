import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { EmailValidationError } from '../../../src/globalConfig/accounts';
import logger from '../../../src/logger';
import { redteamRunCommand } from '../../../src/redteam/commands/run';
import { doRedteamRun } from '../../../src/redteam/shared';
import { ProbeLimitExceededError } from '../../../src/redteam/types';
import { getConfigFromCloud } from '../../../src/util/cloud';
import { createTempDir, removeTempDir } from '../../util/utils';

vi.mock('../../../src/redteam/shared', () => ({ doRedteamRun: vi.fn() }));
vi.mock('../../../src/util/cloud', { spy: true });

const config = '12345678-1234-1234-1234-123456789012';
const target = '87654321-4321-4321-4321-210987654321';
let exitCode: typeof process.exitCode;

function run(...args: string[]) {
  const program = new Command().exitOverride();
  redteamRunCommand(program);
  return program.parseAsync(['run', ...args], { from: 'user' });
}

vi.mock('../../../src/telemetry');

beforeEach(() => {
  exitCode = process.exitCode;
  process.exitCode = 0;
  vi.mocked(doRedteamRun).mockReset();
  vi.mocked(getConfigFromCloud)
    .mockReset()
    .mockRejectedValue(new Error('Unexpected cloud request'));
  vi.spyOn(logger, 'error');
});

afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

it('selects the requested cloud target, preserves its server settings and forwards scan overrides', async () => {
  vi.mocked(getConfigFromCloud).mockResolvedValue({
    prompts: ['prompt'],
    providers: [],
    targets: [{ id: 'echo', label: 'server' }],
    description: 'stored',
  });
  await run(
    '-c',
    config,
    '-t',
    target,
    '-d',
    'nightly',
    '--tag',
    'build=old',
    '--tag',
    'build=a=b',
    '--tag',
    'empty=',
    '--tag',
    '__proto__=own',
  );
  expect(getConfigFromCloud).toHaveBeenCalledWith(config, target);
  const options = vi.mocked(doRedteamRun).mock.calls[0][0];
  expect(options).toMatchObject({
    loadedFromCloud: true,
    eventSource: 'cli',
    target,
    liveRedteamConfig: { description: 'nightly', targets: [{ id: 'echo', label: 'server' }] },
    tags: { build: 'a=b', empty: '' },
  });
  expect(options.config).toBeUndefined();
  expect(options).not.toHaveProperty('tag');
  expect(Object.getPrototypeOf(options.tags)).toBe(Object.prototype);
  expect(Object.getOwnPropertyDescriptor(options.tags, '__proto__')?.value).toBe('own');
});

it('supplies the selected target for older servers that omit it and preserves inherited metadata', async () => {
  vi.mocked(getConfigFromCloud).mockResolvedValue({
    prompts: ['prompt'],
    providers: [],
    targets: [],
    description: 'stored',
  });
  await run('-c', config, '-t', target);
  const options = vi.mocked(doRedteamRun).mock.calls[0][0];
  expect(options.liveRedteamConfig).toMatchObject({
    description: 'stored',
    targets: [{ id: 'promptfoo://provider/' + target }],
  });
  expect(options).not.toHaveProperty('tags');
});

it.each([
  { name: 'a local config', args: ['-c', 'config.yaml'] },
  { name: 'the default config', args: [] },
])('rejects a cloud target override with $name', async ({ args }) => {
  await run(...args, '-t', target);
  expect(process.exitCode).toBe(1);
  expect(doRedteamRun).not.toHaveBeenCalled();
  expect(getConfigFromCloud).not.toHaveBeenCalled();
});

it('rejects a malformed target before requesting the cloud config', async () => {
  await expect(run('-c', config, '-t', 'invalid')).rejects.toThrow(/UUID/);
  expect(getConfigFromCloud).not.toHaveBeenCalled();
  expect(doRedteamRun).not.toHaveBeenCalled();
});

it('rejects a tag without a key before running', async () => {
  await expect(run('--tag', '=value')).rejects.toThrow(/key=value/);
  expect(doRedteamRun).not.toHaveBeenCalled();
});

it.each([
  new EmailValidationError('email_verification_required', 'unverified'),
  new ProbeLimitExceededError(100, 100),
])('returns a failing exit code for %s without a duplicate diagnostic', async (error) => {
  vi.mocked(doRedteamRun).mockRejectedValue(error);
  await run();
  expect(process.exitCode).toBe(1);
  expect(logger.error).not.toHaveBeenCalled();
});

it('reports unexpected failures and releases the run-specific generation settings', async () => {
  const failure = new Error('provider offline');
  vi.mocked(doRedteamRun).mockImplementation(async () => {
    expect(cliState.remote).toBe(true);
    expect(cliState.maxConcurrency).toBe(3);
    throw failure;
  });
  await run('--remote', '-j', '3');
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(failure.stack!));
  expect(process.exitCode).toBe(1);
  expect(cliState.remote).toBe(false);
  expect(cliState.maxConcurrency).toBeUndefined();
});

it('keeps a caller env file parsed by the parent command through generation and evaluation', async () => {
  const program = new Command().exitOverride();
  redteamRunCommand(program);
  const temp = createTempDir();
  onTestFinished(() => removeTempDir(temp));
  const envPath = path.join(temp, 'caller.env');
  writeFileSync(envPath, '');
  program.option('--env-file, --env-path <path>');
  await program.parseAsync(['node', 'test', 'run', '--env-file', envPath]);
  expect(doRedteamRun).toHaveBeenCalledWith(expect.objectContaining({ envPath: envPath }));
});
