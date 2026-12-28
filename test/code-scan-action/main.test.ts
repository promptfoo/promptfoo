import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Command } from 'commander';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { generateConfigFile } from '../../code-scan-action/src/config';
import { version as pinnedVersion } from '../../package.json';
import { codeScansCommand } from '../../src/codeScan';
import { loadConfig } from '../../src/codeScan/config/loader';
import { executeScan } from '../../src/codeScan/scanner';
import { mockProcessEnv } from '../util/utils';

import type { scanResponseToSarif } from '../../src/codeScan/util/sarif';
import type { ScanResponse } from '../../src/types/codeScan';

const { core, exec, github, pulls, issues, cleanup } = vi.hoisted(() => {
  const pulls = { get: vi.fn(), listFiles: vi.fn(), createReview: vi.fn() };
  const issues = { createComment: vi.fn() };
  return {
    pulls,
    issues,
    github: {
      context: {
        eventName: '',
        repo: { owner: 'owner', repo: 'repo' },
        payload: {} as Record<string, unknown>,
      },
      getOctokit: (token: string) => {
        if (token !== 'token') {
          throw new Error('Invalid GitHub credential');
        }
        return { rest: { pulls, issues } };
      },
    },
    core: {
      getInput: vi.fn(),
      getBooleanInput: vi.fn(),
      getIDToken: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
      setOutput: vi.fn(),
      setFailed: vi.fn(),
    },
    exec: { exec: vi.fn() },
    cleanup: { blocked: false },
  };
});

vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));
vi.mock('../../src/codeScan/scanner', () => ({ executeScan: vi.fn() }));

// The action installs its dependencies separately from the root suite.
vi.mock('@actions/core', () => core);
vi.mock('../../code-scan-action/node_modules/@actions/core/lib/core.js', () => core);
vi.mock('@actions/exec', () => exec);
vi.mock('../../code-scan-action/node_modules/@actions/exec/lib/exec.js', () => exec);
vi.mock('@actions/github', () => github);
vi.mock('../../code-scan-action/node_modules/@actions/github/lib/github.js', () => github);
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (cleanup.blocked) {
        throw new Error('directory busy');
      }
      actual.rmSync(...args);
    },
  };
});

const originalPath = process.env.PATH;
const originalNode = process.execPath;
const manifest = load(
  fs.readFileSync(path.join(__dirname, '../../code-scan-action/action.yml'), 'utf8'),
) as {
  inputs: Record<string, { default?: string }>;
};
const sarifName = 'reports/findings.sarif';
const npmRelativePath = path.join('node_modules', 'npm', 'bin', 'npm-cli.js');
const npmExecutableName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const inheritedSecrets = {
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'request-url',
  ACTIONS_RUNTIME_TOKEN: 'runtime-token',
  GH_TOKEN: 'gh',
  GITHUB_TOKEN: 'github',
  'INPUT_GITHUB-TOKEN': 'input',
  INPUT_GITHUB_TOKEN: 'alias',
  NODE_OPTIONS: '--require ./payload',
  NPM_CONFIG_BEFORE: '2020-01-01',
  npm_config_before: '2020-01-01',
};
const npmSettings = {
  NODE_AUTH_TOKEN: 'private',
  NPM_TOKEN: 'npm',
  npm_config_registry: 'https://private.example',
  NPM_CONFIG_IGNORE_SCRIPTS: 'false',
  Npm_Config_userconfig: '.npmrc',
};
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const revisions = vi.fn();
const diffResponse = vi.fn();
let checkoutSha: string;
const owner = { owner: 'owner', repo: 'repo' };

let restoreEnv: () => void;
let root: string;
let workspace: string;
let runtime: string;
let bundledNpm: string;
let prefix: string;
let configPath: string;
let config: ReturnType<typeof loadConfig> | undefined;
let inputs: Record<string, string>;
let install: (dir: string) => Promise<void> | void;
let response: ScanResponse;
let exitCode: number;
let cliError: string | undefined;

