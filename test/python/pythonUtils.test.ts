import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getSysExecutable, runPython, validatePythonPath } from '../../src/python/pythonUtils';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: probe }),
}));

const writeResult = vi.fn<(output: string, method: string) => void>();
const launch =
  vi.fn<(executable: string, args: string[], options: childProcess.SpawnOptions) => Child>();
const platform = process.platform;
const version = 'Python 3.12.0\n';
let directory: string;

// With no pipes to drain, python-shell delivers its end callback on child exit.
// The OS delivers child close separately.
class Child extends EventEmitter {
  kill = vi.fn(() => true);
}

function holdNextChild() {
  const started = createDeferred<Child>();
  launch.mockImplementationOnce(() => {
    const child = new Child();
    started.resolve(child);
    return child;
  });
  return started.promise;
}

beforeEach(() => {
  vi.resetAllMocks();
  directory = createTempDir();
  vi.spyOn(os, 'tmpdir').mockReturnValue(directory);
  vi.spyOn(childProcess, 'spawn').mockImplementation(
    launch as unknown as typeof childProcess.spawn,
  );
  probe.mockResolvedValue({ stdout: version });
  writeResult.mockImplementation((output) => {
    fs.writeFileSync(output, '{"type":"final_result","data":42}');
  });
  launch.mockImplementation((_executable, args) => {
    writeResult(args.at(-1)!, args.at(-3)!);
    const child = new Child();
    queueMicrotask(() => {
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child;
  });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  removeTempDir(directory);
});

const locate = '-c import sys; print(sys.executable)';

function availableCommands(commands: Record<string, string | undefined>) {
  probe.mockImplementation(async (command: string, args: string[]) => {
    const stdout = commands[[command, ...args].join(' ')];
    if (stdout === undefined) {
      throw new Error(`Unavailable: ${command}`);
    }
    return { stdout };
  });
}

describe('Windows Python discovery', () => {
  const python = 'C:\\Program Files\\Python\\python.exe';
  const store = 'C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe';
  const broken = 'C:\\Old\\python.exe';

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });

  it('prefers a validated installation from where over the store stub and launcher', async () => {
    availableCommands({
      'where python': [store, broken, python].join('\r\n'),
      [`${store} --version`]: version,
      [`${broken} --version`]: 'unrecognized option',
      [`${python} --version`]: version,
      [`py ${locate}`]: 'C:\\Other\\python.exe',
    });
    expect(await getSysExecutable()).toBe(python);
    expect(probe.mock.calls.map(([file]) => file)).not.toContain(store);
  });

  it.each([
    { where: undefined, executable: 'C:\\Program Files\\Python\\python.exe' },
    { where: '', executable: 'C:\\Program Files\\Python\\python' },
  ])(
    'uses launcher path $executable with exactly one .exe suffix',
    async ({ where, executable }) => {
      availableCommands({
        'where python': where,
        [`py ${locate}`]: `${executable}\r\n`,
        'python --version': version,
      });
      expect(await getSysExecutable()).toBe(python);
    },
  );

  it('passes the Python 3 selector as a launcher argument when the default fails', async () => {
    availableCommands({ [`py -3 ${locate}`]: python });
    expect(await getSysExecutable()).toBe(python);
    expect(probe).toHaveBeenLastCalledWith(
      'py',
      ['-3', '-c', 'import sys; print(sys.executable)'],
      expect.objectContaining({ timeout: 2500 }),
    );
  });

  it('tries python directly after an empty where result and absent launcher', async () => {
    availableCommands({ 'where python': '', 'python --version': version });
    expect(await getSysExecutable()).toBe('python');
  });
});

