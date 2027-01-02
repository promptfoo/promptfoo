import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Command } from 'commander';
import { getGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as database from '../src/database';
import * as logs from '../src/logger';
import * as cli from '../src/mainUtils';
import { providerRegistry } from '../src/providers/providerRegistry';
import telemetry from '../src/telemetry';
import * as manage from '../src/util/config/manage';
import { createTempDir, removeTempDir } from './util/utils';

afterEach(() => vi.restoreAllMocks());

describe('CLI startup', () => {
  let dir: string;
  const oldArgv = process.argv;
  const oldLevel = logs.getLogLevel();
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    dir = createTempDir();
    vi.stubEnv('PF_ENV_SEQUENCE', undefined).stubEnv('PF_ENV_LAYER', undefined);
    vi.stubEnv('PROMPTFOO_CONFIG_DIR', undefined);
    logs.setLogLevel('warn');
  });
  afterEach(() => {
    removeTempDir(dir);
    vi.unstubAllEnvs();
    manage.refreshConfigDirectoryPathFromEnv();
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
        manage.getConfigDirectoryPath(),
        process.env.PF_ENV_LAYER,
        process.env.PF_ENV_SEQUENCE,
      ]);
    });
    cli.setupEnvFilesFromArgv(argv);
    expect(startup).toEqual([[dir, 'middle', 'last']]);
    env('last', 'PF_ENV_SEQUENCE=changed');
    const program = new Command().name('promptfoo').exitOverride();
    let selected: string | undefined;
    program.command('test').action(() => {
      selected = process.env.PF_ENV_SEQUENCE;
    });
    cli.addCommonOptionsRecursively(program);
    await program.parseAsync(argv, { from: 'user' });
    expect(selected).toBe('last');
  });

  it('ignores empty paths, option tokens and everything after the separator', () => {
    const init = vi.spyOn(telemetry, 'initialize').mockImplementation(() => {});
    cli.setupEnvFilesFromArgv([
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
    cli.addCommonOptionsRecursively(program);
    const a = env('a', 'PF_ENV_LAYER=base\nPF_ENV_SEQUENCE=initial');
    const b = env('b', 'PF_ENV_SEQUENCE=last');
    const argv = ['models', '--verbose', 'scan-model', '--env-path', a, '--env-file', b, 'llama-3'];
    await program.parseAsync(argv, { from: 'user' });
    expect(action).toHaveBeenCalledExactlyOnceWith('llama-3', 'debug', 'base', 'last');
    const expected = { name: 'models scan-model' };
    expect(telemetry.record).toHaveBeenCalledExactlyOnceWith('command_used', expected);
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
    cli.addCommonOptionsRecursively(program);
    const file = env('scan', 'PF_ENV_SEQUENCE=scan');
    process.argv = ['node', 'pf', 'code-scans', 'run', '--env-path', file, '--json', '-v'];
    await program.parseAsync();
    expect(action).toHaveBeenCalledWith('warn', 'scan');
  });

  it('skips default config discovery only for the leading code-scans command', () => {
    const argv = ['-v', '--verbose', '--env-file', 'eval', '--env-path=.env', 'code-scans', 'run'];
    expect(cli.shouldSkipDefaultConfigLoading(argv)).toBe(true);
    expect(
      cli.shouldSkipDefaultConfigLoading(['--env-path', 'code-scans', 'eval', 'code-scans']),
    ).toBe(false);
    expect(cli.shouldSkipDefaultConfigLoading(['--', 'code-scans'])).toBe(false);
  });

  it('uses only the explicitly selected grading config for online workers', () => {
    expect(cli.shouldSkipDefaultConfigLoading(['online', 'watch', '-c', 'grading.yaml'])).toBe(
      true,
    );
    expect(cli.shouldSkipDefaultConfigLoading(['--env-file', 'judge.env', 'online', 'watch'])).toBe(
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
    expect(cli.isMainModule(url, path.relative(process.cwd(), bin))).toBe(true);
    const other = path.join(dir, 'importer');
    fs.writeFileSync(other, '');
    expect(cli.isMainModule(url, other)).toBe(false);
    expect(cli.isMainModule(url, undefined)).toBe(false);
    fs.unlinkSync(module);
    expect(cli.isMainModule(url, bin)).toBe(false);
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

  const operations = () => ({
    exit: vi.spyOn(process, 'exit').mockImplementation(() => undefined as never),
    providers: vi.spyOn(providerRegistry, 'shutdownForProcess').mockResolvedValue(undefined),
    events: vi.spyOn(telemetry, 'shutdown').mockResolvedValue(undefined),
    db: vi.spyOn(database, 'closeDbIfOpen').mockResolvedValue(undefined),
    http: vi.spyOn(getGlobalDispatcher(), 'destroy').mockImplementation(async () => {}),
    logger: vi.spyOn(logs, 'closeLogger').mockResolvedValue(undefined),
  });

  it('starts releasing providers alongside telemetry and keeps the log open until release', async () => {
    const calls = operations();
    const providers = Promise.withResolvers<void>();
    const events = Promise.withResolvers<void>();
    calls.providers.mockReturnValue(providers.promise);
    calls.events.mockReturnValue(events.promise);
    const done = cli.shutdownGracefully();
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
    const db = Promise.withResolvers<void>();
    calls.db.mockReturnValue(db.promise);
    const done = cli.shutdownGracefully();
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

  const operationCases = ['providers', 'events', 'http', 'logger'] as const;
  it.each(operationCases)('allows one second for %s then continues to exit', async (operation) => {
    const calls = operations();
    calls[operation].mockImplementation(() => pending);
    const result = cli.shutdownGracefully();
    await vi.advanceTimersByTimeAsync(1099);
    expect(calls.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.exit).toHaveBeenCalledWith(7);
    await result;
    expect(calls.db).toHaveBeenCalledOnce();
    expect(calls.logger).toHaveBeenCalledOnce();
  });

  it.each([{ stall: ['db'] }, { stall: ['events', 'http', 'logger'] }] as const)(
    'enforces the overall three second deadline with $stall stalled',
    async ({ stall }) => {
      const calls = operations();
      for (const resource of stall) {
        calls[resource].mockImplementation(() => pending);
      }
      void cli.shutdownGracefully();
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
    await cli.shutdownGracefully();
    expect(calls.http).toHaveBeenCalledOnce();
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.exit).toHaveBeenCalledWith(0);
  });
});
