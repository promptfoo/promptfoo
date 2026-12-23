import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderRegistry } from '../../src/providers/providerRegistry';
import type { ThrongProvider } from '../../src/providers/throng';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
const mise = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (cmd: string, ...args: unknown[]) =>
    cmd === 'mise' ? mise(cmd, ...args) : execute(cmd, ...args),
}));

const id = 'throng:plan:ollama/qwen3.5:9b';
let provider: ThrongProvider;
let registry: ProviderRegistry;
const root = process.cwd();

const binary = root + '/throng';
// Reset the startup snapshot without reading a developer's implicit .env.
function freshInvocation(initial: string | undefined) {
  vi.stubEnv('PROMPTFOO_THRONG_ROOT', initial);
  vi.resetModules();
  vi.doMock('../../src/util/envFile', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/util/envFile')>();
    return {
      ...actual,
      loadEnvFiles: (...args: Parameters<typeof actual.loadEnvFiles>) => {
        if (args[0]) {
          actual.loadEnvFiles(...args);
        }
      },
    };
  });
}

beforeEach(async () => {
  vi.resetModules();
  // Each test has its own shutdown lifecycle, without installing process-wide listeners.
  vi.doMock('../../src/providers/providerRegistry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/providers/providerRegistry')>();
    return { ...actual, providerRegistry: new actual.ProviderRegistry(false) };
  });
  const { ThrongProvider } = await import('../../src/providers/throng');
  const { getProcessEnv } = await import('../../src/envars');
  provider = new ThrongProvider(id, root, getProcessEnv);
  registry = (await import('../../src/providers/providerRegistry')).providerRegistry;
  mise.mockImplementation((_cmd, args, _options, callback) => {
    queueMicrotask(() => callback(null, args.includes('which') ? binary : ''));
  });
});

afterEach(() => {
  mise.mockReset();
  vi.unstubAllEnvs();
  vi.doUnmock('../../src/util/envFile');
  vi.doUnmock('../../src/providers/providerRegistry');
  execute.mockReset();
});

