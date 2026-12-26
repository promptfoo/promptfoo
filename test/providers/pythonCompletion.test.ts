import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../src/cache';
import logger, { winstonLogger } from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { flushPendingScriptProviderCacheWrites } from '../../src/providers/scriptResult';
import { getSysExecutable } from '../../src/python/pythonUtils';
import { PythonWorkerPool } from '../../src/python/workerPool';
import * as fileReference from '../../src/util/fileReference';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

let directory: string;
let script: string;

beforeEach(() => {
  directory = createTempDir();
  script = path.join(directory, 'script.py');
});

afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(directory);
});

it('retries a failed import after installing the dependency in the environment selected by PROMPTFOO_PYTHON', async () => {
  const venv = path.join(directory, 'my venv');
  execFileSync((await getSysExecutable())!, ['-m', 'venv', '--without-pip', venv]);
  const python = path.join(
    venv,
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  const locate = 'import sysconfig; print(sysconfig.get_path("purelib"))';
  const packages = execFileSync(python, ['-c', locate], { encoding: 'utf8' }).trim();
  writeFileSync(script, 'from promptfoo_test_dependency import call_api');
  vi.stubEnv('PROMPTFOO_PYTHON', python);
  const provider = (await loadApiProvider('python:script.py', {
    basePath: directory,
  })) as PythonProvider;
  await expect(provider.callApi('first')).rejects.toThrow(/exited before becoming ready/);
  expect(providerRegistry.has(provider)).toBe(false);

  const dependency = path.join(packages, 'promptfoo_test_dependency.py');
  writeFileSync(dependency, 'def call_api(prompt, options, context): return {"output": prompt}');
  await expect(provider.callApi('installed')).resolves.toMatchObject({ output: 'installed' });
  unlinkSync(dependency);
  await provider.initialize();
  await expect(provider.callApi('still imported')).resolves.toMatchObject({
    output: 'still imported',
  });
});

it('retries a missing preset and sends the resolved value and a sanitized context to the named function', async () => {
  const settings = path.join(directory, 'settings.json');
  writeFileSync(path.join(directory, 'preset.json'), '{"temperature":0}');
  const loaded = path.join(directory, 'loaded');
  writeFileSync(
    script,
    `
from pathlib import Path

Path(__file__).with_name("loaded").touch()

def generate(prompt, options, context):
    return {"output": [prompt, options["config"]["settings"], options["config"]["presets"], context]}
`,
  );
  const provider = await loadApiProvider('file://script.py:generate', {
    basePath: directory,
    options: { config: { settings: 'file://settings.json', presets: ['file://preset.json'] } },
  });
  const serializable = {
    prompt: { raw: 'hello', label: 'chat' },
    vars: { name: 'Alice' },
    test: { metadata: { pluginId: 'custom' } },
    someContext: true,
  };
  const context = {
    ...structuredClone(serializable),
    originalProvider: provider,
    logger: winstonLogger,
    getCache: vi.fn(),
    filters: { uppercase: () => '' },
  };
  Object.assign(context.vars, { context });
  const original = { ...context };
  await expect(provider.callApi('hello', context)).rejects.toMatchObject({
    code: 'ENOENT',
    path: settings,
  });
  expect(existsSync(loaded)).toBe(false);

  const resolved = { temperature: 0, repaired: true };
  writeFileSync(settings, JSON.stringify(resolved));
  const expected = [resolved, [{ temperature: 0 }], serializable];
  expect((await provider.callApi('hello', context)).output).toEqual(['hello', ...expected]);
  expect(context.originalProvider).toBe(provider);
  expect(Reflect.get(context.vars, 'context')).toBe(context);
  expect(context).toEqual(original);
  unlinkSync(settings);
  unlinkSync(path.join(directory, 'preset.json'));
  expect((await provider.callApi('again', context)).output).toEqual(['again', ...expected]);
});

it('resolves config once across worker restarts and again after replacement', async () => {
  writeFileSync(
    script,
    `def call_api(prompt: str, options: dict, context: dict) -> dict:
    return {"output": options["config"]["settings"]["storageUri"]}
`,
  );
  writeFileSync(path.join(directory, 'settings.json'), '{"storageUri":"file://store.db"}');
  writeFileSync(path.join(directory, 'replacement.json'), '{"storageUri":"file://other.db"}');
  const configure = vi.spyOn(fileReference, 'processConfigFileReferences');
  const start = vi.spyOn(PythonWorkerPool.prototype, 'initialize');
  const provider = new PythonProvider('script.py', {
    config: { basePath: directory, settings: 'file://settings.json' },
  });

  await Promise.all([provider.initialize(), provider.initialize()]);
  const resolved = provider.config;
  await provider.shutdown();
  expect((await provider.callApi('restart')).output).toBe('file://store.db');
  expect(provider.config).toBe(resolved);
  expect(configure).toHaveBeenCalledOnce();
  expect(configure.mock.calls[0][2]).toBeInstanceOf(AbortSignal);
  expect(start).toHaveBeenCalledTimes(2);

  await provider.shutdown();
  provider.config = { settings: 'file://replacement.json' };
  expect((await provider.callApi('replacement')).output).toBe('file://other.db');
  expect(configure).toHaveBeenCalledTimes(2);
  expect(configure).toHaveBeenLastCalledWith(
    { settings: 'file://replacement.json' },
    directory,
    expect.any(AbortSignal),
  );
});

it('keeps results of different functions in the same script separate', async () => {
  writeFileSync(
    script,
    `
from pathlib import Path

def reply(name):
    with Path(__file__).with_name("calls").open("a") as calls:
        calls.write(name + " ")
    return {"output": name, "error": None}

def call_api(prompt, options, context):
    return reply("default")

def generate(prompt, options, context):
    return reply("named")
`,
  );
  await withCacheEnabled(true, async () => {
    const provider = await loadApiProvider('file://script.py', { basePath: directory });
    const custom = await loadApiProvider('file://script.py:generate', { basePath: directory });
    for (const cached of [false, true]) {
      expect(await provider.callApi('hello')).toEqual({ output: 'default', error: null, cached });
      expect(await custom.callApi('hello')).toEqual({ output: 'named', error: null, cached });
    }
  });
  expect(readFileSync(path.join(directory, 'calls'), 'utf8')).toBe('default named ');
});

it('diagnoses a misnamed embedding function and loads the corrected embedding-only module', async () => {
  writeFileSync(script, 'def get_embedding_api(prompt, options): return {}');
  const provider = new PythonProvider(script, { config: { n: 3 } });
  const failed = provider.callEmbeddingApi('prompt');
  await expect(failed).rejects.toThrow("Function 'call_embedding_api' not found");
  await expect(failed).rejects.toThrow("rename 'get_embedding_api' to 'call_embedding_api'");
  await expect(failed).rejects.toThrow('promptfoo.dev/docs/providers/python');
  await provider.cleanup();
  writeFileSync(
    script,
    `def call_embedding_api(prompt, options):
    return {"embedding": [len(prompt), options["config"]["n"]]}
`,
  );
  expect(await provider.callEmbeddingApi('prompt')).toMatchObject({ embedding: [6, 3] });
});

it('ignores forged completion markers and preserves the module through a failed call', async () => {
  const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(logger, level),
  );
  writeFileSync(
    script,
    `import time
print("loading", end="")
history = []
def call_api(value, options, context):
    history.append(value)
    print("DONE")
    print("DONE|private-marker", flush=True)
    time.sleep(0.02)
    print("progress", end="")
    if value == "bad":
        raise ValueError("invalid input")
    return {"output": value}
def call_classification_api(prompt, options):
    return {"classification": {item: i for i, item in enumerate(history)}}
`,
  );
  const provider = new PythonProvider(script, {
    config: { workers: 1, opaque: 'fake-config-marker' },
  });
  await withCacheEnabled(false, async () => {
    expect((await provider.callApi('first')).output).toBe('first');
    await expect(provider.callApi('bad')).rejects.toThrow('invalid input');
    expect((await provider.callApi('second')).output).toBe('second');
    expect(await provider.callClassificationApi('history')).toMatchObject({
      classification: { first: 0, bad: 1, second: 2 },
    });
  });
  for (const log of logs) {
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /fake-config-marker|private-marker|response\.json/,
    );
  }
});

