import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import files from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import chalk from 'chalk';
import { Command } from 'commander';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { logsCommand } from '../../src/commands/logs';
import logger from '../../src/logger';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/logger');
vi.mock('../../src/telemetry');
let dir: string;
const debug = 'promptfoo-debug-a.log';
const error = 'promptfoo-error-b.log';
const file = (filename: string) => path.join(dir, filename);
function save(filename: string, text: string, time = 100) {
  fs.writeFileSync(file(filename), text);
  fs.utimesSync(file(filename), time, time);
  return file(filename);
}

beforeEach(() => {
  dir = createTempDir();
  const { debugLogFile, errorLogFile } = cliState;
  const code = process.exitCode;
  onTestFinished(mockProcessEnv({ PROMPTFOO_LOG_DIR: dir }));
  onTestFinished(() => {
    cliState.debugLogFile = debugLogFile;
    cliState.errorLogFile = errorLogFile;
    process.exitCode = code;
    vi.restoreAllMocks();
    removeTempDir(dir);
  });
  cliState.debugLogFile = undefined;
  cliState.errorLogFile = undefined;
});

async function run(...args: string[]) {
  const cmd = new Command().enablePositionalOptions();
  logsCommand(cmd);
  process.exitCode = 0;
  const info = vi.mocked(logger.info).mockClear();
  const warning = vi.mocked(logger.warn).mockClear();
  const errors = vi.mocked(logger.error).mockClear();
  await cmd.parseAsync(['logs', ...args], { from: 'user' });
  const lines = info.mock.calls.map(([msg]) => stripVTControlCharacters(String(msg)));
  return {
    code: process.exitCode,
    stdout: lines.join('\n'),
    content: lines.at(-1),
    warning: warning.mock.calls.map(([text]) => text).join('\n'),
    error: errors.mock.calls.map(([text]) => text).join('\n'),
  };
}

it.each(['--list', 'list'])(
  'shows the newest logs first and filters the %s listing by type',
  async (flag) => {
    save(debug, 'hello');
    save(error, 'x'.repeat(1536), 200);
    save('unrelated-debug.log', 'ignore');
    save('promptfoo-error-b.txt', 'ignore');
    const all = (await run(flag)).stdout;
    expect(all).toMatch(/promptfoo-debug-a\.log.*debug.*5 B/);
    expect(all).toMatch(/promptfoo-error-b\.log.*error.*1\.5 KB/);
    expect(all.indexOf(error)).toBeLessThan(all.indexOf(debug));
    expect(all).not.toMatch(/unrelated|\.txt/);
    const filtered = (await run(flag, '--type', 'error')).stdout;
    expect(filtered).toContain(error);
    expect(filtered).not.toContain(debug);
  },
);

it('falls back from the requested session to its newest file', async () => {
  save(error, 'recent error', 300);
  save(debug, 'recent debug', 200);
  cliState.errorLogFile = save('promptfoo-error-old.log', 'session error');
  cliState.debugLogFile = save('promptfoo-debug-old.log', 'session debug');
  expect(await run()).toMatchObject({
    content: 'session debug',
    stdout: expect.stringContaining('current CLI session'),
  });
  expect((await run('--type', 'error')).content).toBe('session error');
  fs.unlinkSync(cliState.debugLogFile);
  expect((await run()).content).toBe('session error');
  expect((await run('--type', 'debug')).content).toBe('recent debug');
  fs.unlinkSync(cliState.errorLogFile);
  const result = await run();
  expect(result.content).toBe('recent error');
  expect(result.stdout).not.toContain('current CLI session');
});

it('reads named and absolute log files and finds the latest partial match of the requested type', async () => {
  const first = save('promptfoo-error-mark-a.log', 'first');
  save('promptfoo-error-mark-b.log', 'second', 200);
  cliState.debugLogFile = save('promptfoo-debug-mark-c.log', 'current', 300);
  save('other-error-mark.log', 'not a log', 400);
  save('promptfoo-error-mark.txt', 'not a log', 500);
  expect((await run(first)).content).toBe('first');
  expect((await run(path.basename(first))).content).toBe('first');
  expect((await run('--type', 'error', 'mark')).content).toBe('second');
});

it('still finds a partial match when another log disappears during lookup', async () => {
  save(debug, 'kept');
  const missing = save('promptfoo-debug-b.log', 'removed', 200);
  const stat = files.stat;
  vi.spyOn(files, 'stat').mockImplementation(async (filename) => {
    if (filename === missing) {
      throw new Error('ENOENT');
    }
    return stat(filename);
  });
  expect((await run('debug-')).content).toBe('kept');
});

it('applies the case-insensitive expression to the selected tail and retains matching text', async () => {
  const level = chalk.level;
  onTestFinished(() => {
    chalk.level = level;
  });
  chalk.level = 1;
  const matching = '[ERROR] 2\n  error 3';
  save(debug, 'error 1\n' + matching + '\nother\n');
  const args = ['--lines', '3', '--grep', 'error.? [0-9]'];
  await run(...args);
  expect(logger.info).toHaveBeenCalledWith(chalk.red(matching));
  await run(...args, '--no-color');
  expect(logger.info).toHaveBeenCalledWith(matching);
  expect((await run('--grep', 'absent')).content).toContain('No lines matching');
});

