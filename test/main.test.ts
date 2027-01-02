import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Command } from 'commander';
import { getGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as database from '../src/database';
import * as logs from '../src/logger';
import {
  addCommonOptionsRecursively,
  isMainModule,
  isUpdateCommandRequested,
  setupEnvFilesFromArgv,
  shouldSkipDefaultConfigLoading,
  shutdownGracefully,
} from '../src/mainUtils';
import { providerRegistry } from '../src/providers/providerRegistry';
import telemetry from '../src/telemetry';
import {
  getConfigDirectoryPath,
  refreshConfigDirectoryPathFromEnv,
} from '../src/util/config/manage';
import { createDeferred, createTempDir, removeTempDir } from './util/utils';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CLI startup', () => {
  let dir: string;
  const oldArgv = process.argv;
  const oldLevel = logs.getLogLevel();
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    dir = createTempDir();
    vi.stubEnv('PF_ENV_SEQUENCE', undefined);
    vi.stubEnv('PF_ENV_LAYER', undefined);
    vi.stubEnv('PROMPTFOO_CONFIG_DIR', undefined);
    logs.setLogLevel('warn');
  });
  afterEach(() => {
    removeTempDir(dir);
    vi.unstubAllEnvs();
    refreshConfigDirectoryPathFromEnv();
    process.argv = oldArgv;
    logs.setLogLevel(oldLevel);
  });
  function env(name: string, content: string) {
    const file = path.join(dir, name + '.env');
    fs.writeFileSync(file, content);
    return file;
  }

  it('applies argv env files before telemetry and keeps the same selection through the action', async () => {
    const first = env('first', 'PROMPTFOO_CONFIG_DIR=' + dir + '\nPF_ENV_SEQUENCE=first');
    const second = env('second', 'PF_ENV_LAYER=middle\nPF_ENV_SEQUENCE=second');
    const last = env('last', 'PF_ENV_SEQUENCE=last');
    const argv = ['--env-path=' + first, '--env-file', second + ',' + last, 'test'];
    const startup: unknown[] = [];
    vi.spyOn(telemetry, 'initialize').mockImplementation(() => {
      startup.push([
        getConfigDirectoryPath(),
        process.env.PF_ENV_LAYER,
        process.env.PF_ENV_SEQUENCE,
      ]);
    });
    setupEnvFilesFromArgv(argv);
    expect(startup).toEqual([[dir, 'middle', 'last']]);
    env('last', 'PF_ENV_SEQUENCE=changed');
    const program = new Command().name('promptfoo').exitOverride();
    let selected: string | undefined;
    program.command('test').action(() => {
      selected = process.env.PF_ENV_SEQUENCE;
    });
    addCommonOptionsRecursively(program);
    await program.parseAsync(argv, { from: 'user' });
    expect(selected).toBe('last');
  });

  it('ignores empty paths, option tokens and everything after the separator', () => {
    const init = vi.spyOn(telemetry, 'initialize').mockImplementation(() => {});
    setupEnvFilesFromArgv([
      '--env-file=',
      '--env-path',
      '--verbose',
      '--',
      '--env-file',
      env('ignored', 'PF_ENV_SEQUENCE=ignored'),
    ]);
    expect(process.env.PF_ENV_SEQUENCE).toBeUndefined();
    expect(init).toHaveBeenCalledOnce();
  });

  it('passes inherited verbosity, layered files and the positional model to the nested action', async () => {
    const program = new Command().name('promptfoo').enablePositionalOptions().exitOverride();
    const action = vi.fn();
    program
      .command('models')
      .enablePositionalOptions()
      .option('--verbose')
      .command('scan-model <model>')
      .action((model) => {
        action(model, logs.getLogLevel(), process.env.PF_ENV_LAYER, process.env.PF_ENV_SEQUENCE);
      });
    addCommonOptionsRecursively(program);
    const a = env('a', 'PF_ENV_LAYER=base\nPF_ENV_SEQUENCE=initial');
    const b = env('b', 'PF_ENV_SEQUENCE=last');
    await program.parseAsync(
      ['models', '--verbose', 'scan-model', '--env-path', a, '--env-file', b, 'llama-3'],
      { from: 'user' },
    );
    expect(action).toHaveBeenCalledExactlyOnceWith('llama-3', 'debug', 'base', 'last');
    expect(telemetry.record).toHaveBeenCalledExactlyOnceWith('command_used', {
      name: 'models scan-model',
    });
  });

  it('respects command-specific env options and keeps structured scans muted under verbose', async () => {
    const program = new Command().name('promptfoo').enablePositionalOptions().exitOverride();
    const scan = program.command('code-scans').enablePositionalOptions();
    const action = vi.fn();
    scan
      .command('run')
      .option('--env-path <file>')
      .option('--json')
      .action(() => {
        action(logs.getLogLevel(), process.env.PF_ENV_SEQUENCE);
      });
    addCommonOptionsRecursively(program);
    const file = env('scan', 'PF_ENV_SEQUENCE=scan');
    process.argv = ['node', 'pf', 'code-scans', 'run', '--env-path', file, '--json', '-v'];
    await program.parseAsync();
    expect(action).toHaveBeenCalledWith('warn', 'scan');
  });

  it('skips default config discovery only for the leading code-scans command', () => {
    expect(
      shouldSkipDefaultConfigLoading([
        '-v',
        '--verbose',
        '--env-file',
        'eval',
        '--env-path=.env',
        'code-scans',
        'run',
      ]),
    ).toBe(true);
    expect(shouldSkipDefaultConfigLoading(['--env-path', 'code-scans', 'eval', 'code-scans'])).toBe(
      false,
    );
    expect(shouldSkipDefaultConfigLoading(['--', 'code-scans'])).toBe(false);
  });

  it('uses only the explicitly selected grading config for online workers', () => {
    expect(shouldSkipDefaultConfigLoading(['online', 'watch', '-c', 'grading.yaml'])).toBe(true);
    expect(shouldSkipDefaultConfigLoading(['--env-file', 'judge.env', 'online', 'watch'])).toBe(
      true,
    );
  });

  it('recognizes the executable through a relative chain of symlinks', () => {
    const module = path.join(dir, 'main file.mjs');
    const url = pathToFileURL(module).href;
    const link = path.join(dir, 'alias');
    fs.writeFileSync(module, '');
    fs.symlinkSync(module, link);
    const bin = path.join(dir, 'bin');
    fs.symlinkSync(link, bin);
    expect(isMainModule(url, path.relative(process.cwd(), bin))).toBe(true);
    const other = path.join(dir, 'importer');
    fs.writeFileSync(other, '');
    expect(isMainModule(url, other)).toBe(false);
    expect(isMainModule(url, undefined)).toBe(false);
    fs.unlinkSync(module);
    expect(isMainModule(url, bin)).toBe(false);
  });
});