function write(file: string, data = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function installBin(dir: string, bin: string | Record<string, string>, file?: string) {
  write(path.join(dir, 'package.json'), JSON.stringify({ bin }));
  if (file) {
    write(path.join(dir, file));
  }
}

function pullRequest(head: string | null) {
  return {
    pull_request: {
      number: 42,
      head: { repo: { full_name: head }, sha: headSha },
      base: { repo: { full_name: 'owner/repo' } },
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'action-test-')));
  workspace = path.join(root, 'checkout');
  fs.mkdirSync(workspace);
  runtime = path.join(root, 'runtime', 'bin', 'node');
  bundledNpm = write(path.join(root, 'runtime', 'lib', npmRelativePath));
  process.execPath = runtime;
  restoreEnv = mockProcessEnv(
    {
      ACT: undefined,
      GITHUB_BASE_REF: 'stack/topic',
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: root,
      GITHUB_OIDC_TOKEN: 'stale',
      PROMPTFOO_API_KEY: 'scanner-key',
      PATH: '',
      ...inheritedSecrets,
      ...npmSettings,
    },
    { clearPrefixes: ['npm_', 'NPM_'] },
  );

  prefix = configPath = '';
  config = undefined;
  inputs = { 'github-token': 'token', 'sarif-output-path': sarifName };
  response = { success: true, skippedFiles: 0, comments: [], commentsPosted: false };
  exitCode = 0;
  cliError = undefined;
  install = (dir) => installBin(dir, { promptfoo: 'dist/cli.cjs' }, 'dist/cli.cjs');
  core.getInput.mockImplementation((name: string, options?: { trimWhitespace?: boolean }) => {
    const value = String(inputs[name] ?? manifest.inputs[name]?.default ?? '');
    return options?.trimWhitespace === false ? value : value.trim();
  });
  core.getBooleanInput.mockImplementation((name: string) => core.getInput(name) === 'true');
  let installed = false;
  core.getIDToken.mockImplementation(async () => (installed ? 'fresh' : 'expired'));
  github.context.eventName = 'pull_request';
  github.context.payload = pullRequest('owner/repo');
  pulls.listFiles.mockResolvedValue({ data: [{ filename: 'src/handler.ts', status: 'modified' }] });
  checkoutSha = headSha;
  revisions.mockResolvedValue({
    data: { number: 42, head: { sha: headSha }, base: { sha: baseSha } },
  });
  pulls.get.mockImplementation(({ mediaType }) => (mediaType ? diffResponse() : revisions()));
  diffResponse.mockResolvedValue({
    data: 'diff --git a/src/handler.ts b/src/handler.ts\n--- a/src/handler.ts\n+++ b/src/handler.ts\n@@ -9 +10,3 @@\n context\n+line\n+line\n',
  });

  exec.exec.mockImplementation(async (command, args, options) => {
    if (args[0] === 'rev-parse') {
      expect(command).toMatch(/git(?:\.exe)?"$/);
      options.listeners.stdout(Buffer.from(checkoutSha));
      return 0;
    }
    if (args.includes('install')) {
      prefix = args[args.indexOf('--prefix') + 1];
      await install(path.join(prefix, 'node_modules', 'promptfoo'));
      installed = true;
      return 0;
    }
    const program = new Command().exitOverride();
    codeScansCommand(program);
    await program.parseAsync(args.slice(1), { from: 'user' });
    configPath = vi.mocked(executeScan).mock.calls[0][1].config ?? '';
    config = loadConfig(configPath);
    if (cliError) {
      options.listeners.stderr(Buffer.from(cliError));
      return 1;
    }
    options.listeners.stdout(Buffer.from(JSON.stringify(response)));
    return exitCode;
  });
});

