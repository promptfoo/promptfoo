import { promisify } from 'node:util';
import fs from 'fs/promises';
import path from 'path';
import type { ExecFileOptions } from 'child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { runRuby, tryPath, validateRubyPath } from '../../src/ruby/rubyUtils';
import { runRubyCode } from '../../src/ruby/wrapper';
import { createTempDir, removeTempDir } from '../util/utils';

const execute = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: execute }),
}));
const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const runChild = promisify(real.execFile);

afterEach(() => {
  vi.restoreAllMocks();
  execute.mockReset();
  vi.unstubAllEnvs();
});

it('passes file defaults to inline Ruby and logs each stderr line at its own level', async () => {
  const info = vi.spyOn(logger, 'info');
  const warn = vi.spyOn(logger, 'warn');
  const error = vi.spyOn(logger, 'error');
  execute.mockImplementation(runChild);
  const trace = "\tfrom /path/script.rb:12:in `call_api'";
  const script = `def report(trace)
  warn 'INFO: loaded', 'plain progress', 'RuntimeError: boom', trace
  ENV['PROMPTFOO_REVIEW_ENV_PROBE']
end`;
  vi.stubEnv('PROMPTFOO_REVIEW_ENV_PROBE', 'host');
  const paths = ['first', 'second'].map((pathname) => process.env.PATH + path.delimiter + pathname);
  for (const PATH of paths) {
    const result = await cliState.withEnvFileOverrides(
      { PATH, PROMPTFOO_REVIEW_ENV_PROBE: 'file' },
      () =>
        cliState.withEnv({ PROMPTFOO_REVIEW_ENV_PROBE: 'suite' }, () =>
          runRubyCode(script, 'report', [trace]),
        ),
    );
    expect(result).toBe('file');
  }
  const probes = execute.mock.calls.filter(([, args]) => args[0] === '--version');
  expect(probes.map(([, , options]) => options.env)).toMatchObject(
    paths.map((PATH) => ({ PATH, PROMPTFOO_REVIEW_ENV_PROBE: 'file' })),
  );
  expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  expect(info).toHaveBeenCalledWith('INFO: loaded');
  expect(warn).toHaveBeenCalledWith('plain progress');
  expect(warn).not.toHaveBeenCalledWith('');
  expect(error).toHaveBeenCalledWith('RuntimeError: boom');
  expect(error).toHaveBeenCalledWith(trace);
  expect(error).not.toHaveBeenCalledWith(expect.stringContaining('plain progress'));
});

it('kills an aborted Ruby subprocess and waits for close before removing the request', async () => {
  const controller = new AbortController();
  const reason = new Error('embedding cancelled');
  const remove = vi.spyOn(fs, 'rm');
  const read = vi.spyOn(fs, 'readFile');
  let closed: { interrupted: boolean; removals: number } | undefined;
  execute.mockImplementation((file: string, args: string[], options: ExecFileOptions) => {
    expect(file).toBe('configured-ruby');
    const running = runChild('ruby', args, options);
    if (args[0] !== '--version') {
      let stdout = '';
      running.child.stdout!.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('in embedding')) {
          controller.abort(reason);
        }
      });
      running.child.once('close', (code) => {
        closed = { interrupted: code !== 0, removals: remove.mock.calls.length };
      });
    }
    return running;
  });

  const directory = createTempDir();
  const provider = path.join(directory, 'provider.rb');
  const script = `def call_embedding_api
  Signal.trap('TERM', 'IGNORE') unless File::ALT_SEPARATOR
  puts 'in embedding'
  STDOUT.flush
  sleep 5
end`;
  try {
    await fs.writeFile(provider, script);
    await expect(
      cliState.withEnv({ PROMPTFOO_RUBY: 'other-ruby' }, () =>
        runRuby(provider, 'call_embedding_api', [], {
          rubyExecutable: 'configured-ruby',
          abortSignal: controller.signal,
        }),
      ),
    ).rejects.toBe(reason);
    expect(closed).toEqual({ interrupted: true, removals: 0 });
    expect(read).not.toHaveBeenCalled();
    const outputPath = execute.mock.lastCall![1].at(-1);
    await expect(fs.stat(path.dirname(outputPath))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    removeTempDir(directory);
  }
});

