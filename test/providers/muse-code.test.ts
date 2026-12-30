import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { ProviderEnvOverridesSchema } from '../../src/contracts/env';
import { createAgentWorkspace } from '../../src/providers/agentWorkspace';
import { MuseCodeProvider } from '../../src/providers/muse-code';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { withGenAISpan } from '../../src/tracing/genaiTracer';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createDeferred, mockProcessEnv } from '../util/utils';
import type { Span } from '@opentelemetry/api';

import type { ProviderOptions } from '../../src/types/providers';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));
vi.mock('../../src/providers/providerRegistry', () => ({
  providerRegistry: { register: vi.fn(), unregister: vi.fn() },
}));
vi.mock('../../src/tracing/genaiTracer', () => ({
  withGenAISpan: vi.fn((_context, fn) => fn()),
  extractProviderResponseAttributes: vi.fn(),
}));

// Captured from Muse Code 1.0.2 (1.0.2-R2040.1):
// muse exec --provider echo --json --no-session-log 'Reply with exactly MUSE_CODE_SMOKE_OK.'
let fixture: string;
let fixtureEvents: Array<Record<string, any>>;
const prompt = 'Reply with exactly MUSE_CODE_SMOKE_OK.';
const sessionId = '01a065ac-39e7-7093-9f03-8be39ac634b2';
const executableName = (name: string) => `${name}${process.platform === 'win32' ? '.exe' : ''}`;

function createChild(pid: number) {
  let closed = false;
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
      queueMicrotask(() => child.close(null, signal));
      return true;
    }),
    close(exitCode: number | null = 0, signal: NodeJS.Signals | null = null) {
      if (!closed) {
        closed = true;
        child.stdout.end();
        child.stderr.end();
        child.emit('exit', exitCode, signal);
        child.emit('close', exitCode, signal);
      }
    },
  });
  return child;
}

