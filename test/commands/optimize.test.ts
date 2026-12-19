import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as timers from 'node:timers/promises';

import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { optimizeCommand } from '../../src/commands/optimize';
import logger from '../../src/logger';
import telemetry from '../../src/telemetry';
import { createCompletedResponse } from '../factories/literalFixtures';
import { mockHttp } from '../providers/mockHttp';

vi.mock('node:timers/promises', async (load) => ({ ...(await load<typeof timers>()) }));

const http = mockHttp('OPENAI_');

let dir: string;
let defaultConfig: string;
let previousExit: typeof process.exitCode;

beforeEach(() => {
  previousExit = process.exitCode;
  process.exitCode = undefined;
  dir = mkdtempSync(path.join(os.tmpdir(), 'promptfoo-optimize-cli-'));
  defaultConfig = path.join(dir, 'config.yaml');
  const env = path.join(dir, 'config.env');
  writeFileSync(env, 'OPENAI_API_KEY=config-key\nOPTIMIZE_CONFIG_ONLY=present');
  const tests = Array.from({ length: 4 }, () => ({
    assert: [{ type: 'contains', value: 'answer' }],
  }));
  writeFileSync(
    defaultConfig,
    JSON.stringify({
      prompts: ['first', 'unused', 'second answer'],
      providers: [
        { id: 'echo', label: 'a', prompts: ['first'] },
        { id: 'echo', label: 'b', prompts: ['second answer'] },
      ],
      tests,
      commandLineOptions: { envPath: env },
    }),
  );
  vi.stubEnv('OPTIMIZE_CONFIG_ONLY', undefined);
  http.mockImplementation(async () =>
    Response.json(createCompletedResponse('{"candidates":[{"prompt":"suggested answer"}]}')),
  );
  vi.spyOn(logger, 'info');
  vi.spyOn(logger, 'error');
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = previousExit;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function suggestionRequests() {
  return http.mock.calls.filter(([req]) => req.url.includes('/responses'));
}

function authorizations() {
  return new Set(suggestionRequests().map(([req]) => req.headers.get('authorization')));
}

function cli(config?: string, ...args: string[]) {
  const program = new Command().exitOverride();
  optimizeCommand(program, {}, config);
  return program.parseAsync(['optimize', ...args], { from: 'user' });
}

it('uses the default config, environment and first pair to print the improved prompt', async () => {
  await cli(defaultConfig);
  expect(process.exitCode).toBeUndefined();
  expect(logger.info).toHaveBeenCalledWith('Baseline search: first (0)');
  expect(authorizations()).toEqual(new Set(['Bearer config-key']));
  expect(logger.info).toHaveBeenCalledWith('suggested answer');
  expect(logger.info).toHaveBeenCalledWith('Best search: first [optimized 1] (4)');
  expect(telemetry.record).toHaveBeenCalledWith(
    'command_used',
    expect.objectContaining({ name: 'optimize - started' }),
  );
});

it('honors explicit selections and environment, reporting held-out scores on a tie', async () => {
  const env = path.join(dir, 'explicit.env');
  writeFileSync(env, 'OPENAI_API_KEY=cli-key');
  await cli(
    'unused.yaml',
    '-c',
    defaultConfig,
    '--prompt-index',
    '2',
    '--provider-index',
    '1',
    '--validation-split',
    '0.25',
    '--env-file',
    env,
  );
  expect(process.exitCode).toBeUndefined();
  expect(authorizations()).toEqual(new Set(['Bearer cli-key']));
  expect(process.env.OPTIMIZE_CONFIG_ONLY).toBeUndefined();
  expect(logger.info).toHaveBeenCalledWith('Baseline validation: second answer (1)');
  expect(logger.info).toHaveBeenCalledWith('Best validation: second answer (1)');
  expect(logger.info).toHaveBeenCalledWith('Best search: second answer (3)');
  expect(logger.info).toHaveBeenCalledWith('second answer');
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Baseline remains strongest'));
  expect(telemetry.record).toHaveBeenCalledWith(
    'command_used',
    expect.objectContaining({ name: 'optimize', searchTestCount: 3, validationTestCount: 1 }),
  );
});

it.each([
  ['--prompt-index', '-1'],
  ['--provider-index', '1.5'],
  ['--validation-split', '0.75'],
  ['--validation-split', '0.2typo'],
])('rejects malformed selections %s %s', async (flag, value) => {
  await expect(cli(defaultConfig, flag, value)).rejects.toThrow(flag + ' must be');
});

it('explains how to provide a missing config and fails the command', async () => {
  await cli();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('--config'));
  expect(process.exitCode).toBe(1);
});

it('reports the available indices on an out-of-range selection', async () => {
  await cli(defaultConfig, '--provider-index', '2');
  expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Provider index 2.*0-1/));
  expect(process.exitCode).toBe(1);
});

it.each([0, 25])(
  'uses command options including a %i ms delay over eval defaults',
  async (delay) => {
    // The command supplies an abort signal, so Echo uses the cancellable timer.
    const sleep = vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
    const tests = Array.from({ length: 5 }, (_, i) => ({ vars: { row: String(i) } }));
    writeFileSync(
      defaultConfig,
      JSON.stringify({
        providers: ['echo'],
        prompts: [`start ${delay} {{row}}`],
        tests,
        defaultTest: { assert: [{ type: 'contains', value: 'answer' }] },
        evaluateOptions: { maxConcurrency: 7, repeat: 1, delay: 100, filterRange: '0:4' },
        commandLineOptions: {
          maxConcurrency: 3,
          repeat: 2,
          delay,
          filterRange: '1:3',
          generateSuggestions: true,
          suggestionsCount: 2,
        },
      }),
    );
    vi.stubEnv('OPENAI_API_KEY', 'fixture');
    await cli(defaultConfig);
    expect(process.exitCode).toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(
      `Best search: start ${delay} {{row}} [optimized 1] (4)`,
    );
    expect(telemetry.record).toHaveBeenCalledWith(
      'command_used',
      expect.objectContaining({ name: 'optimize', searchTestCount: 2, validationTestCount: 0 }),
    );
    // Two selected rows, each repeated twice for baseline and both candidate prompts.
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(delay ? Array(12).fill(delay) : []);
    for (const [, , options] of sleep.mock.calls) {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(suggestionRequests()).toHaveLength(2);
  },
);

it.each(['SIGINT', 'SIGTERM'] as const)(
  'cancels suggestions and restores listeners on %s',
  async (signal) => {
    writeFileSync(
      defaultConfig,
      JSON.stringify({
        providers: ['echo'],
        prompts: ['cancel ' + signal],
        tests: [{ assert: [{ type: 'contains', value: 'answer' }] }],
      }),
    );
    vi.stubEnv('OPENAI_API_KEY', 'fixture');
    const before = process.listeners(signal);
    const other = signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT';
    const otherBefore = process.listeners(other);
    http.mockImplementationOnce(async () => {
      const cancel = process.listeners(signal).find((fn) => !before.includes(fn));
      cancel?.(signal);
      return Response.json(createCompletedResponse('{"candidates":[{"prompt":"late answer"}]}'));
    });
    await cli(defaultConfig);
    expect(process.exitCode).toBe(signal === 'SIGINT' ? 130 : 143);
    expect(logger.error).toHaveBeenCalledWith('Operation cancelled');
    expect(logger.info).not.toHaveBeenCalledWith('late answer');
    expect(process.listeners(signal)).toEqual(before);
    expect(process.listeners(other)).toEqual(otherBefore);
  },
);