describe('CLI shutdown', () => {
  let previousExitCode: typeof process.exitCode;
  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = 7;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    process.exitCode = previousExitCode;
  });

  const pending = new Promise<never>(() => {});

  function operations() {
    return {
      exit: vi.spyOn(process, 'exit').mockImplementation(() => undefined as never),
      providers: vi.spyOn(providerRegistry, 'shutdownForProcess').mockResolvedValue(undefined),
      events: vi.spyOn(telemetry, 'shutdown').mockResolvedValue(undefined),
      db: vi.spyOn(database, 'closeDbIfOpen').mockResolvedValue(undefined),
      http: vi.spyOn(getGlobalDispatcher(), 'destroy').mockImplementation(async () => {}),
      logger: vi.spyOn(logs, 'closeLogger').mockResolvedValue(undefined),
    };
  }

  it('starts releasing providers alongside telemetry and keeps the log open until release', async () => {
    const calls = operations();
    const providers = createDeferred<void>();
    const events = createDeferred<void>();
    calls.providers.mockReturnValue(providers.promise);
    calls.events.mockReturnValue(events.promise);
    const done = shutdownGracefully();
    expect(calls.providers).toHaveBeenCalledOnce();
    expect(calls.events).toHaveBeenCalledOnce();
    events.resolve();
    await vi.advanceTimersByTimeAsync(150);
    expect(calls.db).toHaveBeenCalledOnce();
    expect(calls.http).toHaveBeenCalledOnce();
    expect(calls.logger).not.toHaveBeenCalled();
    expect(calls.exit).not.toHaveBeenCalled();
    providers.resolve();
    await done;
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(99);
    expect(calls.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.exit).toHaveBeenCalledExactlyOnceWith(7);
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.exit).toHaveBeenCalledOnce();
  });

  it('continues network cleanup at the database timeout and leaves logs open until the database settles', async () => {
    const calls = operations();
    const db = createDeferred<void>();
    calls.db.mockReturnValue(db.promise);
    const done = shutdownGracefully();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.http).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.logger).not.toHaveBeenCalled();
    expect(calls.exit).not.toHaveBeenCalled();
    db.resolve();
    await done;
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.exit).toHaveBeenCalledWith(7);
  });

  it.each(['providers', 'events', 'http', 'logger'] as const)(
    'allows one second for %s then continues to exit',
    async (operation) => {
      const calls = operations();
      calls[operation].mockImplementation(() => pending);
      const result = shutdownGracefully();
      await vi.advanceTimersByTimeAsync(1099);
      expect(calls.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.exit).toHaveBeenCalledWith(7);
      await result;
      expect(calls.db).toHaveBeenCalledOnce();
      expect(calls.logger).toHaveBeenCalledOnce();
    },
  );

  it.each([{ stall: ['db'] }, { stall: ['events', 'http', 'logger'] }] as const)(
    'enforces the overall three second deadline with $stall stalled',
    async ({ stall }) => {
      const calls = operations();
      for (const resource of stall) {
        calls[resource].mockImplementation(() => pending);
      }
      void shutdownGracefully();
      await vi.advanceTimersByTimeAsync(2999);
      expect(calls.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.exit).toHaveBeenCalledWith(7);
    },
  );

  it('closes remaining services through rejected cleanup operations', async () => {
    process.exitCode = undefined;
    const calls = operations();
    for (const resource of [calls.providers, calls.events, calls.http, calls.logger]) {
      resource.mockImplementation(async () => {
        throw new Error('offline');
      });
    }
    await shutdownGracefully();
    expect(calls.http).toHaveBeenCalledOnce();
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.exit).toHaveBeenCalledWith(0);
  });
});