it('warns only on a full large read and selects complete first and last lines', async () => {
  save(debug, 'first\n' + 'middle'.repeat(180_000) + '\nlast-1\nlast-2\n');
  expect((await run()).warning).toContain('Log file is large');
  expect(await run('--head', '1')).toMatchObject({ content: 'first', warning: '' });
  expect(await run('-n', '2')).toMatchObject({ content: 'last-1\nlast-2', warning: '' });
});

it('distinguishes an empty listing, a failed lookup and a readable empty file', async () => {
  expect(await run('list')).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('No log files'),
  });
  expect(await run()).toMatchObject({ code: 1, error: expect.stringContaining(dir) });
  fs.rmdirSync(dir);
  expect(await run('partial')).toMatchObject({
    code: 1,
    error: expect.stringContaining('partial'),
  });
  fs.mkdirSync(dir);
  save(debug, '');
  expect(await run('unknown')).toMatchObject({
    code: 1,
    error: expect.stringContaining('unknown'),
  });
  expect(await run()).toMatchObject({ code: 0, content: expect.stringContaining('empty') });
});

it('reports the path when reading is forbidden and the underlying cause when reading fails', async () => {
  const filename = save(debug, 'private value');
  vi.spyOn(files, 'access').mockRejectedValueOnce(new Error('EACCES'));
  const denied = await run(filename);
  expect(denied).toMatchObject({ code: 1, error: expect.stringContaining(filename) });
  expect(denied.error).toContain('Permission denied');
  expect(denied.stdout).not.toContain('private value');
  vi.spyOn(files, 'readFile').mockRejectedValueOnce(new Error('disconnected'));
  expect(await run(filename)).toMatchObject({
    code: 1,
    error: expect.stringContaining('disconnected'),
  });
});

it.each([
  [['--type', 'invalid'], 'Invalid log type'],
  [['list', '--type', 'invalid'], 'Invalid log type'],
  [['--lines', '0'], '--lines'],
  [['--head', '2.5'], '--head'],
  [['--head', 'invalid'], '--head'],
  [['--grep', '['], 'Invalid grep'],
] as const)('rejects invalid log options %j before displaying the file', async (args, reason) => {
  save(debug, 'readable');
  const result = await run(...args);
  expect(result).toMatchObject({ code: 1, error: expect.stringContaining(reason) });
  expect(result.stdout).not.toContain('readable');
});

async function follow(stopSignal: 'SIGINT' | 'SIGTERM' = 'SIGINT') {
  save(debug, 'before\n');
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
  vi.spyOn(fs, 'watch').mockReturnValue(watcher as unknown as fs.FSWatcher);
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const previous = new Set(process.listeners(stopSignal));
  const handlers = ['SIGINT', 'SIGTERM'] as const;
  const before = handlers.map((event) => process.listeners(event));
  const following = run('--follow', '--no-color', debug);
  const signal = () => process.listeners(stopSignal).find((handler) => !previous.has(handler));
  async function stop() {
    signal()?.(stopSignal);
    expect(handlers.map((event) => process.listeners(event))).toEqual(before);
    await vi.advanceTimersByTimeAsync(100);
    return following;
  }
  await vi.waitFor(() => expect(signal()).toBeDefined());
  onTestFinished(async () => {
    if (signal()) {
      await stop();
    }
  });
  function append(text: string) {
    fs.appendFileSync(file(debug), text);
    watcher.emit('change');
  }
  return { watcher, output, stop, append };
}

it('coalesces appends into one read and cancels the queued update at shutdown', async () => {
  const { watcher, output, stop, append } = await follow();
  const open = vi.spyOn(files, 'open');
  append('more\n');
  await vi.advanceTimersByTimeAsync(50);
  append('é\n');
  await vi.advanceTimersByTimeAsync(100);
  await vi.waitFor(() => expect(output).toHaveBeenCalledExactlyOnceWith('more\né\n'));
  const handle = await open.mock.results[0].value;
  await vi.waitFor(() => expect(handle.fd).toBe(-1));
  append('cancelled\n');
  const initial = await stop();
  expect(initial.content).toBe('before');
  expect(output).toHaveBeenCalledExactlyOnceWith('more\né\n');
  expect(open).toHaveBeenCalledOnce();
  expect(watcher.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('continues following after a transient read failure without dropping the missed bytes', async () => {
  const { output, stop, append } = await follow('SIGTERM');
  vi.spyOn(files, 'stat').mockRejectedValueOnce(new Error('file removed'));
  append('one\n');
  await vi.advanceTimersByTimeAsync(100);
  expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('file removed'));
  append('two\n');
  await vi.advanceTimersByTimeAsync(100);
  await vi.waitFor(() => expect(output).toHaveBeenCalledExactlyOnceWith('one\ntwo\n'));
  await stop();
});
