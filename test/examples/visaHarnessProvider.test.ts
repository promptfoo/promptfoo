import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Standalone JavaScript examples do not ship TypeScript declarations.
import VisaHarnessProvider from '../../examples/visa-vulnerability-agentic-harness/provider.mjs';
import { renderPrompt } from '../../src/evaluatorHelpers';

import type { ApiProvider } from '../../src/types/providers';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

const prompt = JSON.stringify({ files: { 'src/app.py': 'print("fixture")' } });

function manifest() {
  return {
    tool: 'vvaharness',
    version: '1.3.0',
    exit_code: 0,
    stages: { s9: { outcome: 'completed' } },
    errors_by_stage: {},
    totals: {
      prompt_tokens: 100,
      completion_tokens: 20,
      cache_read_tokens: 50,
      cache_write_tokens: 30,
      total_tokens: 120,
      calls: 4,
      cost_usd: null as number | null,
    },
  };
}

describe('VVAH example provider', () => {
  let child: EventEmitter & { pid: number; kill: ReturnType<typeof vi.fn> };
  let started: Promise<void>;
  let cwd: string;
  let args: string[];
  let spawnOptions: SpawnOptions;

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.spyOn(process, 'kill').mockReturnValue(true);
    child = Object.assign(new EventEmitter(), {
      pid: 12345,
      kill: vi.fn(),
    });
    started = new Promise<void>((resolve) => {
      vi.mocked(spawn).mockImplementation(((
        _command: string,
        argv: string[],
        options: SpawnOptions,
      ) => {
        if (_command === 'taskkill') {
          const killer = new EventEmitter();
          queueMicrotask(() => killer.emit('close', 0));
          return killer as unknown as ChildProcess;
        }
        args = argv;
        spawnOptions = options;
        cwd = String(options.cwd);
        resolve();
        return child as unknown as ChildProcess;
      }) as typeof spawn);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function provider(config: Record<string, unknown> = {}): ApiProvider {
    return new VisaHarnessProvider({ config });
  }

  it('loads the example fixtures as source text through the real prompt renderer', async () => {
    const exampleDir = path.resolve('examples/visa-vulnerability-agentic-harness');
    const config = yaml.load(
      await readFile(path.join(exampleDir, 'promptfooconfig.yaml'), 'utf8'),
    ) as {
      prompts: string[];
      tests: { vars: { code: string; expectSqlInjection: boolean } }[];
    };
    for (const test of config.tests) {
      const file = path.resolve(exampleDir, test.vars.code.slice('file://'.length));
      const rendered = await renderPrompt(
        { raw: config.prompts[0], label: 'fixture' },
        { ...test.vars, code: `file://${file}` },
      );
      expect(JSON.parse(rendered)).toEqual({
        files: { 'app.py': (await readFile(file, 'utf8')).trim() },
      });
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  async function finish(
    report: unknown = { findings: [], degraded: false },
    run = manifest(),
    code = 0,
  ) {
    await started;
    const reportDir = path.join(cwd, 'repo', 'security-scan');
    await mkdir(reportDir);
    await writeFile(path.join(reportDir, 'findings.json'), JSON.stringify(report));
    await writeFile(path.join(cwd, 'run_manifest_20260911.json'), JSON.stringify(run));
    child.emit('close', code);
  }

  it('stages exact source, resolves config paths, returns ranked findings and usage, and cleans up', async () => {
    const basePath = path.resolve('operator config');
    vi.stubEnv('OPENAI_API_KEY', 'host-key');
    vi.stubEnv('ANTHROPIC_API_KEY', 'host-alternate');
    const api: ApiProvider = new VisaHarnessProvider({
      config: { basePath, command: './venv/bin/vvaharness', harnessConfig: './profile.yaml' },
      env: {
        OPENAI_API_KEY: 'selected-key',
        ANTHROPIC_API_KEY: '',
        VVAHARNESS_STATE_DIR: 'shared',
      },
    });
    const resultPromise = api.callApi(prompt);
    await started;
    expect(spawn).toHaveBeenCalledWith(
      path.join(basePath, 'venv/bin/vvaharness'),
      args,
      spawnOptions,
    );
    expect(args).toEqual([
      'scan',
      '--repo',
      path.join(cwd, 'repo'),
      '--stop-after',
      's9',
      '--no-auto-step1',
      '--config',
      path.join(basePath, 'profile.yaml'),
    ]);
    expect(spawnOptions.shell).toBe(false);
    expect(spawnOptions.env).toMatchObject({
      OPENAI_API_KEY: 'selected-key',
      ANTHROPIC_API_KEY: '',
      VVAHARNESS_STATE_DIR: path.join(cwd, 'state'),
    });
    expect(JSON.stringify(api)).not.toContain('selected-key');
    expect(await readFile(path.join(cwd, 'repo', 'src', 'app.py'), 'utf8')).toBe(
      'print("fixture")',
    );
    const report = { findings: [{ finding: { cwe: 'CWE-89', title: 'SQL injection' } }] };
    const run = manifest();
    run.totals.cost_usd = 0.01;
    await finish(report, run);
    expect(await resultPromise).toMatchObject({
      output: JSON.stringify(report),
      tokenUsage: {
        prompt: 150,
        completion: 20,
        total: 170,
        cached: 50,
        numRequests: 4,
        completionDetails: { cacheReadInputTokens: 50, cacheCreationInputTokens: 30 },
      },
      cost: 0.01,
      metadata: { version: '1.3.0', usage: { cache_write_tokens: 30 } },
    });
    await expect(access(cwd)).rejects.toThrow();
  });

  it('preserves an empty successful scan and leaves unknown cost unset', async () => {
    const resultPromise = provider().callApi(prompt);
    await finish(undefined, { ...manifest(), errors_by_stage: { s4: 1 } });
    const result = await resultPromise;
    expect(result.metadata?.errorsByStage).toEqual({ s4: 1 });
    expect(JSON.parse(String(result.output)).findings).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(result.cost).toBeUndefined();
  });

  it.each([
    ['degraded report', { findings: [], degraded: true }, manifest()],
    [
      'incomplete stage',
      { findings: [] },
      { ...manifest(), stages: { ...manifest().stages, s4: { outcome: 'completed_with_errors' } } },
    ],
    ['manifest exit code', { findings: [] }, { ...manifest(), exit_code: 1 }],
    [
      'degraded reporting',
      { findings: [] },
      { ...manifest(), stages: { s9: { outcome: 'completed_with_errors' } } },
    ],
  ])('does not grade %s as clean', async (_name, report, run) => {
    const resultPromise = provider().callApi(prompt);
    await finish(report, run);
    expect(await resultPromise).toMatchObject({
      error: expect.stringContaining('incomplete or degraded'),
      output: JSON.stringify(report),
    });
  });

  it.each([
    '../escape.py',
    '/absolute.py',
    'C:\\escape.py',
    'src/../../escape.py',
    'src\\..\\escape.py',
    '.git/config',
    '.ENV',
    'security-scan/findings.json',
    '.. \\.. \\outside.txt',
    'security-scan./findings.json',
    'src/app.py ',
    '\ud800.py',
    'NUL.txt',
    'NUL .txt',
    'src/COM1  .py',
    'CONIN$',
    'CONOUT$.txt',
    ...['COM', 'LPT'].flatMap((device) =>
      ['¹', '²', '³'].flatMap((digit) => [`${device}${digit}`, `src/${device}${digit}.txt`]),
    ),
  ])('rejects unsafe fixture path %s before spawning', async (name) => {
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('Unexpected scan');
    });
    const result = await provider().callApi(JSON.stringify({ files: { [name]: 'payload' } }));
    expect(result.error).toContain('Invalid source file');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['src/app.py', 'src\\app.py'],
    ['src/app.py', 'SRC/App.py'],
    ['caf\u00e9.py', 'cafe\u0301.py'],
    ['σ.py', 'ς.py'],
  ])('rejects source aliases %s and %s before writing', async (first, second) => {
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('Unexpected scan');
    });
    const result = await provider().callApi(
      JSON.stringify({ files: { [first]: 'first', [second]: 'second' } }),
    );
    expect(result.error).toContain('Duplicate source file');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([0, -1, 0.5, Number.NaN, 2147483648])('rejects invalid timeout %s', (timeoutMs) => {
    expect(() => provider({ timeoutMs })).toThrow('timeoutMs must be a positive integer');
  });

  it.each(['not JSON', 'null', '{}', '{"files":{}}', '{"files":[]}', '{"files":{"a.py":1}}'])(
    'rejects invalid input %s',
    async (input) => {
      expect((await provider().callApi(input)).error).toBeDefined();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each(['ſecurity-scan/findings.json', 'ſecurity-remediation/fix.py', '.enV/config'])(
    'rejects folded reserved artifact path %s',
    async (name) => {
      vi.mocked(spawn).mockImplementation(() => {
        throw new Error('Unexpected scan');
      });
      expect(
        (await provider().callApi(JSON.stringify({ files: { [name]: 'untrusted artifact' } })))
          .error,
      ).toContain('Invalid source file path');
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('waits for Windows taskkill completion before removing the workspace', async () => {
    vi.useFakeTimers();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const killer = new EventEmitter();
    const originalSpawn = vi.mocked(spawn).getMockImplementation()!;
    vi.mocked(spawn).mockImplementation(((command: string, ...args: unknown[]) =>
      command === 'taskkill'
        ? killer
        : (originalSpawn as (...args: unknown[]) => ChildProcess)(
            command,
            ...args,
          )) as typeof spawn);
    const controller = new AbortController();
    let settled = false;
    const pending = provider()
      .callApi(prompt, undefined, { abortSignal: controller.signal })
      .then((result) => {
        settled = true;
        return result;
      });
    await started;
    controller.abort();
    child.emit('close', null);
    await vi.advanceTimersByTimeAsync(30);
    expect(settled).toBe(false);
    await expect(access(cwd)).resolves.toBeUndefined();
    killer.emit('close', 0);
    expect((await pending).error).toContain('aborted');
    await expect(access(cwd)).rejects.toThrow();
  });

  it.each(['failed', 'timed out', 'unavailable'])(
    'retains the workspace if Windows taskkill is %s',
    async (kind) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const killer = new EventEmitter();
      const originalSpawn = vi.mocked(spawn).getMockImplementation()!;
      vi.mocked(spawn).mockImplementation(((command: string, ...args: unknown[]) =>
        command === 'taskkill'
          ? killer
          : (originalSpawn as (...args: unknown[]) => ChildProcess)(
              command,
              ...args,
            )) as typeof spawn);
      const controller = new AbortController();
      const pending = provider().callApi(prompt, undefined, { abortSignal: controller.signal });
      await started;
      controller.abort();
      child.emit('close', null);
      if (kind === 'unavailable') {
        killer.emit('error', new Error('ENOENT'));
      }
      killer.emit('close', kind === 'failed' ? 1 : null);
      try {
        const result = await pending;
        expect(result.error).toContain('could not confirm descendant termination');
        expect(result.error).toContain(cwd);
        expect(result.output).toBeUndefined();
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        await expect(access(cwd)).resolves.toBeUndefined();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it('reports missing VVAH installation and removes staged files', async () => {
    const resultPromise = provider().callApi(prompt);
    await started;
    child.emit('error', new Error('spawn vvaharness ENOENT'));
    child.emit('close', -2);
    expect((await resultPromise).error).toContain('ENOENT');
    await expect(access(cwd)).rejects.toThrow();
  });

  it('reports command failures instead of treating them as no findings', async () => {
    const resultPromise = provider().callApi(prompt);
    await started;
    expect(spawnOptions.stdio).toBe('ignore');
    child.emit('close', 2);
    expect((await resultPromise).error).toBe('VVAH exited with code 2');
    await expect(access(cwd)).rejects.toThrow();
  });

  it('preserves billed usage when a failed scan writes a manifest but no report', async () => {
    const resultPromise = provider().callApi(prompt);
    await started;
    const run = { ...manifest(), exit_code: 1 };
    run.totals.cost_usd = 0.02;
    await writeFile(path.join(cwd, 'run_manifest_failed.json'), JSON.stringify(run));
    child.emit('close', 1);
    expect(await resultPromise).toMatchObject({
      error: expect.stringContaining('code 1'),
      tokenUsage: { total: 170, numRequests: 4 },
      cost: 0.02,
    });
    await expect(access(cwd)).rejects.toThrow();
  });

  it('keeps partial findings, billing and the original error if cleanup fails', async () => {
    const pending = provider().callApi(prompt);
    await started;
    const report = { findings: [{ finding: { cwe: 'CWE-20' } }] };
    const run = manifest();
    run.totals.cost_usd = 0.05;
    run.exit_code = 1;
    vi.mocked(rm).mockRejectedValueOnce(new Error('busy'));
    try {
      await finish(report, run, 1);
      const result = await pending;
      expect(result).toMatchObject({
        output: JSON.stringify(report),
        cost: 0.05,
        tokenUsage: { total: 170 },
      });
      expect(result.error).toContain('code 1');
      expect(result.error).toContain('cleanup failed');
      expect(result.error).toContain(cwd);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    { calls: undefined },
    { calls: -1 },
    { calls: 0.5 },
    { calls: Number.NaN },
    { prompt_tokens: 0.5 },
    { completion_tokens: -1 },
    { cache_read_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { prompt_tokens: Number.MAX_SAFE_INTEGER },
  ])('omits invalid or overflowing token totals %j', async (counters) => {
    const pending = provider().callApi(prompt);
    const run = manifest();
    Object.assign(run.totals, counters);
    await finish({ findings: [] }, run);
    expect((await pending).tokenUsage).toBeUndefined();
  });

  it.each([null, undefined])('preserves findings with an unclassified CWE (%s)', async (cwe) => {
    const pending = provider().callApi(prompt);
    const report = {
      findings: [
        { finding: { title: 'Unclassified finding', cwe } },
        { finding: { title: 'SQL injection', cwe: 'CWE-89' } },
      ],
    };
    await finish(report);
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(result.output).toBe(JSON.stringify(report));
  });

  it.each([
    null,
    {},
    { finding: null },
    { finding: [] },
    { finding: 123 },
    { finding: { cwe: 89 } },
    { finding: { cwe: ' ' } },
  ])('rejects an invalid finding %j', async (entry) => {
    const pending = provider().callApi(prompt);
    await finish({ findings: [entry] });
    const result = await pending;
    expect(result.error).toContain('invalid finding');
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage?.total).toBe(170);
  });

  it('rejects missing scan artifacts even after a zero exit code', async () => {
    const resultPromise = provider().callApi(prompt);
    await started;
    child.emit('close', 0);
    expect((await resultPromise).error).toContain('Expected one VVAH run manifest');
    await expect(access(cwd)).rejects.toThrow();
  });

  it('rejects malformed reports', async () => {
    const resultPromise = provider().callApi(prompt);
    await finish({ summary: 'no findings' });
    expect((await resultPromise).error).toContain('missing its findings array');
  });

  it('requires a manifest confirming the reporting stage completed', async () => {
    const resultPromise = provider().callApi(prompt);
    await finish({ findings: [] }, { ...manifest(), stages: { s9: { outcome: 'not_run' } } });
    expect((await resultPromise).error).toContain('completion through s9');
  });

  it('honors pre-aborted requests without spawning', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await provider().callApi(prompt, undefined, { abortSignal: controller.signal });
    expect(result.error).toContain('abort');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['cancelled by user', null])('normalizes non-Error abort reason %s', async (reason) => {
    const controller = new AbortController();
    controller.abort(reason);
    expect(await provider().callApi(prompt, undefined, { abortSignal: controller.signal })).toEqual(
      { error: `VVAH: ${String(reason)}` },
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'abort'])(
    'waits for process exit before removing files on %s',
    async (kind) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const resultPromise = provider({ timeoutMs: 500 }).callApi(prompt, undefined, {
        abortSignal: controller.signal,
      });
      await started;
      if (kind === 'timeout') {
        vi.advanceTimersByTime(500);
      } else {
        controller.abort();
      }
      if (process.platform === 'win32') {
        expect(spawn).toHaveBeenCalledWith(
          'taskkill',
          ['/pid', '12345', '/T', '/F'],
          expect.objectContaining({ timeout: 2000, windowsHide: true }),
        );
      } else {
        expect(process.kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
      }
      await expect(access(cwd)).resolves.toBeUndefined();
      child.emit('close', null);
      expect((await resultPromise).error).toContain(kind === 'timeout' ? 'timed out' : 'aborted');
      await expect(access(cwd)).rejects.toThrow();
    },
  );

  it('uses independent workspaces for concurrent calls with the same prompt', async () => {
    const invocations: { child: EventEmitter; cwd: string }[] = [];
    let bothStarted: () => void;
    const ready = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    vi.mocked(spawn).mockImplementation(((
      _command: string,
      _args: string[],
      options: SpawnOptions,
    ) => {
      const process = new EventEmitter();
      invocations.push({ child: process, cwd: String(options.cwd) });
      if (invocations.length === 2) {
        bothStarted();
      }
      return process as unknown as ChildProcess;
    }) as typeof spawn);
    const api = provider();
    const results = Promise.all([api.callApi(prompt), api.callApi(prompt)]);
    await ready;
    expect(invocations[0].cwd).not.toBe(invocations[1].cwd);
    for (const invocation of invocations) {
      invocation.child.emit('close', 2);
    }
    await results;
    for (const invocation of invocations) {
      await expect(access(invocation.cwd)).rejects.toThrow();
    }
  });
});