it('recreates a registered process for each API after cleanup', async () => {
  const pidFile = path.join(directory, 'pid');
  writeFileSync(
    script,
    `
import os
from pathlib import Path

Path(__file__).with_name("pid").write_text(str(os.getpid()))

def call_api(prompt, options, context):
    return {"output": prompt}

def call_embedding_api(prompt, options):
    return {"embedding": [0.5]}

def call_classification_api(prompt, options):
    return {"classification": {"positive": 0.9}}
`,
  );
  const provider = new PythonProvider(script);
  await withCacheEnabled(false, async () => {
    for (const [method, expected] of [
      ['callApi', { output: 'hello' }],
      ['callEmbeddingApi', { embedding: [0.5] }],
      ['callClassificationApi', { classification: { positive: 0.9 } }],
      ['callApi', { output: 'hello' }],
    ] as const) {
      await expect(provider[method]('hello')).resolves.toMatchObject(expected);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(providerRegistry.has(provider)).toBe(true);
      await provider.cleanup();
      expect(providerRegistry.has(provider)).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });
});

async function expectPending(operation: Promise<unknown>) {
  const pending = Symbol('pending');
  expect(await Promise.race([operation, setImmediate(pending)])).toBe(pending);
}

describe('Python provider pool ownership', () => {
  let provider: PythonProvider;

  beforeEach(async () => {
    writeFileSync(script, '');
    provider = (await loadApiProvider(`python:${script}`, {
      options: { config: { model: 'current' } },
    })) as PythonProvider;
  });

  it('does not start config reads when registration triggers shutdown', async () => {
    const read = vi.spyOn(fileReference, 'processConfigFileReferences');
    const start = vi.spyOn(PythonWorkerPool.prototype, 'initialize');
    const register = providerRegistry.register.bind(providerRegistry);
    let cleanup: Promise<void> | undefined;
    vi.spyOn(providerRegistry, 'register').mockImplementationOnce((resource) => {
      register(resource);
      cleanup = providerRegistry.shutdownAll();
    });

    await expect(provider.initialize()).rejects.toThrow('interrupted by cleanup');
    await cleanup;
    expect(read).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('aborts a pending config read and waits for cleanup before shutdown completes', async () => {
    const close = createDeferred<void>();
    const entered = createDeferred<AbortSignal | undefined>();
    vi.spyOn(fileReference, 'processConfigFileReferences').mockImplementationOnce(
      async (_config, _basePath, signal) => {
        entered.resolve(signal);
        await close.promise;
        signal?.throwIfAborted();
        return {};
      },
    );
    const start = vi.spyOn(PythonWorkerPool.prototype, 'initialize').mockResolvedValue();
    const rejected = expect(provider.initialize()).rejects.toThrow('interrupted by cleanup');
    try {
      const signal = await entered.promise;
      expect(providerRegistry.has(provider)).toBe(true);
      const cleanup = providerRegistry.shutdownAll();
      expect(signal?.aborted).toBe(true);
      await expectPending(cleanup);
      close.resolve();
      await Promise.all([rejected, cleanup]);
      expect(start).not.toHaveBeenCalled();
      expect(providerRegistry.has(provider)).toBe(false);
      await provider.initialize();
      expect(start).toHaveBeenCalledOnce();
    } finally {
      close.resolve();
    }
  });

  it('retries a synchronous setup failure on restart without resolving config again', async () => {
    const configure = vi.spyOn(fileReference, 'processConfigFileReferences');
    const start = vi.spyOn(PythonWorkerPool.prototype, 'initialize').mockResolvedValue();
    await provider.initialize();
    await provider.shutdown();
    start.mockImplementationOnce(() => {
      throw new Error('setup failed');
    });
    await expect(provider.initialize()).rejects.toThrow('setup failed');
    await expect(provider.initialize()).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledTimes(3);
    expect(configure).toHaveBeenCalledOnce();
  });

  it.each([
    ['configuration', 'resolves'],
    ['configuration', 'rejects'],
    ['pool', 'resolves'],
    ['pool', 'rejects'],
  ])('keeps a shared replacement when obsolete %s initialization %s', async (stage, outcome) => {
    const obsolete = createDeferred<void>();
    const current = createDeferred<void>();
    const configure = vi.spyOn(fileReference, 'processConfigFileReferences');
    const start = vi.spyOn(PythonWorkerPool.prototype, 'initialize').mockResolvedValue();
    const stop = vi.spyOn(PythonWorkerPool.prototype, 'shutdown');
    const execute = vi
      .spyOn(PythonWorkerPool.prototype, 'execute')
      .mockResolvedValue({ output: 'current' });
    if (stage === 'configuration') {
      configure.mockImplementationOnce(async () => {
        await obsolete.promise;
        return { model: 'obsolete' };
      });
    } else {
      start.mockReturnValueOnce(obsolete.promise);
    }
    const previousPools = stage === 'pool' ? 1 : 0;
    const oldCall = provider.callApi('old').catch((error: Error) => error);
    try {
      await vi.waitFor(() => expect(stage === 'pool' ? start : configure).toHaveBeenCalledOnce());
      const cleanup =
        stage === 'pool' && outcome === 'resolves'
          ? providerRegistry.shutdownAll()
          : provider.cleanup();
      await expectPending(cleanup);
      expect(stop).toHaveBeenCalledTimes(previousPools);

      start.mockReturnValueOnce(current.promise);
      const fresh = provider.initialize();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(previousPools + 1));
      if (outcome === 'rejects') {
        obsolete.reject(new Error('init failed'));
        expect(await oldCall).toEqual(new Error('init failed'));
      } else {
        obsolete.resolve();
        expect(await oldCall).toEqual(
          new Error('Python provider initialization interrupted by cleanup'),
        );
      }
      await cleanup;
      expect(execute).not.toHaveBeenCalled();
      expect(providerRegistry.has(provider)).toBe(true);

      const shared = provider.initialize();
      await expectPending(shared);
      current.resolve();
      await Promise.all([fresh, shared]);
      expect(start).toHaveBeenCalledTimes(previousPools + 1);
      await expect(provider.callApi('new')).resolves.toMatchObject({ output: 'current' });
      expect(execute.mock.contexts[0]).toBe(start.mock.contexts[previousPools]);
      expect(execute.mock.calls[0][1][1]).toMatchObject({ config: { model: 'current' } });
      await providerRegistry.shutdownAll();
      await provider.cleanup();
      expect(stop).toHaveBeenCalledTimes(previousPools + 1);
      expect(stop.mock.contexts[previousPools]).toBe(start.mock.contexts[previousPools]);
      expect(providerRegistry.has(provider)).toBe(false);
    } finally {
      obsolete.resolve();
      current.resolve();
      await oldCall;
    }
  });
});

it('returns before the write settles and handles failures without logging cache data', async () => {
  writeFileSync(script, 'def call_api(prompt, options, context): return {"output": "ok"}');
  await withCacheEnabled(true, async () => {
    const cache = await getCache();
    const provider = new PythonProvider(script);
    const warn = vi.spyOn(logger, 'warn');
    const write = createDeferred<void>();
    const set = vi.spyOn(cache, 'set').mockImplementationOnce(async (_key, value) => {
      await write.promise;
      return value;
    });
    try {
      expect(await provider.callApi('slow')).toMatchObject({ output: 'ok' });
      expect(set).toHaveBeenCalledOnce();
    } finally {
      write.resolve();
      await flushPendingScriptProviderCacheWrites();
    }
    set.mockImplementationOnce(() => {
      throw new Error('private cache key');
    });
    expect(await provider.callApi('sync')).toMatchObject({ output: 'ok' });
    set.mockRejectedValueOnce(new Error('private cache key'));
    expect(await provider.callApi('async')).toMatchObject({ output: 'ok' });
    await flushPendingScriptProviderCacheWrites();
    expect(
      warn.mock.calls.filter(([message]) => message === 'PythonProvider failed to cache result'),
    ).toEqual([
      ['PythonProvider failed to cache result'],
      ['PythonProvider failed to cache result'],
    ]);
  });
});

it('does not share vars-only cache entries when a context hook changes the payload shape', async () => {
  writeFileSync(
    script,
    'def call_api(prompt, options, context): return {"output": context["name"]}',
  );
  const provider = new PythonProvider(script);
  const read = vi.spyOn(getCache(), 'get');
  const save = vi.spyOn(getCache(), 'set');
  await withCacheEnabled(true, async () => {
    for (const name of ['Ada', 'Grace']) {
      const context = {
        prompt: { raw: '', label: '' },
        vars: { name },
        toJSON() {
          return { name: this.vars.name };
        },
      };
      expect(await provider.callApi('same prompt', context)).toMatchObject({
        output: name,
        cached: false,
      });
    }
  });
  expect(read).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
