import { Console } from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import winston from 'winston';
import { createTempDir, removeTempDir } from './util/utils';

const install = vi.hoisted(() => vi.fn());
vi.mock('source-map-support', () => ({ install }));

let dir: string;
let stdout: PassThrough;
let stderr: PassThrough;

beforeEach(() => {
  vi.resetModules();
  install.mockReset();
  dir = createTempDir();
  vi.stubEnv('PROMPTFOO_CONFIG_DIR', dir);
  vi.stubEnv('LOG_LEVEL', undefined);
  stdout = new PassThrough();
  stderr = new PassThrough();
  vi.stubGlobal('console', new Console(stdout, stderr));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  removeTempDir(dir);
});

const lines = (stream: PassThrough) =>
  stripVTControlCharacters(stream.read(stream.readableLength).toString()).trimEnd().split(/\r?\n/);

it('prints to stdout at the selected level and suppresses less severe messages', async () => {
  const {
    default: logger,
    getLogLevel,
    setLogLevel,
    isDebugEnabled,
  } = await import('../src/logger');
  expect(getLogLevel()).toBe('info');
  expect(isDebugEnabled()).toBe(false);
  logger.debug('hidden details');
  logger.info('started');
  logger.warn('retry');
  setLogLevel('error');
  expect(logger.level).toBe('error');
  logger.warn('hidden warning');
  logger.error('failed');
  for (const transport of logger.transports) {
    transport.silent = true;
  }
  logger.error('muted for stdio');
  expect(lines(stdout)).toEqual(['started', 'retry', 'failed']);
  expect(stderr.read()).toBeNull();
  // @ts-expect-error JS callers can pass an invalid level.
  expect(() => setLogLevel('verbose')).toThrow(/invalid log level/i);
});

it('reserves stdout before CLI startup without losing the selected log level', async () => {
  const { default: logger, routeConsoleToStderr, setLogLevel } = await import('../src/logger');
  setLogLevel('warn');
  routeConsoleToStderr();
  routeConsoleToStderr();
  logger.info('hidden');
  logger.warn('visible');
  setLogLevel('error');
  expect(logger.level).toBe('error');
  logger.error('failed');
  expect(stdout.read()).toBeNull();
  expect(lines(stderr)).toEqual(['visible', 'failed']);
});

it('leaves machine-readable stdout clear even for verbose logging', async () => {
  vi.stubEnv('PROMPTFOO_LOG_TO_STDERR', 'true');
  vi.stubEnv('LOG_LEVEL', 'debug');
  const { default: logger, isDebugEnabled, closeLogger } = await import('../src/logger');
  expect(isDebugEnabled()).toBe(true);
  logger.debug('details');
  logger.info('started');
  logger.warn('retry');
  logger.error('failed');
  await closeLogger();
  logger.error('after shutdown');
  expect(stdout.read()).toBeNull();
  expect(lines(stderr)).toEqual([
    expect.stringMatching(/^\[.+:\d+\] details$/),
    expect.stringMatching(/^\[.+:\d+\] started$/),
    expect.stringMatching(/^\[.+:\d+\] retry$/),
    expect.stringMatching(/^\[.+:\d+\] failed$/),
  ]);
});

it('sends plain messages to the current callback until its owner clears it', async () => {
  const {
    default: logger,
    setLogCallback,
    clearLogCallbackIfOwned,
    setLogLevel,
  } = await import('../src/logger');
  setLogLevel('debug');
  const first = vi.fn();
  const second = vi.fn();
  setLogCallback(first);
  logger.info('one');
  setLogCallback(second);
  clearLogCallbackIfOwned(first);
  logger.warn('two');
  clearLogCallbackIfOwned(second);
  logger.error('three');
  expect(first.mock.calls).toEqual([['one']]);
  expect(second.mock.calls).toEqual([['two']]);
});

it('publishes a detailed run log and an error-only log under the config directory', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2025-03-01T12:00:00.000Z'));
  const { default: logger, initializeRunLogging, closeLogger } = await import('../src/logger');
  const { default: state } = await import('../src/cliState');
  initializeRunLogging();
  logger.debug('request');
  logger.info('progress');
  logger.info('');
  logger.warn('retry');
  logger.error('failed');
  await closeLogger();
  const debug = path.join(dir, 'logs', 'promptfoo-debug-2025-03-01_12-00-00-000Z.log');
  const error = path.join(dir, 'logs', 'promptfoo-error-2025-03-01_12-00-00-000Z.log');
  expect(lines(stdout)).toEqual(['progress', '', 'retry', 'failed']);
  expect(state.debugLogFile).toBe(debug);
  expect(state.errorLogFile).toBe(error);
  const failure = '2025-03-01T12:00:00.000Z [ERROR]: failed';
  expect(fs.readFileSync(debug, 'utf8').trimEnd().split(/\r?\n/)).toEqual([
    expect.stringMatching(/^2025-03-01T12:00:00\.000Z \[DEBUG\] \[.+:\d+\]: request$/),
    '2025-03-01T12:00:00.000Z [INFO]: progress',
    '2025-03-01T12:00:00.000Z [INFO]: ',
    '2025-03-01T12:00:00.000Z [WARN]: retry',
    failure,
  ]);
  expect(fs.readFileSync(error, 'utf8').trimEnd()).toBe(failure);
});