describe('update command startup', () => {
  it.each([
    ['update'],
    ['--env-file', 'fixture.env', 'update'],
    ['--verbose', 'update'],
    ['--', 'update', '--check'],
    ['-vv', 'update', '--force'],
    ['-vvv', '--', 'update'],
  ])('skips project configuration for %j', (...args) => {
    expect(isUpdateCommandRequested(args)).toBe(true);
    expect(shouldSkipDefaultConfigLoading(args)).toBe(true);
  });
  it('distinguishes an action after the separator from a bare group', () => {
    expect(shouldSkipDefaultConfigLoading(['eval', '--help'])).toBe(false);
    expect(shouldSkipDefaultConfigLoading(['--', 'code-scans', 'run'])).toBe(true);
  });

  it('does not mistake an option value for the update command', () => {
    expect(isUpdateCommandRequested(['--env-file', 'update', 'eval'])).toBe(false);
    expect(shouldSkipDefaultConfigLoading(['--env-file', 'online', 'eval'])).toBe(false);
  });

  it('keeps online workers independent from update startup', () => {
    const args = ['--env-file', 'update', 'online', 'watch'];
    expect(isUpdateCommandRequested(args)).toBe(false);
    expect(shouldSkipDefaultConfigLoading(args)).toBe(true);
  });
});