describe('Throng plan evaluation', () => {
  it('filters by the configured runtime ID while keeping the model from the adapter path', async () => {
    freshInvocation(root);
    const { loadApiProviders } = await import('../../src/providers');
    const { filterProviders } = await import('../../src/util/eval/filterProviders');
    const loaded = await loadApiProviders([{ [id]: { id: 'local-plan' } }, id]);
    const selected = filterProviders(loaded, '^local-plan$');
    expect(selected.map((provider) => provider.id())).toEqual(['local-plan']);
    expect(loaded[1].id()).toBe(id);
    expect(mise).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, '{"type":"result","exit_code":0,"outcome":{"text":"plan"}}');
      return {};
    });
    expect(await selected[0].callApi('test')).toEqual({ output: 'plan' });
    expect(execute).toHaveBeenCalledWith(
      binary,
      ['--mode', 'plan', '--model', 'ollama/qwen3.5:9b', '--repo', root, '--json', '-p', '-'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  it.each([undefined, '.', root])(
    'ignores eval dotenv checkout overrides with initial root %s',
    async (initial) => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'throng-env-'));
      const commandLineOptions = { envPath: path.join(folder, 'eval.env') };
      try {
        freshInvocation(initial);
        const { setupEnv } = await import('../../src/util/env');
        fs.writeFileSync(commandLineOptions.envPath, 'PROMPTFOO_THRONG_ROOT=' + folder);
        setupEnv(commandLineOptions.envPath);
        expect(process.env.PROMPTFOO_THRONG_ROOT).toBe(folder);
        // Provider loading after setupEnv must still consult the original invocation.
        const { loadApiProvider } = await import('../../src/providers');
        const actual = await loadApiProvider(id, {
          env: { PROMPTFOO_THRONG_ROOT: folder },
          options: { env: { PROMPTFOO_THRONG_ROOT: folder } },
        });
        execute.mockImplementation((_cmd, _args, _opts, callback) => {
          callback(null, '{"type":"result","exit_code":0,"outcome":{"text":"plan"}}');
          return {};
        });
        const result = await actual.callApi('test');
        if (initial === root) {
          expect(result.output).toBe('plan');
          expect(execute.mock.calls[0][1]).toContain(root);
          expect(execute.mock.calls[0][1]).not.toContain(folder);
        } else {
          expect(result.error).toContain('PROMPTFOO_THRONG_ROOT');
          expect(mise).not.toHaveBeenCalled();
          expect(execute).not.toHaveBeenCalled();
        }
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it('forwards invocation-local variables to mise and Throng without changing checkout approval', async () => {
    const { default: cliState } = await import('../../src/cliState');
    const endpoint = 'http://invocation.invalid';
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, '{"type":"result","exit_code":0,"outcome":{"text":"plan"}}');
      return {};
    });
    await cliState.withEnvFileOverrides(
      { OLLAMA_HOST: endpoint, PROMPTFOO_THRONG_ROOT: path.join(root, 'other') },
      () => provider.callApi('test'),
    );
    expect(mise.mock.calls).toHaveLength(2);
    expect(execute.mock.calls).toHaveLength(1);
    for (const call of [...mise.mock.calls, ...execute.mock.calls]) {
      expect(call[2].env?.OLLAMA_HOST).toBe(endpoint);
    }
    expect(execute.mock.calls[0][1]).toContain(root);
    expect(process.env.OLLAMA_HOST).not.toBe(endpoint);
  });

  it('applies suite and provider Ollama settings without exporting arbitrary eval variables', async () => {
    freshInvocation(root);
    vi.stubEnv('OLLAMA_HOST', 'http://localhost:1111');
    const { loadApiProvider } = await import('../../src/providers');
    const { default: cliState } = await import('../../src/cliState');
    const env = {
      OLLAMA_HOST: 'http://localhost:2222',
      THRONG_OLLAMA_THINK: '1',
      PROMPTFOO_THRONG_ROOT: path.join(root, 'from-suite'),
      PATH: 'from-suite',
    };
    const suite = await loadApiProvider(id, { env });
    const scoped = await loadApiProvider(id, {
      env,
      options: {
        env: {
          OLLAMA_HOST: 'http://localhost:3333',
          PROMPTFOO_THRONG_ROOT: path.join(root, 'from-provider'),
          PATH: 'from-provider',
        },
      },
    });
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, '{"type":"result","exit_code":0,"outcome":{"text":"plan"}}');
      return {};
    });
    await cliState.withEnvFileOverrides({ OLLAMA_HOST: 'http://localhost:4444' }, async () => {
      await scoped.callApi('test');
      await suite.callApi('test');
    });
    expect(execute.mock.calls.map((call) => call[2].env.OLLAMA_HOST)).toEqual([
      'http://localhost:3333',
      'http://localhost:2222',
    ]);
    for (const call of [...mise.mock.calls, ...execute.mock.calls]) {
      expect(call[2].env.THRONG_OLLAMA_THINK).toBe('1');
      expect(call[2].env.PROMPTFOO_THRONG_ROOT).toBe(root);
      expect(['from-suite', 'from-provider']).not.toContain(call[2].env.PATH);
    }
    for (const call of execute.mock.calls) {
      expect(call[1]).toContain(root);
    }
    expect(process.env.OLLAMA_HOST).toBe('http://localhost:1111');
  });

  it('does not start an agent when release installation fails', async () => {
    mise.mockImplementationOnce((_cmd, _args, _options, callback) => callback(new Error('secret')));
    expect((await provider.callApi('test')).error).toContain('Could not resolve Throng');
    expect(execute).not.toHaveBeenCalled();
  });
  it('sends the prompt only through stdin and returns only final plan text', async () => {
    const prompt = '--yes\n$(example)';
    const end = vi.fn();
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(
        null,
        '{"event":"hidden"}\n{"type":"result","exit_code":0,"outcome":{"text":"plan"}}\n',
      );
      return { stdin: { on: vi.fn(), end } };
    });
    expect(await provider.callApi(prompt)).toEqual({ output: 'plan' });
    expect(mise.mock.calls.map((call) => call[1])).toEqual([
      ['--no-config', 'install', 'aqua:Mattbusel/throng@0.5.20'],
      ['--no-config', 'which', '--tool', 'aqua:Mattbusel/throng@0.5.20', 'throng'],
    ]);
    expect(execute).toHaveBeenCalledWith(
      binary,
      ['--mode', 'plan', '--model', 'ollama/qwen3.5:9b', '--repo', root, '--json', '-p', '-'],
      expect.objectContaining({ timeout: 300_000 }),
      expect.any(Function),
    );
    expect(end).toHaveBeenCalledWith(prompt);
  });

  it.each([
    'bad record',
    '{"type":"result","exit_code":0,"outcome":{"text":"partial","stopped":"budget"}}',
  ])('rejects an incomplete result', async (line) => {
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(null, line);
      return {};
    });
    expect((await provider.callApi('test')).error).toContain('no complete plan');
  });

  it('omits child diagnostics on a timeout', async () => {
    execute.mockImplementation((_cmd, _args, _opts, callback) => {
      callback(new Error('secret'));
      return {};
    });
    expect(await provider.callApi('test')).toEqual({
      error: 'Throng process failed or timed out.',
    });
  });

  it.each(['before', 'install', 'plan'])(
    'rejects with the caller abort reason during %s',
    async (stage) => {
      const abort = new AbortController();
      const reason = new Error('pause');
      const child = stage === 'install' ? mise : execute;
      const kill = vi.fn();
      child.mockImplementationOnce((_cmd, _args, _opts, callback) => {
        kill.mockImplementation(() => callback(new Error('killed')));
        return { kill };
      });
      if (stage === 'before') {
        abort.abort(reason);
      }
      const pending = provider.callApi('test', undefined, { abortSignal: abort.signal });
      if (stage !== 'before') {
        await vi.waitFor(() => expect(child).toHaveBeenCalled());
        abort.abort(reason);
        expect(kill).toHaveBeenCalledOnce();
      }
      await expect(pending).rejects.toBe(reason);
      expect(registry.has(provider)).toBe(false);
    },
  );

  it('keeps ownership until the child exits after a broken pipe', async () => {
    const stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
    const kill = vi.fn();
    execute.mockReturnValue({ stdin, kill });
    const pending = provider.callApi('test');
    await vi.waitFor(() => expect(stdin.end).toHaveBeenCalled());
    stdin.emit('error', new Error('EPIPE'));
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    await Promise.resolve();
    expect(registry.has(provider)).toBe(true);
    execute.mock.calls[0][3](new Error('killed'));
    expect(await pending).toEqual({ error: 'Could not deliver the Throng prompt.' });
    expect(registry.has(provider)).toBe(false);
  });

  it('stops active processes through registry shutdown', async () => {
    const kill = vi.fn();
    execute.mockReturnValue({ kill });
    const pending = provider.callApi('test');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(registry.has(provider)).toBe(true);
    const shutdown = registry.shutdownForProcess();
    expect(kill).toHaveBeenCalledOnce();
    execute.mock.calls[0][3](new Error('cancelled'));
    await shutdown;
    expect((await pending).error).toContain('cancelled');
  });
});