describe('interpreter selection', () => {
  const run = (pythonExecutable?: string) =>
    runPython('provider.py', 'call_api', [], { pythonExecutable });

  it('validates a path with spaces as one executable and launches it ahead of the env override', async () => {
    const python = '/tools/my venv/python';
    await cliState.withEnv({ PROMPTFOO_PYTHON: 'env-python' }, () => run(python));
    expect(probe).toHaveBeenCalledWith(
      python,
      ['--version'],
      expect.objectContaining({
        timeout: 2500,
        killSignal: 'SIGKILL',
      }),
    );
    expect(launch.mock.calls[0][0]).toBe(python);
  });

  it('uses the scoped interpreter when the configured path is empty', async () => {
    await cliState.withEnv({ PROMPTFOO_PYTHON: 'env-python' }, () => run(''));
    expect(launch.mock.calls[0][0]).toBe('env-python');
  });

  it('prefers python3 discovery on Unix when the default fails', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    availableCommands({
      [`python3 ${locate}`]: '/env/python3\n',
      [`python ${locate}`]: '/old/python',
    });
    expect(await validatePythonPath('python', false)).toBe('/env/python3');
  });

  it('reports exhausted discovery and suggests the environment variable', async () => {
    availableCommands({});
    expect(await getSysExecutable()).toBeNull();
    await expect(cliState.withEnv({ PROMPTFOO_PYTHON: '' }, () => run())).rejects.toThrow(
      /Python 3 not found.*fallback commands.*PROMPTFOO_PYTHON/,
    );
    expect(launch).not.toHaveBeenCalled();
  });

  it('shares validation while canceling only one caller and reuses the validated executable', async () => {
    writeResult.mockImplementation((output, method) => {
      fs.writeFileSync(output, JSON.stringify({ type: 'final_result', data: method }));
    });
    const validation = createDeferred<{ stdout: string }>();
    const started = createDeferred<void>();
    probe.mockImplementation(() => {
      started.resolve();
      return validation.promise;
    });
    const prepare = vi.spyOn(fs.promises, 'mkdtemp');
    const caller = new AbortController();
    const peer = new AbortController();
    const reason = new Error('cancelled during executable validation');
    await cliState.withEnv({}, async () => {
      const invoke = (method: string, abortSignal?: AbortSignal) =>
        runPython('provider.py', method, [], { pythonExecutable: 'fixture-python', abortSignal });
      const calls = Promise.all([
        invoke('cancelled', caller.signal).catch((e: unknown) => e),
        invoke('first', peer.signal),
        invoke('second'),
      ]);
      await started.promise;
      expect(prepare).not.toHaveBeenCalled();
      caller.abort(reason);
      validation.resolve({ stdout: version });
      const [cancelled, ...survivors] = await calls;
      expect(cancelled).toBe(reason);
      expect(survivors).toEqual(['first', 'second']);
      expect(getEventListeners(peer.signal, 'abort')).toEqual([]);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(await invoke('later')).toBe('later');
      expect(probe).toHaveBeenCalledOnce();
      expect(launch.mock.calls.map(([file]) => file)).toEqual(Array(3).fill('fixture-python'));
      expect(fs.readdirSync(directory)).toEqual([]);
    });
  });

  it('probes and launches each concurrent invocation with its own PATH', async () => {
    const paths = ['/fixture/first', '/fixture/second'];
    vi.stubEnv('PROMPTFOO_INTERPRETER_PROBE', 'host');
    await Promise.all(
      paths.map((PATH) =>
        cliState.withEnvFileOverrides({ PATH, PROMPTFOO_INTERPRETER_PROBE: 'file' }, () =>
          cliState.withEnv({ PATH: '/fixture/suite', PROMPTFOO_INTERPRETER_PROBE: 'suite' }, () =>
            Promise.all([run('fixture-python'), run('fixture-python')]),
          ),
        ),
      ),
    );
    expect(probe.mock.calls.map(([, , options]) => options.env.PATH).sort()).toEqual(paths);
    expect(
      probe.mock.calls.map(([, , options]) => options.env.PROMPTFOO_INTERPRETER_PROBE),
    ).toEqual(['file', 'file']);
    expect(process.env.PROMPTFOO_INTERPRETER_PROBE).toBe('host');
    expect(launch.mock.calls.map(([, , options]) => options.env?.PATH).sort()).toEqual([
      '/fixture/first',
      '/fixture/first',
      '/fixture/second',
      '/fixture/second',
    ]);
  });

  it('keeps implicit fallback separate from each explicit interpreter inside a scope', async () => {
    availableCommands({
      [`py ${locate}`]: 'discovered-python',
      [`python3 ${locate}`]: 'discovered-python',
      'other-python --version': version,
      'third-python --version': version,
    });
    await cliState.withEnv({ PROMPTFOO_PYTHON: '' }, async () => {
      await Promise.all([
        run(''),
        expect(run('python')).rejects.toThrow('Python 3 not found. Tried "python"'),
      ]);
      await expect(run('python')).rejects.toThrow('Tried "python"');
      await run('other-python');
      await run('third-python');
    });
    expect(launch.mock.calls.map(([executable]) => executable)).toEqual([
      'discovered-python',
      'other-python',
      'third-python',
    ]);
  });

  it('retries a shared failed validation after the executable is restored', async () => {
    probe.mockRejectedValue(new Error('fixture unavailable'));
    await cliState.withEnv({}, async () => {
      await Promise.all([
        expect(run('python')).rejects.toThrow('Tried "python"'),
        expect(run('python')).rejects.toThrow('Tried "python"'),
      ]);
      expect(probe).toHaveBeenCalledOnce();
      expect(launch).not.toHaveBeenCalled();
      probe.mockResolvedValue({ stdout: version });
      expect(await run('python')).toBe(42);
      expect(await run('python')).toBe(42);
      expect(probe).toHaveBeenCalledTimes(2);
    });
  });

  it('revalidates outside a scope and on direct worker validation after removal', async () => {
    const slow = createDeferred<{ stdout: string }>();
    probe.mockReturnValueOnce(slow.promise);
    const pending = run('slow-python');
    await run('removed-python');
    slow.resolve({ stdout: version });
    await pending;
    expect(launch.mock.calls.map(([file]) => file)).toEqual(['removed-python', 'slow-python']);
    await run('removed-python');
    probe.mockRejectedValueOnce(new Error('removed'));
    await expect(run('removed-python')).rejects.toThrow('Tried "removed-python"');
    await cliState.withEnv({}, async () => {
      await run('removed-python');
      probe.mockRejectedValueOnce(new Error('removed'));
      await expect(validatePythonPath('removed-python', true)).rejects.toThrow(
        'Tried "removed-python"',
      );
    });
  });
});