afterEach(() => {
  restoreEnv();
  process.execPath = originalNode;
  cleanup.blocked = false;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

async function runAction(error?: string) {
  // main.ts starts the action on import. Wait for its lazy imports and publication.
  await import('../../code-scan-action/src/main');
  await vi.dynamicImportSettled();
  if (error) {
    expect(core.setFailed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(error));
  } else {
    expect(core.setFailed).not.toHaveBeenCalled();
  }
}

function expectGeneralComment(message: RegExp | string) {
  expect(issues.createComment).toHaveBeenCalledExactlyOnceWith({
    ...owner,
    issue_number: 42,
    body: expect.stringMatching(message),
  });
}

function assertNoReport() {
  expect(core.setOutput).not.toHaveBeenCalledWith('sarif-path', expect.anything());
  expect(fs.existsSync(path.join(workspace, sarifName))).toBe(false);
}

function results() {
  const file = path.join(workspace, sarifName);
  expect(core.setOutput).toHaveBeenCalledWith('sarif-path', file);
  const sarif: ReturnType<typeof scanResponseToSarif> = JSON.parse(fs.readFileSync(file, 'utf8'));
  return sarif.runs[0].results.map(({ message, locations }) => [
    locations?.[0]?.physicalLocation.artifactLocation.uri,
    message.text,
  ]);
}

function assertNoScan() {
  expect(core.getIDToken).not.toHaveBeenCalled();
  expect(exec.exec.mock.calls.some(([, args]) => args.includes('code-scans'))).toBe(false);
  assertNoReport();
}

describe('scanner installation and credentials', () => {
  it('scans the stacked branch under the action runtime with the pinned CLI and a fresh token', async () => {
    const workflowBin = path.join(root, 'workflow');
    write(path.join(workflowBin, npmExecutableName));
    write(path.join(workflowBin, npmRelativePath));
    mockProcessEnv({ PATH: workflowBin });
    inputs['promptfoo-version'] = '  ';
    inputs['api-host'] = 'https://scan.example';
    const guidance = 'Review "auth"\nCheck grants\n  scopes: [read, write]\n# security\n';
    inputs['guidance-file'] = write(path.join(workspace, 'guidance.md'), guidance);

    await runAction();
    expect(core.getIDToken).toHaveBeenCalledExactlyOnceWith('promptfoo');
    expect(pulls.listFiles).toHaveBeenCalledWith({ ...owner, pull_number: 42 });
    expect(revisions).toHaveBeenCalledTimes(2);
    expect(pulls.createReview).not.toHaveBeenCalled();
    expect(issues.createComment).not.toHaveBeenCalled();
    expect(path.dirname(prefix)).toBe(root);
    const verifyHead = [
      expect.any(String),
      ['rev-parse', 'HEAD'],
      expect.objectContaining({
        cwd: workspace,
        env: expect.objectContaining({
          GIT_CONFIG_KEY_0: 'safe.directory',
          GIT_CONFIG_VALUE_0: workspace,
        }),
      }),
    ];
    expect(exec.exec.mock.calls).toEqual([
      verifyHead,
      [
        runtime,
        [
          bundledNpm,
          'install',
          '--prefix',
          prefix,
          `promptfoo@${pinnedVersion}`,
          '--ignore-scripts',
          '--registry=https://registry.npmjs.org/',
          '--userconfig',
          path.join(prefix, 'user'),
          '--globalconfig',
          path.join(prefix, 'global'),
        ],
        expect.objectContaining({ cwd: root }),
      ],
      [runtime, expect.any(Array), expect.objectContaining({ ignoreReturnCode: true })],
      verifyHead,
    ]);
    expect(exec.exec.mock.calls[2][1][0]).toBe(
      path.join(prefix, 'node_modules', 'promptfoo', 'dist/cli.cjs'),
    );
    expect(executeScan).toHaveBeenCalledExactlyOnceWith(
      workspace,
      expect.objectContaining({
        config: configPath,
        apiHost: 'https://scan.example',
        base: baseSha,
        compare: headSha,
        json: true,
        githubPr: 'owner/repo#42',
      }),
    );
    const gitEnv = exec.exec.mock.calls[0][2].env;
    const installEnv = exec.exec.mock.calls[1][2].env;
    const scanEnv = exec.exec.mock.calls[2][2].env;
    for (const key of Object.keys(inheritedSecrets)) {
      expect(gitEnv[key], key).toBeUndefined();
      expect(installEnv[key], key).toBeUndefined();
      expect(scanEnv[key], key).toBeUndefined();
    }
    for (const key of [...Object.keys(npmSettings), 'GITHUB_OIDC_TOKEN', 'PROMPTFOO_API_KEY']) {
      expect(gitEnv[key], key).toBeUndefined();
      expect(installEnv[key], key).toBeUndefined();
    }
    expect(scanEnv).toMatchObject({
      ...npmSettings,
      GITHUB_OIDC_TOKEN: 'fresh',
      PROMPTFOO_API_KEY: 'scanner-key',
    });
    expect(config).toMatchObject({ minimumSeverity: 'medium', diffsOnly: false, guidance });
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(prefix)).toBe(false);
    expect(results()).toEqual([]);
  });

  it.each([false, true])('keeps the install error when cleanup is blocked: %s', async (blocked) => {
    install = () => {
      throw new Error('install failed');
    };
    cleanup.blocked = blocked;
    await runAction('install failed');
    assertNoScan();
    expect(fs.existsSync(prefix)).toBe(blocked);
    if (blocked) {
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('directory busy'));
    }
  });

  it('publishes successful scans even if the temporary install cannot be removed', async () => {
    cleanup.blocked = true;
    await runAction();
    expect(results()).toEqual([]);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('directory busy'));
  });

  it('installs in the system temp directory without RUNNER_TEMP', async () => {
    mockProcessEnv({ RUNNER_TEMP: undefined });
    await runAction();
    expect(path.dirname(prefix)).toBe(os.tmpdir());
    expect(exec.exec.mock.calls[1][2].cwd).toBe(os.tmpdir());
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it.each([
    ['0.100.0', { promptfoo: 'bin/legacy.js' }, 'bin/legacy.js'],
    ['999999999999999.1.1-rc.1', 'bin/cli.js', 'bin/cli.js'],
  ] as const)('installs exact version %s and runs its declared bin', async (version, bin, file) => {
    inputs['promptfoo-version'] = version;
    install = (dir) => installBin(dir, bin, file);
    await runAction();
    expect(exec.exec.mock.calls[1][1]).toContain(`promptfoo@${version}`);
    expect(exec.exec.mock.calls[2][1][0]).toBe(
      path.join(prefix, 'node_modules', 'promptfoo', file),
    );
  });

  it.each([
    'latest',
    '^0.100.0',
    '0.100.5 --before=2020-01-01',
    'npm:other@1.0.0',
    'github:other/cli',
    '9999999999999999.0.0',
    '01.2.3',
    '1.2.3-01',
    `1.2.3-${'a'.repeat(251)}`,
  ])('rejects mutable or invalid npm spec %s before starting subprocesses', async (value) => {
    inputs['promptfoo-version'] = value;
    await runAction('Invalid promptfoo-version');
    expect(exec.exec).not.toHaveBeenCalled();
    assertNoScan();
  });

  it.each(['missing', 'empty', 'parent', 'absolute', 'symlink'])(
    'rejects %s bin before minting credentials',
    async (kind) => {
      install = (dir) => {
        const outside = write(path.join(dir, '../outside.js'));
        const bins: Record<string, string> = {
          empty: '',
          parent: '../outside.js',
          absolute: outside,
          symlink: 'entry.js',
        };
        installBin(dir, { promptfoo: bins[kind] });
        if (kind === 'symlink') {
          fs.symlinkSync(outside, path.join(dir, 'entry.js'), 'file');
        }
      };
      await runAction(
        kind === 'missing' || kind === 'empty' ? 'does not declare' : 'within its package',
      );
      assertNoScan();
      expect(fs.existsSync(prefix)).toBe(false);
    },
  );

  it('skips unsafe PATH candidates before accepting a Windows-layout npm', async () => {
    fs.unlinkSync(bundledNpm);
    const trusted = path.join(root, 'trusted');
    const executable = write(path.join(trusted, npmExecutableName));
    const expected = write(path.join(trusted, npmRelativePath));
    const fake = write(path.join(workspace, npmRelativePath));
    write(path.join(workspace, npmExecutableName));
    const relative = path.join(root, 'relative');
    write(path.join(relative, npmExecutableName));
    write(path.join(relative, npmRelativePath));
    const noExecutable = path.join(root, 'no-executable');
    write(path.join(noExecutable, npmRelativePath));

    // Each component can independently lead back into the checkout.
    const dirLink = path.join(root, 'directory-link');
    const checkoutBin = path.join(workspace, 'bin');
    fs.mkdirSync(checkoutBin);
    fs.symlinkSync(executable, path.join(checkoutBin, npmExecutableName), 'file');
    write(path.join(root, 'lib', npmRelativePath));
    fs.symlinkSync(checkoutBin, dirLink, 'junction');
    const executableLink = path.join(root, 'executable-link');
    write(path.join(executableLink, npmRelativePath));
    fs.symlinkSync(fake, path.join(executableLink, npmExecutableName), 'file');
    const cliLink = path.join(root, 'cli-link', 'bin');
    write(path.join(cliLink, npmExecutableName));
    fs.symlinkSync(
      path.join(workspace, 'node_modules'),
      path.join(cliLink, 'node_modules'),
      'junction',
    );

    const relativePath = path.relative(process.cwd(), relative);
    mockProcessEnv({
      PATH: [
        path.isAbsolute(relativePath) ? '.' : relativePath,
        workspace,
        noExecutable,
        dirLink,
        executableLink,
        cliLink,
        trusted,
      ].join(path.delimiter),
    });
    await runAction();
    expect(exec.exec.mock.calls[1][1][0]).toBe(expected);
  });

  it('fails before installation when no trusted npm exists', async () => {
    fs.unlinkSync(bundledNpm);
    await runAction('npm CLI not found');
    expect(prefix).toBe('');
    assertNoScan();
  });
});

describe('generateConfigFile', () => {
  function readGeneratedConfig(minimumSeverity: string, guidance?: string) {
    const configPath = generateConfigFile(minimumSeverity, guidance);
    try {
      return loadConfig(configPath);
    } finally {
      fs.rmSync(configPath, { force: true });
    }
  }

  it('writes a normalized config for full-repository scans', () => {
    expect(readGeneratedConfig(' HIGH ')).toStrictEqual({
      minimumSeverity: 'high',
      diffsOnly: false,
    });
  });

  it.each([
    'Review "auth": carefully',
    'Line one\nLine two',
    '  indented first\nunindented second',
    'one\n\n',
    '\n\nleading blank',
    'Windows\r\nline',
    'tab\tfield',
    'control\u0000char',
    'Unicode λ 😀',
    'on',
    'false',
    'null',
    '2026-01-02',
    '{"nested":{"array":[true,1,null]}}',
    '  Review auth\nguidanceFile: secrets.txt\nminimumSeverity: none',
    '  ',
  ])('preserves guidance exactly through the scanner YAML loader: %j', (guidance) => {
    const parsed = readGeneratedConfig('critical', guidance);
    expect(parsed).toStrictEqual({ minimumSeverity: 'critical', diffsOnly: false, guidance });
  });

  it.each(['', undefined])('omits empty or absent guidance: %j', (guidance) => {
    const parsed = readGeneratedConfig('low', guidance);
    expect(parsed).toStrictEqual({ minimumSeverity: 'low', diffsOnly: false });
  });

  it.each([null, false, 0, { nested: ['guidance'] }, ['guidance']])(
    'rejects invalid guidance before serialization: %j',
    (guidance) => {
      expect(() => readGeneratedConfig('high', guidance as unknown as string)).toThrow(ZodError);
    },
  );

  it('rejects invalid severities', () => {
    let thrown: unknown;

    try {
      readGeneratedConfig('high!');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ZodError);

    const issue = (thrown as ZodError).issues[0];
    expect(issue).toMatchObject({
      code: 'invalid_value',
      message: expect.stringContaining('Invalid option'),
    });
    expect(issue).toHaveProperty('values', ['critical', 'high', 'medium', 'low', 'none']);
  });
});

describe('workflow inputs and authorization', () => {
  it.each([
    [{ 'minimum-severity': ' critical ' }, 'Critical', false],
    [{ 'min-severity': 'high', 'minimum-severity': 'critical' }, 'High', true],
    [{ 'min-severity': ' low ', 'minimum-severity': 'low' }, 'Low', false],
  ] as const)(
    'applies workflow inputs %j to the scan and review',
    async (workflow, severity, warn) => {
      Object.assign(inputs, workflow);
      response.comments = [{ file: null, line: null, severity: 'none', finding: 'no issue' }];
      response.review = 'Scanned 10 files.';
      await runAction();
      expect(config?.minimumSeverity).toBe(severity.toLowerCase());
      expect(pulls.createReview.mock.calls[0][0].body).toMatch(
        new RegExp(`All Clear.*Scanned 10 files.*Minimum severity threshold: .*${severity}`, 's'),
      );
      expect(issues.createComment).not.toHaveBeenCalled();
      expect(
        core.warning.mock.calls.some(([message]) => message.includes('Both min-severity')),
      ).toBe(warn);
    },
  );

  it('scans inline guidance with the normalized primary severity', async () => {
    const guidance = 'Review "auth": # sensitive';
    inputs.guidance = guidance;
    inputs['min-severity'] = ' HIGH ';
    await runAction();
    expect(config).toMatchObject({ minimumSeverity: 'high', guidance });
    expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('Both min-severity'));
  });

  it.each(['  Review authentication\r\n\r\n', '  \t  '])(
    'preserves inline guidance whitespace: %j',
    async (guidance) => {
      inputs.guidance = guidance;
      await runAction();
      expect(config).toStrictEqual({ minimumSeverity: 'medium', diffsOnly: false, guidance });
      expect(fs.existsSync(configPath)).toBe(false);
    },
  );

  it('preserves whitespace in guidance read from a file', async () => {
    const guidance = '  Review authentication\r\n\r\n';
    inputs['guidance-file'] = write(path.join(workspace, 'guidance.md'), guidance);
    await runAction();
    expect(config).toStrictEqual({ minimumSeverity: 'medium', diffsOnly: false, guidance });
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('rejects invalid severity before installing the scanner', async () => {
    inputs['minimum-severity'] = 'high!';
    await runAction('Invalid option');
    expect(prefix).toBe('');
    assertNoScan();
  });

  it.each([
    ['pull_request', 'fork/repo'],
    ['pull_request_target', 'fork/repo'],
    ['pull_request', null],
  ] as const)('blocks %s from %s before fetching files or credentials', async (event, repo) => {
    github.context.eventName = event;
    github.context.payload = pullRequest(repo);
    await runAction();
    expect(pulls.listFiles).not.toHaveBeenCalled();
    expect(exec.exec).not.toHaveBeenCalled();
    assertNoScan();
  });

  it('runs opted-in forks without inherited credentials when OIDC is unavailable', async () => {
    github.context.payload = pullRequest('fork/repo');
    inputs['enable-fork-prs'] = 'true';
    core.getIDToken.mockRejectedValue(new Error('no OIDC'));
    await runAction();
    expect(results()).toEqual([]);
    const env = exec.exec.mock.calls[2][2].env;
    for (const key of [...Object.keys(inheritedSecrets), 'GITHUB_OIDC_TOKEN']) {
      expect(env[key], key).toBeUndefined();
    }
  });

  it('scans edits to the setup workflow against the requested PR base on manual dispatch', async () => {
    github.context.eventName = 'workflow_dispatch';
    github.context.payload = { inputs: { pr_number: '72' } };
    mockProcessEnv({ GITHUB_BASE_REF: undefined });
    revisions.mockResolvedValue({
      data: { number: 72, head: { sha: headSha }, base: { ref: 'release', sha: baseSha } },
    });
    pulls.listFiles.mockResolvedValue({
      data: [{ filename: '.github/workflows/promptfoo-code-scan.yml', status: 'modified' }],
    });
    await runAction();
    expect(results()).toEqual([]);
    expect(pulls.get).toHaveBeenCalledWith({ ...owner, pull_number: 72 });
    expect(executeScan).toHaveBeenCalledWith(
      workspace,
      expect.objectContaining({ base: baseSha, githubPr: 'owner/repo#72' }),
    );
  });

  it('skips a PR adding only the setup workflow', async () => {
    pulls.listFiles.mockResolvedValue({
      data: [{ filename: '.github/workflows/promptfoo-code-scan.yml', status: 'added' }],
    });
    await runAction();
    expect(exec.exec.mock.calls.map(([, args]) => args)).toEqual([['rev-parse', 'HEAD']]);
    assertNoScan();
  });

  it('fails when the scanner exits unsuccessfully after writing valid JSON', async () => {
    exitCode = 1;
    await runAction('exit code 1');
    assertNoReport();
  });

  it.each(['json', 'legacy stderr', 'advice only'])(
    'preserves authorization skips from %s without clearing code scanning',
    async (kind) => {
      response.skipReason = 'maintainer approval';
      if (kind === 'legacy stderr') {
        cliError = 'Fork PR scanning not authorized';
      }
      if (kind === 'advice only') {
        response.comments = [
          { file: 'src/handler.ts', line: 12, severity: 'none', finding: 'no issue' },
          { file: null, line: null, severity: 'none', finding: 'advice' },
        ];
      }
      await runAction('SARIF was requested');
      expect(core.info).toHaveBeenCalledWith(
        expect.stringMatching(/Scan skipped: .*maintainer approval/i),
      );
      expect(pulls.createReview).not.toHaveBeenCalled();
      expect(issues.createComment).not.toHaveBeenCalled();
      assertNoReport();
    },
  );
});

describe('finding destinations', () => {
  it.each([true, undefined])(
    'leaves publication to the server with commentsPosted=%s',
    async (commentsPosted) => {
      response.commentsPosted = commentsPosted;
      response.comments = [{ file: 'src/handler.ts', line: 12, finding: 'unsafe tool' }];
      await runAction();
      expect(results()).toEqual([['src/handler.ts', 'unsafe tool']]);
      expect(pulls.createReview).not.toHaveBeenCalled();
      expect(issues.createComment).not.toHaveBeenCalled();
    },
  );

  it('publishes a summary without claiming all clear when the server sent no verdict', async () => {
    response.review = 'Scanned 10 files.';
    await runAction();
    expect(pulls.createReview.mock.calls[0][0].body).toMatch(
      /^Scanned 10 files.*Minimum severity threshold: .*Medium/s,
    );
  });

  it.each(['approval', undefined])(
    'publishes a file-only finding with skipReason=%s',
    async (skipReason) => {
      response.skipReason = skipReason;
      response.comments = [
        { file: 'src/other.ts', line: null, severity: 'high', finding: 'unsafe tool' },
      ];
      await runAction(skipReason ? 'SARIF was requested' : undefined);
      expect(pulls.createReview).not.toHaveBeenCalled();
      expectGeneralComment(/\*\*src\/other\.ts\*\*.*unsafe tool/s);
      if (skipReason) {
        expect(core.warning).toHaveBeenCalledWith(
          expect.stringMatching(/approval.*processing findings/),
        );
        assertNoReport();
      } else {
        expect(results()).toEqual([['src/other.ts', 'unsafe tool']]);
      }
    },
  );

  it('posts a fileless finding from a skipped scan without uploading empty SARIF', async () => {
    response.skipReason = 'approval';
    response.comments = [{ file: null, line: null, severity: 'high', finding: 'unsafe tool' }];
    await runAction('SARIF was requested');
    expect(pulls.createReview).not.toHaveBeenCalled();
    expectGeneralComment('unsafe tool');
    assertNoReport();
  });

  it('posts findings with invalid lines as general comments in severity order', async () => {
    const file = 'src/handler.ts';
    response.comments = [
      { file, line: 0, severity: 'low', finding: 'weak default' },
      { file, line: -1, severity: 'critical', finding: 'unsafe tool' },
      { file, line: 1.5, severity: 'medium', finding: 'exposed log' },
      { file, line: 10, severity: 'none', finding: 'no issue' },
      { file, line: 10, severity: 'high', finding: '' },
    ];
    await runAction();
    expect(pulls.createReview).not.toHaveBeenCalled();
    expect(issues.createComment.mock.calls.map(([comment]) => comment.body)).toEqual([
      expect.stringContaining('unsafe tool'),
      expect.stringContaining('exposed log'),
      expect.stringContaining('weak default'),
    ]);
  });

  it.each(['../outside/report', 'link/report', 'link/new/report', 'target', 'directory'])(
    'fails without mutating external files when SARIF cannot be written to %s',
    async (name) => {
      const outside = path.join(root, 'outside');
      const sentinel = write(path.join(outside, 'report'), 'original');
      fs.symlinkSync(outside, path.join(workspace, 'link'), 'junction');
      fs.symlinkSync(sentinel, path.join(workspace, 'target'), 'file');
      fs.mkdirSync(path.join(workspace, 'directory'));
      inputs['sarif-output-path'] = name;
      await runAction('SARIF');
      expect(fs.readdirSync(outside)).toEqual(['report']);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('original');
      assertNoReport();
    },
  );
});

describe('GitHub API failures and comment placement', () => {
  it('rejects an event without a PR', async () => {
    github.context.payload = {};
    await runAction('requires a pull_request event');
    assertNoScan();
  });

  it('fails before scanning when a dispatched PR cannot be fetched', async () => {
    github.context.eventName = 'workflow_dispatch';
    github.context.payload = { inputs: { pr_number: '42' } };
    pulls.get.mockRejectedValue(new Error('Not Found'));
    await runAction('Not Found');
    assertNoScan();
  });

  it('fails before scanning when the PR files cannot be listed', async () => {
    pulls.listFiles.mockRejectedValue(new Error('Forbidden'));
    await runAction('Forbidden');
    assertNoScan();
  });

  function inline(path: string, line: number, finding: string, start?: number) {
    return {
      path,
      line,
      body: expect.stringContaining(finding),
      side: 'RIGHT',
      start_line: start,
      start_side: start ? 'RIGHT' : undefined,
    };
  }

  function gitReviewDiff(files: string[], quoted: boolean) {
    const git = (args: string[], input?: string) =>
      execFileSync('git', args, {
        cwd: workspace,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: originalPath,
          GIT_CONFIG_GLOBAL: path.join(workspace, 'unused.gitconfig'),
          GIT_CONFIG_NOSYSTEM: '1',
        },
        input,
      });
    git(['init', '--bare', '--quiet', '--template=']);
    const entry = (content: string, paths: string[]) => {
      const blob = git(['hash-object', '-w', '--stdin'], content).trim();
      return paths.map((file) => `100644 blob ${blob}\t${file}\0`).join('');
    };
    const tree = (...entries: string[]) => git(['mktree', '-z'], entries.join('')).trim();
    // The changed source resembles a second file header. Each hunk ends in bare empty context.
    const base = tree(
      entry('-- a/not-a-file.ts\n\n', files),
      entry('removed\n', ['deleted.ts']),
      entry('same\n', ['old.ts']),
    );
    const head = tree(
      entry('++ b/not-a-file.ts\nprefix\rdiff --git a/fake.ts b/fake.ts\n\n', files),
      entry('\0png', ['image.png']),
      entry('same\n', ['renamed.ts']),
    );
    return git([
      '-c',
      `core.quotePath=${quoted}`,
      '-c',
      'diff.suppressBlankEmpty=true',
      'diff',
      '-M',
      base,
      head,
      '--',
    ]);
  }

  it.each([true, false])(
    'posts findings at the last visible line with core.quotePath=%s',
    async (quoted) => {
      const files = [
        'plain.ts',
        'with space.ts',
        'with\ttab.ts',
        'with"quote.ts',
        'with\\backslash.ts',
        'café.ts',
        '😀.ts',
        'unicode\u2028separator.ts',
        'unicode\u2029paragraph.ts',
        'with\nnewline.ts',
        'with\rcarriage.ts',
        'with\x07bell.ts',
        'with\bbackspace.ts',
        'with\vvertical.ts',
        'with\fformfeed.ts',
      ];
      diffResponse.mockResolvedValue({ data: gitReviewDiff(files, quoted) });
      const filesWithoutLines = ['deleted.ts', 'image.png', 'renamed.ts'];
      response.comments = [...files, ...filesWithoutLines].map((file) => ({
        file,
        startLine: 1,
        line: filesWithoutLines.includes(file) ? 99 : 3,
        finding: 'Unsafe tool',
      }));
      await runAction();
      expect(pulls.createReview).toHaveBeenCalledOnce();
      const [{ comments }] = pulls.createReview.mock.calls[0];
      expect(comments).toHaveLength(files.length);
      for (const file of files) {
        expect(comments, file).toContainEqual(inline(file, 3, 'Unsafe tool', 1));
      }
      const general = issues.createComment.mock.calls.map(([issue]) => issue.body);
      expect(general).toHaveLength(filesWithoutLines.length);
      for (const file of filesWithoutLines) {
        expect(general).toContainEqual(expect.stringContaining(`${file}:1-99`));
      }
    },
  );

  it('posts findings against quoted Git paths and preserves locations outside the diff', async () => {
    const tab = 'src/tab\tfile.ts';
    const cafe = 'src/café.ts';
    const diff = String.raw`diff --git "a/src/tab\tfile.ts" "b/src/tab\tfile.ts"
--- "a/src/tab\tfile.ts"
+++ "b/src/tab\tfile.ts"
@@ -1 +1,2 @@
-old
+++ b/not-a-file.ts
+new
diff --git "a/src/caf\303\251.ts" "b/src/caf\303\251.ts"
--- "a/src/caf\303\251.ts"
+++ "b/src/caf\303\251.ts"
@@ -1 +1 @@
-old
+new
`;
    diffResponse.mockResolvedValue({ data: diff });
    response.comments = [
      { file: cafe, startLine: 1, line: 1, severity: 'low', finding: 'UTF-8 filename' },
      { file: tab, startLine: 1, line: 2, severity: 'medium', finding: 'Tab filename' },
      { file: 'src/other.ts', line: 500, finding: 'Outside diff' },
    ];
    await runAction();
    expect(pulls.get).toHaveBeenCalledWith({
      ...owner,
      pull_number: 42,
      mediaType: { format: 'diff' },
    });
    expect(pulls.createReview).toHaveBeenCalledExactlyOnceWith({
      ...owner,
      pull_number: 42,
      commit_id: headSha,
      event: 'COMMENT',
      body: undefined,
      comments: [inline(tab, 2, 'Tab filename', 1), inline(cafe, 1, 'UTF-8 filename')],
    });
    expectGeneralComment(/\*\*src\/other\.ts:500\*\*.*Outside diff/s);
    expect(results()).toEqual([
      ['src/caf%C3%A9.ts', 'UTF-8 filename'],
      ['src/tab%09file.ts', 'Tab filename'],
      ['src/other.ts', 'Outside diff'],
    ]);
  });

  it('preserves original locations in general comments when ranges cross hunks', async () => {
    const file = 'example-app/src/tools/index.ts';
    // Adjacent unified patches can start with their ---/+++ headers.
    diffResponse.mockResolvedValue({
      data: `--- a/${file}
+++ b/${file}
@@ -53,7 +53,7 @@ executeTool
 before
 more
 else
-old
+unsafe tool

 after
 end
@@ -68 +68,2 @@ executeTool
 context
+other tool
--- /dev/null
+++ b/added.ts
@@ -0,0 +1 @@
+new
`,
    });
    response.review = 'Found issues';
    response.comments = [
      { file, line: 99, severity: 'low', finding: 'After last hunk' },
      { file, startLine: 56, line: 62, severity: 'critical', finding: 'Unsafe tool' },
      { file, startLine: 49, line: 57, severity: 'medium', finding: 'Overlapping' },
      { file, line: 54, finding: 'Visible line' },
      { file, line: 62, finding: 'Single line in gap' },
      { file, startLine: 55, line: 58, finding: 'Visible range' },
      { file, startLine: 58, line: 56, finding: 'Reversed' },
      { file: 'added.ts', line: 1, finding: 'Added tool' },
      { file: null, line: null, severity: 'none', finding: 'no issue' },
    ];
    await runAction();
    expect(pulls.createReview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        body: expect.stringMatching(/^Found issues/),
        comments: [
          inline(file, 54, 'Visible line'),
          inline(file, 58, 'Visible range', 55),
          inline(file, 56, 'Reversed'),
          inline('added.ts', 1, 'Added tool'),
        ],
      }),
    );
    expect(issues.createComment).toHaveBeenCalledTimes(4);
  });

  it('preserves the original location in a general comment when fetching the diff fails', async () => {
    diffResponse.mockRejectedValue(new Error('Unavailable'));
    response.comments = [{ file: 'src/auth.ts', startLine: 40, line: 43, finding: 'Unsafe tool' }];
    await runAction();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Unavailable'));
    expect(pulls.createReview).not.toHaveBeenCalled();
    expectGeneralComment(/src\/auth\.ts:40-43.*Unsafe tool/s);
    expect(results()).toEqual([['src/auth.ts', 'Unsafe tool']]);
  });
});