describe('Ruby validation within an environment invocation', () => {
  const run = (rubyExecutable?: string) =>
    runRuby('provider.rb', 'call_api', [], { rubyExecutable });
  const probes = () =>
    execute.mock.calls.filter(([, args]) => args[0] === '--version').map(([file]) => file);
  async function launch(file: string, args: string[]) {
    if (args[0] === '--version') {
      return { stdout: 'ruby 3.3.0', stderr: '' };
    }
    await fs.writeFile(args[4], JSON.stringify({ type: 'final_result', data: file }));
    return { stdout: '', stderr: '' };
  }
  beforeEach(() => {
    execute.mockImplementation(launch);
  });

  it.each([undefined, { PROMPTFOO_RUBY: 'ruby' }])(
    'shares probes only within each invocation using %j',
    async (env) => {
      const names = ['ruby', 'ruby', 'second'];
      execute.mockImplementationOnce(async (file, args) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return launch(file, args);
      });
      const invoke = () =>
        cliState.withEnv(env, async () => {
          expect(await Promise.all(names.map(run))).toEqual(names);
          expect(await run('ruby')).toBe('ruby');
        });
      await Promise.all([invoke(), invoke()]);
      expect(probes().sort()).toEqual(['ruby', 'ruby', 'second', 'second']);
    },
  );

  it('does not reuse an implicit fallback for an explicit request', async () => {
    vi.stubEnv('PROMPTFOO_RUBY', undefined);
    execute.mockImplementation(async (file, args) => {
      if (args[0] === '--version') {
        throw new Error('Executable missing');
      }
      if (args.length === 5) {
        return launch(file, args);
      }
      return { stdout: '/fixture/fallback', stderr: '' };
    });
    await cliState.withEnv(undefined, async () => {
      await Promise.all([
        expect(run()).resolves.toBe('/fixture/fallback'),
        expect(run('ruby')).rejects.toThrow('not found'),
      ]);
      await expect(run('ruby')).rejects.toThrow('not found');
    });
  });

  it('revalidates without an invocation scope after an executable is removed and restored', async () => {
    await expect(run('removed-ruby')).resolves.toBe('removed-ruby');
    execute.mockRejectedValueOnce(new Error('removed'));
    await expect(run('removed-ruby')).rejects.toThrow('not found');
    await expect(run('removed-ruby')).resolves.toBe('removed-ruby');
  });

  it('bounds probe lifetime and retries after timeout within the same invocation', async () => {
    execute.mockRejectedValueOnce(
      Object.assign(new Error('Command killed'), { killed: true, signal: 'SIGKILL' }),
    );
    await cliState.withEnv(undefined, async () => {
      await expect(validateRubyPath('ruby', true)).rejects.toThrow('not found');
      expect(execute).toHaveBeenCalledWith(
        'ruby',
        ['--version'],
        expect.objectContaining({ timeout: 2500, killSignal: 'SIGKILL' }),
      );
      expect(await validateRubyPath('ruby', true)).toBe('ruby');
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

it.each(['ruby 3.3.0\n', 'jruby 9.4.0.0\n'])(
  'accepts %s and preserves the executable path',
  async (stdout) => {
    execute.mockReset().mockResolvedValue({ stdout, stderr: '' });
    expect(await tryPath('/custom/ruby')).toBe('/custom/ruby');
    expect(execute).toHaveBeenCalledWith('/custom/ruby', ['--version'], {
      env: expect.any(Object),
      timeout: 2500,
      killSignal: 'SIGKILL',
    });
  },
);

it('rejects another interpreter version', async () => {
  execute.mockReset().mockResolvedValue({ stdout: 'Python 3.12.0', stderr: '' });
  expect(await tryPath('/custom/ruby')).toBeNull();
});

it.each([
  new Error('ENOENT'),
  Object.assign(new Error('Command failed'), { code: 1 }),
  Object.assign(new Error('Command failed'), { killed: true }),
])('returns null when a version probe fails', async (error) => {
  execute.mockReset().mockRejectedValue(error);
  expect(await tryPath('/custom/ruby')).toBeNull();
});

it('falls back to RbConfig.ruby on Windows without rewriting the reported path', async () => {
  const platform = process.platform;
  const path = 'C:\\Ruby\\ruby';
  execute
    .mockRejectedValueOnce(new Error('missing'))
    .mockResolvedValueOnce({ stdout: '' })
    .mockResolvedValueOnce({ stdout: path });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(await validateRubyPath('ruby', false)).toBe(path);
    expect(execute.mock.calls.map(([command, args]) => [command, args])).toEqual([
      ['ruby', ['--version']],
      ['where', ['ruby']],
      ['ruby', ['-e', 'puts RbConfig.ruby']],
    ]);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it.each([
  ['{"type":"final_result","data":42}', ''],
  ['null', 'must return a hash'],
  ['invalid', 'Invalid JSON returned by Ruby'],
])('preserves the result or protocol error for %s even if cleanup fails', async (output, error) => {
  const log = vi.spyOn(logger, 'error');
  const remove = fs.rm;
  vi.spyOn(fs, 'rm').mockImplementationOnce(async (...args) => {
    await remove(...args);
    throw new Error('cleanup failed');
  });
  execute.mockResolvedValueOnce({ stdout: 'ruby' }).mockImplementationOnce(async (_, args) => {
    await fs.writeFile(args[4], output);
    return { stdout: '', stderr: '' };
  });
  const result = runRuby('script.rb', 'call_api', []);
  if (error) {
    await expect(result).rejects.toThrow(error);
  } else {
    await expect(result).resolves.toBe(42);
  }
  expect(log).toHaveBeenCalledWith(
    'Error removing temporary Ruby directory: Error: cleanup failed',
  );
});