describe('caller cancellation', () => {
  const reason = { source: 'one loader' };
  const run = ({ signal }: AbortController) =>
    runPython('provider.py', 'call_api', ['input-value'], { abortSignal: signal });

  it('preserves the pre-aborted reason before validation or preparation', async () => {
    const caller = new AbortController();
    caller.abort(reason);
    const prepare = vi.spyOn(fs.promises, 'mkdtemp');
    await expect(run(caller)).rejects.toBe(reason);
    expect(probe).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it('removes the prepared files without launching if aborted during the final write', async () => {
    const caller = new AbortController();
    const write = fs.promises.writeFile;
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, data, opts) => {
      await write(file, data, opts);
      if (data === '') {
        caller.abort(reason);
      }
    });
    await expect(run(caller)).rejects.toBe(reason);
    expect(launch).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it.each([
    ['SIGTERM', 1, null],
    ['SIGKILL', null, 'SIGKILL'],
  ] as const)(
    'holds files until actual child close after %s',
    async (signal, exitCode, exitSignal) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const caller = new AbortController();
      const started = holdNextChild();
      const pending = run(caller).catch((e) => e);
      const child = await started;
      const remove = vi.spyOn(fs.promises, 'rm');
      caller.abort(reason);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(999);
      expect(child.kill).toHaveBeenCalledOnce();
      if (signal === 'SIGKILL') {
        await vi.advanceTimersByTimeAsync(1);
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      }
      child.emit('exit', exitCode, exitSignal);
      await vi.advanceTimersByTimeAsync(0);
      expect(remove).not.toHaveBeenCalled();
      const [request, response] = launch.mock.calls[0][1].slice(-2);
      expect(fs.readFileSync(request, 'utf8')).toBe('["input-value"]');
      expect(fs.readFileSync(response, 'utf8')).toBe('');
      child.emit('close', exitCode, exitSignal);
      expect(await pending).toBe(reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(caller.signal, 'abort')).toEqual([]);
      expect(fs.readdirSync(directory)).toEqual([]);
    },
  );

  it('preserves a spawn failure before a later abort even without a shell end callback', async () => {
    const caller = new AbortController();
    const started = holdNextChild();
    const pending = run(caller);
    const child = await started;
    child.emit('error', new Error('spawn python ENOENT'));
    caller.abort(reason);
    child.emit('close', -2, null);
    await expect(pending).rejects.toThrow('spawn python ENOENT');
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});

it.each([
  ['unparseable JSON', 'invalid json', /Invalid JSON/],
  ['a different message type', '{"type":"other","data":42}', /return a dict/],
  ['missing output', undefined, /ENOENT/],
])('rejects %s from the subprocess and removes its files', async (_name, payload, error) => {
  writeResult.mockImplementationOnce((file) => {
    if (payload === undefined) {
      fs.unlinkSync(file);
    } else {
      fs.writeFileSync(file, payload);
    }
  });
  await expect(runPython('provider.py', 'call_api', [])).rejects.toThrow(error);
  const file = writeResult.mock.calls[0][0];
  expect(fs.existsSync(path.dirname(file))).toBe(false);
});