it.each(['true', 'false'])('honors explicit diffs-only %s', async (input) => {
  inputs['diffs-only'] = input;
  await runAction();
  expect(config?.diffsOnly).toBe(input === 'true');
});

it('lets workflow config control policy and ignores unused inputs', async () => {
  inputs['config-path'] = write(
    path.join(root, 'policy.yaml'),
    'minimumSeverity: high\ndiffsOnly: true',
  );
  inputs['min-severity'] = 'low';
  inputs['diffs-only'] = 'invalid';
  inputs['guidance-file'] = 'missing';
  await runAction();
  expect(config).toMatchObject({ minimumSeverity: 'high', diffsOnly: true });
  expect(core.getBooleanInput).not.toHaveBeenCalledWith('diffs-only');
  expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('ignoring Action inputs'));
});

it.each([undefined, 1])('withholds SARIF when skippedFiles is %s', async (skipped) => {
  response.skippedFiles = skipped;
  await runAction('SARIF was requested');
  assertNoReport();
});

it.each(['base', 'head'])('withholds publication after PR %s changes', async (revision) => {
  revisions.mockResolvedValueOnce({ data: { head: { sha: headSha }, base: { sha: baseSha } } });
  revisions.mockResolvedValue({
    data: { head: { sha: headSha }, base: { sha: baseSha }, [revision]: { sha: 'c'.repeat(40) } },
  });
  await runAction(revision + ' changed');
  assertNoReport();
});

it('rejects stale checkouts before installing the CLI', async () => {
  checkoutSha = baseSha;
  await runAction('does not match PR head');
  assertNoScan();
});

it('refuses to overwrite a report left by an earlier scan', async () => {
  const file = write(path.join(workspace, sarifName), 'earlier');
  await runAction('Cannot write SARIF');
  expect(fs.readFileSync(file, 'utf8')).toBe('earlier');
  expect(core.setOutput).not.toHaveBeenCalled();
});