it.each([0, 4, 64])('flushes %i records to an added file transport on shutdown', async (count) => {
  const { default: logger, closeLogger, winstonLogger } = await import('../src/logger');
  const filename = path.join(dir, 'run.log');
  const options = {
    filename,
    highWaterMark: 1,
    format: winston.format.printf((info) => String(info.message)),
  };
  const file = new winston.transports.File(options);
  logger.add(file);
  const errors: Error[] = [];
  winstonLogger.on('error', (error) => errors.push(error));

  // Hold the first record while further writes fill the logger's readable and writable buffers.
  file.cork();
  const messages = Array.from({ length: count }, (_, index) => 'message ' + index);
  for (const message of messages) {
    logger.error(message);
  }
  const closing = closeLogger();
  logger.error('during shutdown');
  file.uncork();
  await closing;
  logger.error('after shutdown');
  await closeLogger();

  expect(fs.readFileSync(filename, 'utf8').split(/\r?\n/)).toEqual([...messages, '']);
  expect(errors).toEqual([]);
});

it.each([
  ['PROMPTFOO_DISABLE_DEBUG_LOG', 'debugLogFile', 'errorLogFile'],
  ['PROMPTFOO_DISABLE_ERROR_LOG', 'errorLogFile', 'debugLogFile'],
] as const)(
  'honors %s independently in a custom log directory',
  async (flag, disabled, enabled) => {
    const logDir = path.join(dir, 'custom', 'run');
    vi.stubEnv(flag, '1');
    vi.stubEnv('PROMPTFOO_LOG_DIR', path.relative(process.cwd(), logDir));
    const { initializeRunLogging, closeLogger } = await import('../src/logger');
    const { default: state } = await import('../src/cliState');
    initializeRunLogging();
    await closeLogger();
    expect(state[disabled]).toBeUndefined();
    expect(fs.readdirSync(logDir).map((name) => path.join(logDir, name))).toEqual([state[enabled]]);
  },
);

it('prunes the oldest matching log while retaining newer logs and unrelated files', async () => {
  vi.stubEnv('PROMPTFOO_LOG_DIR', dir);
  vi.stubEnv('PROMPTFOO_DISABLE_ERROR_LOG', '1');
  const oldest = path.join(dir, 'promptfoo-a.log');
  const unrelated = ['other.log', 'promptfoo.log', 'promptfoo-note.txt'].map((name) =>
    path.join(dir, name),
  );
  fs.mkdirSync(path.join(dir, 'promptfoo-directory.log'));
  const concurrent = path.join(dir, 'promptfoo-gone.log');
  for (const file of [oldest, concurrent, ...unrelated]) {
    fs.writeFileSync(file, '');
    fs.utimesSync(file, 1, 1);
  }
  for (let i = 0; i < 50; i++) {
    const recent = path.join(dir, 'promptfoo-recent-' + i + '.log');
    fs.writeFileSync(recent, '');
    fs.utimesSync(recent, 2, 2);
  }
  const { initializeRunLogging, closeLogger } = await import('../src/logger');
  const stat = fs.statSync;
  using _read = vi.spyOn(fs, 'statSync').mockImplementation((file) => {
    if (file === concurrent) {
      fs.unlinkSync(concurrent);
    }
    return stat(file);
  });
  initializeRunLogging();
  await closeLogger();
  expect(fs.existsSync(concurrent)).toBe(false);
  expect(fs.existsSync(oldest)).toBe(false);
  for (const file of unrelated) {
    expect(fs.existsSync(file)).toBe(true);
  }
  expect(fs.readdirSync(dir).filter((name) => name.startsWith('promptfoo-recent-'))).toHaveLength(
    50,
  );
});

it.each(['readdirSync', 'statSync'] as const)(
  'warns if %s is denied during cleanup and continues writing the run log (#6869)',
  async (method) => {
    vi.stubEnv('PROMPTFOO_LOG_DIR', dir);
    fs.writeFileSync(path.join(dir, 'promptfoo-existing.log'), '');
    const { initializeRunLogging, default: logger, closeLogger } = await import('../src/logger');
    const { default: state } = await import('../src/cliState');
    using _read = vi.spyOn(fs, method).mockImplementationOnce(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    initializeRunLogging();
    logger.info('continued');
    await closeLogger();
    expect(lines(stdout)).toEqual([
      expect.stringMatching(/cleaning up old log files.*denied/),
      'continued',
    ]);
    expect(fs.readFileSync(state.debugLogFile!, 'utf8')).toContain('continued');
  },
);

it('warns and keeps the console usable if the log directory cannot be created', async () => {
  fs.writeFileSync(path.join(dir, 'blocker'), '');
  vi.stubEnv('PROMPTFOO_LOG_DIR', path.join(dir, 'blocker', 'run'));
  const { initializeRunLogging, default: logger } = await import('../src/logger');
  initializeRunLogging();
  logger.info('continuing');
  expect(lines(stdout)).toEqual([
    expect.stringContaining('Error creating run log file'),
    'continuing',
  ]);
});

it('retries failed source map installation and shares it between concurrent debug calls', async () => {
  const {
    initializeSourceMapSupport,
    setLogLevel,
    default: logger,
  } = await import('../src/logger');
  expect(install).not.toHaveBeenCalled();
  install.mockImplementationOnce(() => {
    throw new Error('cannot install');
  });
  await Promise.all([initializeSourceMapSupport(), initializeSourceMapSupport()]);
  expect(install).toHaveBeenCalledOnce();
  setLogLevel('debug');
  logger.debug('details');
  await Promise.all([initializeSourceMapSupport(), initializeSourceMapSupport()]);
  await initializeSourceMapSupport();
  expect(install).toHaveBeenCalledTimes(2);
});