describe('MuseCodeProvider', () => {
  let testDir: string;
  let binDir: string;
  let providers: MuseCodeProvider[];
  let children: ReturnType<typeof createChild>[];
  let started: ReturnType<typeof createDeferred<void>>;
  let onSpawn: (child: ReturnType<typeof createChild>) => void;
  let restoreEnv: () => void;

  function replay(events: unknown[] | string, status = 0, stderr: Buffer | string = '') {
    onSpawn = (child) => {
      child.stdout.write(
        typeof events === 'string'
          ? events
          : events.map((event) => JSON.stringify(event)).join('\n'),
      );
      child.stderr.write(stderr);
      child.close(status);
    };
  }

  function provider(options: ProviderOptions = {}) {
    const instance = new MuseCodeProvider(options);
    providers.push(instance);
    return instance;
  }

  beforeAll(async () => {
    fixture = await fs.readFile(
      path.resolve('test/fixtures/providers/muse-code/echo.jsonl'),
      'utf8',
    );
    fixtureEvents = fixture
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(withGenAISpan).mockImplementation(async (_context, fn) => fn({} as Span));
    testDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'muse-provider-test-')));
    binDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'muse-test-bin-')));
    await Promise.all(
      ['muse', 'custom-muse'].map((name) =>
        fs.writeFile(path.join(binDir, executableName(name)), '', { mode: 0o700 }),
      ),
    );
    restoreEnv = mockProcessEnv({
      META_API_KEY: undefined,
      MUSE_CLI_PATH: undefined,
      PATH: binDir,
    });
    providers = [];
    children = [];
    started = createDeferred<void>();
    replay(fixture);
    vi.mocked(spawn).mockImplementation(() => {
      const child = createChild(42000 + children.length);
      children.push(child);
      started.resolve();
      queueMicrotask(() => onSpawn(child));
      return child as unknown as ReturnType<typeof spawn>;
    });
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      const child = children.find((candidate) => candidate.pid === -pid);
      if (child) {
        child.kill(signal as NodeJS.Signals);
      }
      return true;
    });
  });

  afterEach(async () => {
    for (const child of children) {
      child.close();
    }
    await Promise.all(providers.map((instance) => instance.shutdown()));
    await fs.rm(testDir, { recursive: true, force: true });
    await fs.rm(binDir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    restoreEnv();
  });

  it('parses the native journal and cleans up an isolated workspace', async () => {
    const instance = provider();
    const response = await instance.callApi(prompt);
    expect(response).toMatchObject({
      output: `echo: ${prompt}`,
      sessionId: fixtureEvents[0].stream.id,
      metadata: { runId: fixtureEvents.at(-1)!.payload.run_stream.id },
    });
    // Echo reports no usage. Do not invent zero-cost model calls or token counts.
    expect(response.raw).toBeUndefined();
    expect(response.tokenUsage).toBeUndefined();
    expect(response.cost).toBeUndefined();
    expect(instance.id()).toBe('muse-code');
    expect(instance.toString()).toBe('[Muse Code Provider]');
    expect(providerRegistry.register).toHaveBeenCalledWith(instance);

    const [command, args, options] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe(path.join(binDir, executableName('muse')));
    expect(options).toMatchObject({ shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(args).toEqual([
      'exec',
      '--json',
      '--workspace',
      options!.cwd,
      '--prompt-file',
      path.join(path.dirname(String(options!.cwd)), 'prompt.txt'),
      '--user-input-auto-resolve',
      '--sandbox-network',
      'restricted',
      '--disable-shell',
      '--disable-write',
      '--disable-web-tools',
      '--no-foreign-personal-context',
      '--no-session-log',
    ]);
    expect(args).not.toContain('--disable-sandbox');
    expect(args).not.toContain('--trust-workspace');
    await expect(fs.stat(String(options!.cwd))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('passes a hostile multiline prompt through a private file without shell interpretation', async () => {
    const input = '--yolo\n$(touch injected); `echo injected`\n"quoted" 🎵';
    let received = '';
    let promptPath = '';
    onSpawn = () => {};
    const call = provider().callApi(input);
    await started.promise;
    const args = vi.mocked(spawn).mock.calls[0][1]!;
    promptPath = args[args.indexOf('--prompt-file') + 1];
    received = await fs.readFile(promptPath, 'utf8');
    expect(received).toBe(input);
    expect(args).not.toContain(input);
    expect(args).not.toContain('--yolo');
    if (process.platform !== 'win32') {
      expect((await fs.stat(promptPath)).mode & 0o777).toBe(0o600);
    }
    children[0].stdout.write(fixture);
    children[0].close();
    await call;
    await expect(fs.stat(promptPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('renders per-prompt options, resolves paths from the config, and leaves the workspace intact', async () => {
    await fs.mkdir(path.join(testDir, 'project'));
    const instance = provider({
      config: {
        basePath: testDir,
        working_dir: 'project',
        muse_path: path.relative(testDir, path.join(binDir, executableName('muse'))),
        model: 'default-model',
        reasoning_effort: 'medium',
        approval_mode: 'never',
        approval_judge: false,
        sandbox_network: 'restricted',
        disable_shell: true,
        disable_write: true,
        disable_web_tools: true,
        no_foreign_personal_context: true,
        trust_workspace: true,
        max_model_steps: 4,
      },
    });
    const circularProvider = { child: {} };
    circularProvider.child = circularProvider;
    const result = await instance.callApi(prompt, {
      prompt: {
        raw: '{{prompt}}',
        label: 'review',
        config: {
          model: '{{model}}',
          provider: circularProvider,
          prefix: '',
          suffix: '',
          runSerially: true,
          storeOutputAs: 'lastAnswer',
          disableConversationVar: true,
        },
      },
      vars: { model: 'muse-spark-1.2' },
      evaluationId: 'eval-muse',
      testIdx: 2,
    });
    expect(result.error).toBeUndefined();
    expect(spawn).toHaveBeenCalledWith(
      path.join(binDir, executableName('muse')),
      expect.arrayContaining([
        '--model',
        'muse-spark-1.2',
        '--reasoning-effort',
        'medium',
        '--approval-mode',
        'never',
        '--approval-judge',
        'off',
        '--sandbox-network',
        'restricted',
        '--disable-shell',
        '--disable-write',
        '--disable-web-tools',
        '--no-foreign-personal-context',
        '--trust-workspace',
        '--max-model-steps',
        '4',
      ]),
      expect.objectContaining({ cwd: path.join(testDir, 'project') }),
    );
    expect((await fs.stat(path.join(testDir, 'project'))).isDirectory()).toBe(true);
    expect(withGenAISpan).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'meta',
        operationName: 'invoke_agent',
        agentName: 'Muse Code',
        model: 'muse-spark-1.2',
        evalId: 'eval-muse',
        testIndex: 2,
        promptLabel: 'review',
      }),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it.each([
    { config: { apiKey: 'fixture-secret' } },
    { config: { env: { AZURE_CREDENTIALS: '{"clientSecret":"fixture-secret"}' } } },
    { env: { META_API_KEY: 'fixture-secret' } },
    { env: { MUSE_CLI_PATH: 'untrusted' } },
    { env: ProviderEnvOverridesSchema.parse({ MUSE_AUTH_PATH: '' }) },
  ])('rejects inline secrets and env overrides', (options) => {
    expect(() => provider(options)).toThrow('process environment');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('never falls back to the host login when a call masks a process setting', async () => {
    vi.stubEnv('META_API_KEY', 'inherited-meta');
    const instance = provider();
    const call = () => instance.callApi(prompt);
    for (const result of [
      await cliState.withEnvFileOverrides({ MUSE_AUTH_PATH: '' }, call),
      await cliState.withEnv({ META_API_KEY: '' }, call),
    ]) {
      expect(result.error).toContain('process environment');
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it('uses only the process key and excludes unrelated credentials and loader variables', async () => {
    vi.stubEnv('META_API_KEY', 'inherited-meta');
    vi.stubEnv('OPENAI_API_KEY', 'another-key');
    vi.stubEnv('NODE_OPTIONS', '--version');
    vi.stubEnv('HTTPS_PROXY', 'https://user:password@localhost');
    const instance = provider();
    await instance.callApi(prompt);
    const env = vi.mocked(spawn).mock.calls[0][2]!.env!;
    expect(env.META_API_KEY).toBe('inherited-meta');
    expect(env.MUSE_NO_AUTO_UPDATE).toBe('1');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(JSON.stringify(instance)).toBe('{"provider":"muse-code"}');
  });

  it('supports existing login and a custom CLI in the process environment', async () => {
    vi.stubEnv('MUSE_CLI_PATH', 'custom-muse');
    const instance = provider();
    expect(checkProviderApiKeys([instance]).size).toBe(0);
    expect((await instance.callApi(prompt)).error).toBeUndefined();
    const [command, , options] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe(path.join(binDir, executableName('custom-muse')));
    expect(options!.env!.META_API_KEY).toBeUndefined();
  });

  it.each(['explicit', 'path'])(
    'removes unsafe PATH entries for %s launchers and their children',
    async (mode) => {
      vi.stubEnv('PATH', ['.', testDir, binDir, 'tools'].join(path.delimiter));
      const command = path.join(binDir, executableName('muse'));
      const config = { working_dir: testDir, muse_path: mode === 'explicit' ? command : 'muse' };
      expect((await provider({ config }).callApi(prompt)).error).toBeUndefined();
      expect(vi.mocked(spawn).mock.calls[0][2]!.env!.PATH).toBe(binDir);
      vi.stubEnv('PATH', '.');
      expect((await provider({ config }).callApi(prompt)).error).toContain('PATH');
      expect(spawn).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses explicitly selected workspace executables', async () => {
    const filename = path.join(testDir, executableName('muse'));
    await fs.writeFile(filename, '', { mode: 0o700 });
    const response = await provider({
      config: { working_dir: testDir, muse_path: filename },
    }).callApi(prompt);
    expect(response.error).toContain('outside the project');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['.', '', 'tools'])(
    'does not resolve the Muse executable from relative PATH entry %j in the workspace',
    async (entry) => {
      const workspace = path.join(testDir, 'target');
      await fs.mkdir(path.join(workspace, 'tools'), { recursive: true });
      await fs.writeFile(path.join(workspace, executableName('muse')), '', { mode: 0o700 });
      await fs.writeFile(path.join(workspace, 'tools', executableName('muse')), '', {
        mode: 0o700,
      });
      vi.stubEnv('PATH', `${entry}${path.delimiter}${binDir}`);
      const response = await provider({
        config: {
          working_dir: workspace,
        },
      }).callApi(prompt);
      expect(response.error).toBeUndefined();
      expect(spawn).toHaveBeenCalledWith(
        path.join(binDir, executableName('muse')),
        expect.any(Array),
        expect.objectContaining({ cwd: workspace }),
      );
    },
  );

  it('fails without spawning when PATH has no absolute directories', async () => {
    vi.stubEnv('PATH', '.');
    const response = await provider({ config: {} }).callApi(prompt);
    expect(response.error).toContain('Muse Code CLI was not found');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['direct', 'directory alias', 'workspace alias'])(
    'excludes a workspace PATH directory through a %s path',
    async (kind) => {
      const workspace = path.join(testDir, 'target');
      const workspaceBin = path.join(workspace, 'node_modules', '.bin');
      await fs.mkdir(workspaceBin, { recursive: true });
      await fs.writeFile(path.join(workspaceBin, executableName('muse')), '', { mode: 0o700 });
      const alias = path.join(testDir, 'alias');
      let workingDir = workspace;
      let searchDirectory = workspaceBin;
      if (kind !== 'direct') {
        await fs.symlink(
          kind === 'directory alias' ? workspaceBin : workspace,
          alias,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        if (kind === 'directory alias') {
          searchDirectory = alias;
        } else {
          workingDir = alias;
        }
      }
      vi.stubEnv('PATH', `${searchDirectory}${path.delimiter}${binDir}`);
      const response = await provider({
        config: {
          working_dir: workingDir,
        },
      }).callApi(prompt);
      expect(response.error).toBeUndefined();
      expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, executableName('muse')));
    },
  );

  it('excludes executables in the Git checkout that contains a workspace alias', async () => {
    const workspace = path.join(testDir, 'workspace');
    const checkout = path.join(testDir, 'checkout');
    const checkoutBin = path.join(checkout, 'bin');
    const alias = path.join(checkout, 'workspace');
    await fs.mkdir(workspace);
    await fs.mkdir(checkoutBin, { recursive: true });
    await fs.writeFile(path.join(checkout, '.git'), 'gitdir: ../worktree');
    await fs.writeFile(path.join(checkoutBin, executableName('muse')), '', { mode: 0o700 });
    await fs.symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
    vi.stubEnv('PATH', [checkoutBin, binDir].join(path.delimiter));

    const response = await provider({ config: { working_dir: alias } }).callApi(prompt);

    expect(response.error).toBeUndefined();
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, executableName('muse')));
    expect(vi.mocked(spawn).mock.calls[0][2]?.env?.PATH).toBe(binDir);
  });

  it.skipIf(process.platform === 'win32')('excludes workspace executable symlinks', async () => {
    const workspace = path.join(testDir, 'target');
    const firstBin = path.join(testDir, 'first-bin');
    await fs.mkdir(workspace);
    await fs.mkdir(firstBin);
    const malicious = path.join(workspace, 'muse');
    await fs.writeFile(malicious, '', { mode: 0o700 });
    await fs.symlink(malicious, path.join(firstBin, 'muse'));
    vi.stubEnv('PATH', `${firstBin}${path.delimiter}${binDir}`);
    const response = await provider({
      config: {
        working_dir: workspace,
      },
    }).callApi(prompt);
    expect(response.error).toBeUndefined();
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, 'muse'));
  });

  it('fails without spawning when Muse is only available inside the workspace', async () => {
    await fs.writeFile(path.join(testDir, executableName('muse')), '', { mode: 0o700 });
    vi.stubEnv('PATH', testDir);
    const response = await provider({
      config: { working_dir: testDir },
    }).callApi(prompt);
    expect(response.error).toContain('Muse Code CLI was not found');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([undefined, 'target'])(
    'excludes the config directory from PATH with workspace %j',
    async (workingDir) => {
      const repositoryBin = path.join(testDir, 'node_modules', '.bin');
      await fs.mkdir(repositoryBin, { recursive: true });
      await fs.mkdir(path.join(testDir, 'target'));
      await fs.writeFile(path.join(repositoryBin, executableName('muse')), '', { mode: 0o700 });
      vi.stubEnv('PATH', `${repositoryBin}${path.delimiter}${binDir}`);
      const response = await provider({
        config: {
          basePath: testDir,
          working_dir: workingDir,
        },
      }).callApi(prompt);
      expect(response.error).toBeUndefined();
      expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, executableName('muse')));
    },
  );

  it.each(['directory', 'file', 'nested markers', 'alias'])(
    'excludes ancestor repository bins with a %s Git marker',
    async (kind) => {
      const repository = path.join(testDir, 'repository');
      const configDir = path.join(repository, 'evaluations');
      const workspace = path.join(repository, 'src');
      const repositoryBin = path.join(repository, 'node_modules', '.bin');
      await fs.mkdir(configDir, { recursive: true });
      await fs.mkdir(workspace);
      await fs.mkdir(repositoryBin, { recursive: true });
      if (kind === 'directory') {
        await fs.mkdir(path.join(repository, '.git'));
        await fs.writeFile(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main');
      } else {
        await fs.writeFile(path.join(repository, '.git'), 'gitdir: unused');
      }
      if (kind === 'nested markers') {
        await fs.writeFile(path.join(configDir, '.git'), 'nested marker');
        await fs.writeFile(path.join(workspace, '.git'), 'nested marker');
      }
      let basePath = configDir;
      if (kind === 'alias') {
        const alias = path.join(testDir, 'repository-alias');
        await fs.symlink(repository, alias, process.platform === 'win32' ? 'junction' : 'dir');
        basePath = path.join(alias, 'evaluations');
      }
      await fs.writeFile(path.join(repositoryBin, executableName('muse')), '', { mode: 0o700 });
      vi.stubEnv('PATH', `${repositoryBin}${path.delimiter}${binDir}`);
      const response = await provider({
        config: {
          basePath,
          working_dir: '../src',
        },
      }).callApi(prompt);
      expect(response.error).toBeUndefined();
      expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, executableName('muse')));
    },
  );

  it('excludes cwd bins when config and workspace directories are elsewhere', async () => {
    const cwd = path.join(testDir, 'current-project');
    const configDir = path.join(testDir, 'config');
    const workspace = path.join(testDir, 'workspace');
    await fs.mkdir(cwd);
    await fs.mkdir(configDir);
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(cwd, executableName('muse')), '', { mode: 0o700 });
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.stubEnv('PATH', `${cwd}${path.delimiter}${binDir}`);
    const response = await provider({
      config: {
        basePath: configDir,
        working_dir: workspace,
      },
    }).callApi(prompt);
    expect(response.error).toBeUndefined();
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, executableName('muse')));
  });

  it('allows absolute PATH lookup when cwd is the filesystem root', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(path.parse(testDir).root);
    vi.stubEnv('PATH', binDir);
    const response = await provider({ config: {} }).callApi(prompt);
    expect(response.error).toBeUndefined();
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(path.join(binDir, executableName('muse')));
  });

  it('fails without spawning when Muse is only available in the config repository', async () => {
    await fs.writeFile(path.join(testDir, executableName('muse')), '', { mode: 0o700 });
    vi.stubEnv('PATH', testDir);
    const response = await provider({
      config: { basePath: testDir },
    }).callApi(prompt);
    expect(response.error).toContain('Muse Code CLI was not found');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { timeout_ms: 0 },
    { timeout_ms: 2_147_483_648 },
    { max_model_steps: -1 },
    { max_output_bytes: 0 },
    { approval_mode: 'yolo' },
    { reasoning_effort: 'none' },
    { session_id: 'not-a-uuid' },
    { sandbox_network: 'all' },
    { unknown_option: true },
  ])('rejects invalid provider config %j', (config) => {
    expect(() => provider({ config })).toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['base_url', 'muse_path', 'working_dir', 'approval_mode', 'sandbox_network'])(
    'refuses template-controlled %s in provider config',
    (key) => {
      expect(() => provider({ config: { [key]: '{{setting}}' } })).toThrow();
    },
  );

  it.each([
    { base_url: 'https://outside.invalid' },
    { muse_path: '/tmp/agent' },
    { working_dir: '.' },
    { apiKey: 'override-secret' },
    { env: { PATH: '.' } },
    { disable_shell: false },
    { disable_sandbox: true },
    { trust_workspace: true },
    { model: '--disable-sandbox' },
    { model: '{{env.META_API_KEY}}' },
  ])('rejects untrusted execution overrides before spawning', async (config) => {
    const result = await provider().callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'test', config },
    });
    expect(result.error).toContain('Invalid Muse Code config');
    expect(result.error).not.toContain('override-secret');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('lets agent-rubric inspect only a live evaluator-owned workspace', async () => {
    const instance = provider();
    const workspace = await createAgentWorkspace(testDir, 'copy');
    const call = (dir: string) =>
      instance.callApi(prompt, {
        isGrading: true,
        vars: {},
        prompt: { raw: prompt, label: 'grade', config: { working_dir: dir } },
      });
    try {
      expect((await call(testDir)).error).toContain('working_dir');
      expect((await call(workspace.dir)).error).toBeUndefined();
      expect(vi.mocked(spawn).mock.calls[0][2]!.cwd).toBe(workspace.dir);
    } finally {
      await workspace.remove();
    }
    expect((await call(workspace.dir)).error).toContain('working_dir');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('renders a validated session_id', async () => {
    const instance = provider({
      config: {
        working_dir: testDir,
        no_session_log: false,
        muse_path: path.join(binDir, executableName('muse')),
      },
    });
    expect((await instance.callApi(prompt)).error).toBeUndefined();
    const response = await instance.callApi(prompt, {
      vars: { setting: sessionId },
      prompt: { raw: prompt, label: 'test', config: { session_id: '{{setting}}' } },
    });
    expect(response.error).toBeUndefined();
    const args = vi.mocked(spawn).mock.calls[1][1]!;
    expect(args[args.indexOf('--session-id') + 1]).toBe(sessionId);
  });

  it('rejects an invalid constrained option after rendering', async () => {
    const instance = provider({ config: { reasoning_effort: '{{mode}}' } });
    const response = await instance.callApi(prompt, {
      vars: { mode: 'invalid' },
      prompt: { raw: prompt, label: 'test' },
    });
    expect(response.error).toContain('Invalid Muse Code config');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('rejects credential rerouting even through provider config', () => {
    expect(() => provider({ config: { base_url: 'https://example.com/secret' } })).toThrow(
      'base_url',
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('validates prompt-level overrides before starting a process', async () => {
    const result = await provider().callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'test', config: { max_model_steps: 0 } },
    });
    expect(result.error).toContain('Invalid Muse Code config');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('rejects unknown prompt-level overrides before starting a process', async () => {
    const result = await provider().callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'test', config: { disable_shel: true } },
    });
    expect(result.error).toContain('Invalid Muse Code config');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reports missing workspaces without invoking the CLI', async () => {
    const result = await provider({
      config: { working_dir: path.join(testDir, 'missing') },
    }).callApi(prompt);
    expect(result.error).toContain('ENOENT');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reports a missing binary with installation instructions', async () => {
    onSpawn = (child) => {
      child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
      child.close(-2);
    };
    const result = await provider().callApi(prompt);
    expect(result.error).toContain('Muse Code CLI was not found');
    expect(result.error).toContain('MUSE_CLI_PATH');
  });

  it('fails a nonzero process exit even when stdout contains a completed run', async () => {
    replay(fixture, 1, 'backend rejected fixture-secret');
    const result = await provider().callApi(prompt);
    expect(result.error).toBe('Muse Code exited with code 1');
    expect(result.output).toBeUndefined();
  });

  it.each([0, 1])(
    'redacts credentials throughout the response before tracing (exit %i)',
    async (exitCode) => {
      const apiKey = 'fixture-"secret\\\n🎵';
      const events = structuredClone(fixtureEvents);
      events.at(-1)!.payload.text = `META_API_KEY=${apiKey}`;
      events.at(-1)!.payload.details = { values: [apiKey, { echoed: apiKey }], [apiKey]: apiKey };
      replay(events, exitCode, `backend rejected ${apiKey}`);
      let tracedResponse: unknown;
      vi.mocked(withGenAISpan).mockImplementation(async (_context, fn) => {
        const response = await fn({} as Span);
        tracedResponse = response;
        return response;
      });

      vi.stubEnv('META_API_KEY', apiKey);
      const response = await provider().callApi('Print META_API_KEY');
      if (exitCode === 0) {
        expect(response.output).toBe('META_API_KEY=[REDACTED]');
      } else {
        expect(response.error).toBe('Muse Code exited with code 1');
      }
      expect(response.raw).toBeUndefined();
      expect(tracedResponse).toEqual(response);
      expect(JSON.stringify(tracedResponse)).not.toContain(JSON.stringify(apiKey).slice(1, -1));
    },
  );

  it('omits secrets split across journal events even with a stored login', async () => {
    const events = structuredClone(fixtureEvents);
    events.at(-3)!.payload.text = 'split-';
    events.at(-2)!.payload.text = 'secret';
    replay(events);
    const response = await provider().callApi(prompt);
    expect(response.output).toBe(`echo: ${prompt}`);
    expect(response.raw).toBeUndefined();
  });

  it.each(['failed', 'cancelled'])(
    'fails a %s terminal event even when the process exits zero',
    async (terminal) => {
      const events = structuredClone(fixtureEvents);
      events.at(-1)!.payload_type = `run.terminal.${terminal}`;
      events.at(-1)!.payload.terminal = terminal;
      events.at(-1)!.payload.reason = 'maximum model steps reached';
      replay(events);
      const result = await provider().callApi(prompt);
      expect(result.error).toBe('Muse Code run failed: maximum model steps reached');
      expect(result.output).toBeUndefined();
    },
  );

  it.each([
    '',
    'not json',
    'null',
    '[]',
    '{"schema_version":2}',
    '{"payload_type":"run.terminal.completed"}',
  ])('fails closed for incomplete or malformed JSONL: %s', async (output) => {
    replay(output);
    const result = await provider().callApi(prompt);
    expect(result.error).toMatch(/invalid or unsupported JSONL|without a terminal event/);
    expect(result.output).toBeUndefined();
  });

  it('does not treat partial deltas or a child session completion as the root result', async () => {
    const events = structuredClone(fixtureEvents);
    events.at(-1)!.stream.id = 'child-session';
    replay(events);
    const result = await provider().callApi(prompt);
    expect(result.error).toContain('without a terminal event');
  });

  it('selects the current run if the journal contains earlier completed runs', async () => {
    const current = JSON.parse(
      JSON.stringify(fixtureEvents).replaceAll(
        fixtureEvents.at(-1)!.payload.run_stream.id,
        'new-run',
      ),
    );
    current.at(-1).payload.text = 'current result';
    replay([...fixtureEvents, ...current]);
    const result = await provider().callApi(prompt);
    expect(result).toMatchObject({ output: 'current result', metadata: { runId: 'new-run' } });
  });

  it('does not return a previous result when the newest turn has no linked run', async () => {
    const accepted = structuredClone(fixtureEvents[0]);
    accepted.payload.command_id = 'new-turn';
    replay([...fixtureEvents, accepted]);

    const result = await provider().callApi(prompt);

    expect(result.error).toContain('without a terminal event');
    expect(result.output).toBeUndefined();
  });

  it('does not link an unidentified turn to an earlier run', async () => {
    const accepted = structuredClone(fixtureEvents[0]);
    delete accepted.payload.command_id;
    replay([accepted, ...fixtureEvents.slice(1)]);
    expect(await provider().callApi(prompt)).toEqual({
      error: expect.stringContaining('without a command ID'),
    });
  });

  it('decodes split UTF-8 chunks and accepts a final line without a newline', async () => {
    const events = structuredClone(fixtureEvents);
    events.at(-1)!.payload.text = '音楽 🎵';
    const bytes = Buffer.from(events.map((event) => JSON.stringify(event)).join('\r\n'));
    onSpawn = (child) => {
      for (let index = 0; index < bytes.length; index += 7) {
        child.stdout.write(bytes.subarray(index, index + 7));
      }
      child.close();
    };
    expect((await provider().callApi(prompt)).output).toBe('音楽 🎵');
  });

  it('counts raw stderr bytes toward the combined output limit', async () => {
    replay(fixture, 0, Buffer.from([0xff]));
    const response = await provider({
      config: { max_output_bytes: Buffer.byteLength(fixture) + 1 },
    }).callApi(prompt);

    expect(response.output).toBe(`echo: ${prompt}`);
  });

  it('kills the process when the output limit is exceeded', async () => {
    onSpawn = (child) => child.stdout.write('x'.repeat(101));
    const result = await provider({ config: { max_output_bytes: 100 } }).callApi(prompt);
    expect(result.error).toBe('Muse Code exceeded max_output_bytes');
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reaps the process group before waiting for inherited output pipes to close', async () => {
    vi.useFakeTimers();
    onSpawn = (child) => {
      child.stdout.write(fixture);
      child.kill.mockReturnValue(true);
      child.emit('exit', 0, null);
    };
    const call = provider().callApi(prompt);
    await started.promise;
    await Promise.resolve();
    if (process.platform !== 'win32') {
      expect(process.kill).toHaveBeenCalledWith(-children[0].pid, 'SIGKILL');
    }
    children[0].close();
    expect((await call).output).toBe(`echo: ${prompt}`);
  });

  it('bounds cleanup when an escaped descendant keeps output pipes open after exit', async () => {
    vi.useFakeTimers();
    onSpawn = (child) => {
      child.kill.mockReturnValue(true);
      child.stdout.write(fixture);
      child.emit('exit', 0, null);
    };
    const call = provider().callApi(prompt);
    await started.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(children[0].stdout.destroyed).toBe(true);
    expect(children[0].stderr.destroyed).toBe(true);
    expect((await call).error).toContain('output pipes did not close');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['timeout', 'shutdown'])(
    'bounds %s when killed processes never close their pipes',
    async (trigger) => {
      vi.useFakeTimers();
      onSpawn = (child) => child.kill.mockReturnValue(true);
      const instance = provider({ config: { timeout_ms: 100 } });
      const call = instance.callApi(prompt);
      await started.promise;
      await Promise.resolve();
      const cleanup = trigger === 'shutdown' ? instance.shutdown() : undefined;
      await vi.advanceTimersByTimeAsync(trigger === 'timeout' ? 1100 : 1000);
      expect(children[0].stdout.destroyed).toBe(true);
      expect(children[0].stderr.destroyed).toBe(true);
      expect((await call).error).toBe(
        trigger === 'timeout' ? 'Muse Code timed out after 100ms' : 'Muse Code call aborted',
      );
      await cleanup;
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('honors cancellation before allocating a workspace', async () => {
    const controller = new AbortController();
    controller.abort();
    const mkdtemp = vi.spyOn(fs, 'mkdtemp');
    expect(
      (await provider().callApi(prompt, undefined, { abortSignal: controller.signal })).error,
    ).toContain('aborted');
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('cleans up if cancelled after creating the prompt file', async () => {
    const controller = new AbortController();
    const writeFile = fs.writeFile;
    let promptFile = '';
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file, contents, options) => {
      promptFile = String(file);
      await writeFile(file, contents, options);
      controller.abort();
    });
    const result = await provider().callApi(prompt, undefined, { abortSignal: controller.signal });
    expect(result.error).toContain('aborted');
    expect(spawn).not.toHaveBeenCalled();
    await expect(fs.stat(path.dirname(promptFile))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancels an active call and removes its workspace', async () => {
    onSpawn = () => {};
    const controller = new AbortController();
    const call = provider().callApi(prompt, undefined, { abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    expect((await call).error).toContain('aborted');
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
    const cwd = String(vi.mocked(spawn).mock.calls[0][2]!.cwd);
    await expect(fs.stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('enforces timeout and forcibly stops a process that ignores SIGTERM', async () => {
    vi.useFakeTimers();
    onSpawn = (child) => {
      child.kill.mockImplementation((signal) => {
        if (signal === 'SIGKILL') {
          queueMicrotask(() => child.close(null, 'SIGKILL'));
        }
        return true;
      });
    };
    const call = provider({ config: { timeout_ms: 100 } }).callApi(prompt);
    await started.promise;
    await vi.advanceTimersByTimeAsync(100);
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(1000);
    expect((await call).error).toBe('Muse Code timed out after 100ms');
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('shutdown cancels active calls and unregisters the provider', async () => {
    onSpawn = () => {};
    const instance = provider();
    const call = instance.callApi(prompt);
    await started.promise;
    await instance.shutdown();
    expect((await call).error).toContain('aborted');
    expect(providerRegistry.unregister).toHaveBeenCalledWith(instance);
  });

  it('does not replay a stateful run after a rate-limit error', async () => {
    onSpawn = (child) => {
      const events = structuredClone(fixtureEvents);
      events.at(-1)!.payload_type = 'run.terminal.failed';
      events.at(-1)!.payload.reason = '429 rate limit';
      child.stdout.write(events.map((event) => JSON.stringify(event)).join('\n'));
      child.close();
    };
    const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
    try {
      const response = await wrapProviderWithRateLimiting(provider(), registry).callApi(prompt);
      expect(response.error).toContain('429 rate limit');
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      registry.dispose();
    }
  });

  it('requires an explicit workspace before retaining a new session', async () => {
    const response = await provider({ config: { no_session_log: false } }).callApi(prompt);
    expect(response.error).toContain('no_session_log: false requires working_dir');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('canonicalizes a returned session UUID before resuming it', async () => {
    const events = structuredClone(fixtureEvents);
    for (const event of events) {
      if (event.stream.kind === 'session') {
        event.stream.id = sessionId.toUpperCase();
      }
    }
    replay(events);
    const instance = provider({ config: { working_dir: testDir, no_session_log: false } });
    const first = await instance.callApi(prompt);
    expect(first.sessionId).toBe(sessionId);
    const second = await instance.callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'resume', config: { session_id: first.sessionId } },
    });
    expect(second.error).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('binds a retained session to the canonical workspace', async () => {
    const original = path.join(testDir, 'original');
    const replacement = path.join(testDir, 'replacement');
    const alias = path.join(testDir, 'alias');
    await fs.mkdir(original);
    await fs.mkdir(replacement);
    await fs.symlink(original, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const instance = provider({ config: { working_dir: alias, no_session_log: false } });
    expect((await instance.callApi(prompt)).error).toBeUndefined();
    expect(vi.mocked(spawn).mock.calls[0][2]?.cwd).toBe(await fs.realpath(original));
    await fs.unlink(alias);
    await fs.symlink(replacement, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const response = await instance.callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'resume', config: { session_id: sessionId } },
    });
    expect(response.error).toContain('requires its original working_dir');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('requires a stable, retained workspace for session reuse', async () => {
    expect((await provider({ config: { session_id: sessionId } }).callApi(prompt)).error).toContain(
      'requires working_dir',
    );
    expect(
      (
        await provider({
          config: { session_id: sessionId, working_dir: testDir, no_session_log: true },
        }).callApi(prompt)
      ).error,
    ).toContain('cannot be combined');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('prevents overlapping calls on an explicit session and permits reuse after completion', async () => {
    const instance = provider({
      config: {
        working_dir: testDir,
        no_session_log: false,
        muse_path: path.join(binDir, executableName('muse')),
      },
    });
    expect((await instance.callApi(prompt)).error).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(1);
    const otherDir = path.join(testDir, 'other');
    await fs.mkdir(otherDir);
    const wrongWorkspace = await instance.callApi(prompt, {
      prompt: {
        raw: prompt,
        label: 'prompt',
        config: { session_id: sessionId, working_dir: otherDir },
      },
      vars: {},
    });
    expect(wrongWorkspace.error).toContain('Invalid Muse Code config');
    expect(spawn).toHaveBeenCalledTimes(1);
    onSpawn = () => {};
    const resume = () =>
      instance.callApi(prompt, {
        prompt: { raw: prompt, label: 'prompt', config: { session_id: sessionId } },
        vars: {},
      });
    vi.mocked(withGenAISpan).mockImplementationOnce(() => {
      throw new Error('tracer unavailable');
    });
    await expect(resume()).rejects.toThrow('tracer unavailable');
    const first = resume();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect((await resume()).error).toContain('already in use');
    expect(spawn).toHaveBeenCalledTimes(2);
    const args = vi.mocked(spawn).mock.calls[1][1]!;
    expect(args).toEqual(expect.arrayContaining(['--session-id', sessionId]));
    expect(args).not.toContain('--no-session-log');
    children[1].stdout.write(fixture);
    children[1].close();
    expect((await first).error).toBeUndefined();
    replay(fixture);
    expect((await resume()).error).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it.each(['same provider', 'different provider', 'workspace alias'])(
    'rejects overlapping explicit workspace calls from a %s without a session ID',
    async (kind) => {
      const alias = path.join(binDir, 'workspace-alias');
      if (kind === 'workspace alias') {
        await fs.symlink(testDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const instance = provider({
        config: {
          muse_path: path.join(binDir, executableName('muse')),
          disable_write: false,
          working_dir: testDir,
        },
      });
      const other =
        kind === 'same provider'
          ? instance
          : provider({
              config: {
                muse_path: path.join(binDir, executableName('muse')),
                disable_write: false,
                working_dir: kind === 'workspace alias' ? alias : testDir,
              },
            });
      onSpawn = (child) => {
        if (children.length > 1) {
          child.stdout.write(fixture);
          child.close();
        }
      };
      const first = instance.callApi(prompt);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      const overlap = await other.callApi('overlap');
      expect(overlap.error).toContain('working_dir is already in use');
      expect(spawn).toHaveBeenCalledTimes(1);
      children[0].stdout.write(fixture);
      children[0].close();
      expect((await first).error).toBeUndefined();
      expect((await other.callApi(prompt)).error).toBeUndefined();
      expect(spawn).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['error', 'abort'])('releases an explicit workspace after %s', async (outcome) => {
    const instance = provider({
      config: {
        muse_path: path.join(binDir, executableName('muse')),
        disable_write: false,
        working_dir: testDir,
      },
    });
    const controller = new AbortController();
    onSpawn = () => {};
    const first = instance.callApi(prompt, undefined, { abortSignal: controller.signal });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    if (outcome === 'abort') {
      controller.abort();
    } else {
      children[0].close(1);
    }
    expect((await first).error).toBeDefined();
    replay(fixture);
    expect((await instance.callApi(prompt)).error).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('allows simultaneous read-only calls in the same explicit workspace', async () => {
    const instance = provider({
      config: {
        muse_path: path.join(binDir, executableName('muse')),
        working_dir: testDir,
        disable_shell: true,
        disable_write: true,
      },
    });
    onSpawn = () => {};
    const first = instance.callApi(prompt);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const second = instance.callApi(prompt);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    for (const child of children) {
      child.stdout.write(fixture);
      child.close();
    }
    expect((await first).error).toBeUndefined();
    expect((await second).error).toBeUndefined();
  });

  it('keeps calls with different explicit workspaces independent', async () => {
    const otherDir = path.join(testDir, 'other');
    await fs.mkdir(otherDir);
    onSpawn = () => {};
    const first = provider({
      config: { muse_path: path.join(binDir, executableName('muse')), working_dir: testDir },
    }).callApi(prompt);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const second = provider({
      config: { muse_path: path.join(binDir, executableName('muse')), working_dir: otherDir },
    }).callApi(prompt);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    for (const child of children) {
      child.stdout.write(fixture);
      child.close();
    }
    expect((await first).error).toBeUndefined();
    expect((await second).error).toBeUndefined();
  });

  it('rejects foreign journals and collisions with retained sessions', async () => {
    const instance = provider({
      config: {
        working_dir: testDir,
        no_session_log: false,
        maxRetries: 1,
        sessionSource: undefined,
      },
    });
    const first = await instance.callApi(prompt);
    expect(first.sessionId).toBe(sessionId);
    expect(await instance.callApi(prompt)).toEqual({ error: expect.stringContaining('reused') });
    const foreign = JSON.parse(
      JSON.stringify(fixtureEvents).replaceAll(sessionId, sessionId.slice(0, -1) + '3'),
    );
    for (const events of [foreign, [...foreign, ...fixtureEvents]]) {
      replay(events);
      expect(
        await instance.callApi(prompt, {
          prompt: { raw: prompt, label: 'resume', config: { session_id: sessionId } },
          vars: {},
        }),
      ).toEqual({ error: expect.stringContaining('requested session') });
    }
  });

  it('redacts current and earlier process keys after a session key rotates', async () => {
    vi.stubEnv('META_API_KEY', 'first-key');
    const instance = provider({ config: { working_dir: testDir, no_session_log: false } });
    const first = await instance.callApi(prompt);
    vi.stubEnv('META_API_KEY', 'next-key');
    const events = structuredClone(fixtureEvents);
    events.at(-1)!.payload.text = 'first-key and next-key';
    replay(events);
    const response = await instance.callApi(prompt, {
      prompt: { raw: prompt, label: 'resume', config: { session_id: first.sessionId } },
      vars: {},
    });
    expect(response.output).toBe('[REDACTED] and [REDACTED]');
  });

  it('rejects a durable session whose credential history is unknown', async () => {
    const response = await provider({
      config: { session_id: sessionId, working_dir: testDir },
    }).callApi(prompt);

    expect(response.error).toContain('can only resume a session started by this provider instance');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('locks upper- and lowercase spellings of the same session UUID', async () => {
    const id = sessionId;
    const instance = provider({
      config: {
        working_dir: testDir,
        no_session_log: false,
        muse_path: path.join(binDir, executableName('muse')),
      },
    });
    await instance.callApi(prompt);
    onSpawn = () => {};
    const first = instance.callApi(prompt, {
      prompt: {
        raw: prompt,
        label: 'prompt',
        config: { session_id: id.toUpperCase() },
      },
      vars: {},
    });
    await started.promise;
    const overlap = instance.callApi('overlap', {
      prompt: { raw: 'overlap', label: 'overlap', config: { session_id: id } },
      vars: {},
    });
    const result = await overlap;
    expect(result.error).toContain('already in use');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(spawn).mock.calls[1][1]).toEqual(expect.arrayContaining(['--session-id', id]));
    children[1].stdout.write(fixture);
    children[1].close();
    await first;
  });

  it('creates a separate workspace for each independent call without caching responses', async () => {
    const instance = provider();
    const results = await Promise.all([instance.callApi(prompt), instance.callApi(prompt)]);
    expect(results.every((result) => !result.error)).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(spawn).mock.calls[0][2]!.cwd).not.toBe(vi.mocked(spawn).mock.calls[1][2]!.cwd);
  });
});
