import confirm from '@inquirer/confirm';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configCommand } from '../../src/commands/config';
import { getUserEmail } from '../../src/globalConfig/accounts';
import { cloudConfig } from '../../src/globalConfig/cloud';
import { writeGlobalConfig } from '../../src/globalConfig/globalConfig';
import logger from '../../src/logger';
import telemetry from '../../src/telemetry';

vi.mock('@inquirer/confirm');
const email = 'author@example.com';
const savedExit = process.exitCode;
function run(verb: string, ...args: string[]) {
  const program = new Command().exitOverride();
  configCommand(program);
  return program.parseAsync(['config', verb, 'email', ...args], { from: 'user' });
}
beforeEach(() => {
  process.exitCode = undefined;
  writeGlobalConfig({ account: { email } });
  cloudConfig.delete();
  vi.mocked(confirm).mockReset();
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  vi.spyOn(logger, 'error');
  vi.spyOn(logger, 'info');
});
afterEach(() => {
  process.exitCode = savedExit;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  ['unset', '--force'],
  ['set', 'replacement@example.com'],
])('refuses to %s a cloud-managed email', async (verb, arg) => {
  cloudConfig.setApiKey('saved');
  await run(verb, arg);
  expect(process.exitCode).toBe(1);
  expect(getUserEmail()).toBe(email);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('auth logout'));
});

it('preserves the saved value on invalid input', async () => {
  await run('set', 'invalid');
  expect(getUserEmail()).toBe(email);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Invalid email address'));
  expect(process.exitCode).toBe(1);
});

it('reads back a changed address and unsets it without prompting when forced', async () => {
  const updated = 'author+new@example.com';
  await run('set', updated);
  expect(getUserEmail()).toBe(updated);
  await run('get');
  expect(logger.info).toHaveBeenCalledWith(updated);
  await run('unset', '-f');
  expect(getUserEmail()).toBeNull();
  await run('unset');
  expect(confirm).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('No email is currently set'));
  expect(process.exitCode).toBeUndefined();
});

it('leaves the account intact until the user confirms its removal', async () => {
  vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await run('unset');
  expect(confirm).toHaveBeenCalledWith({ default: false, message: expect.stringContaining(email) });
  expect(getUserEmail()).toBe(email);
  await run('unset');
  expect(getUserEmail()).toBeNull();
});

it('directs users without a saved email to the appropriate command', async () => {
  writeGlobalConfig({});
  await run('get');
  expect(logger.info).toHaveBeenLastCalledWith(expect.stringContaining('config set email'));
  vi.stubEnv('PROMPTFOO_API_KEY', 'token');
  await run('get');
  expect(logger.info).toHaveBeenLastCalledWith(expect.stringContaining('auth whoami'));
});
