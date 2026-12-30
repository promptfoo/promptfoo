import { type ChildProcess, execFile } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { Command } from 'commander';
import ora from 'ora';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { codeScansCommand } from '../../../src/codeScan';
import * as gitDiff from '../../../src/codeScan/git/diff';
import * as diffs from '../../../src/codeScan/git/diffProcessor';
import * as filesystem from '../../../src/codeScan/mcp/filesystem';
import { SocketIoMcpBridge } from '../../../src/codeScan/mcp/transport';
import { executeScan, resolveOutputFormat, type ScanOptions } from '../../../src/codeScan/scanner';
import * as output from '../../../src/codeScan/scanner/output';
import logger, { getLogLevel, setLogLevel } from '../../../src/logger';
import * as time from '../../../src/util/time';
import { mockProcessEnv } from '../../util/utils';

import type { ScanRequest } from '../../../src/types/codeScan';

const { io } = vi.hoisted(() => ({ io: vi.fn() }));
vi.mock('socket.io-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('socket.io-client')>()),
  io,
}));
vi.mock('../../../src/globalConfig/cloud', () => ({ cloudConfig: { getApiKey: () => undefined } }));

let restoreEnv: () => void;
let root: string;
let repo: string;
let config: string;
let head: string;
const pullRequest = { owner: 'owner', repo: 'repo', number: 72 };
const clear = { success: true, comments: [], review: 'all clear' };
const empty = { success: true, comments: [], review: 'No files to scan' };
const skipReason = 'Fork PR scanning requires maintainer approval. See PR comment for options.';
const initialLevel = getLogLevel();
const initialExit = process.exitCode;
const priorCallback = cliState.postActionCallback;
const signals = ['SIGINT', 'SIGTERM', 'SIGQUIT'] as const;
const errors: string[] = [];
const submit = vi.fn<(request: ScanRequest) => void>();
const join = vi.fn();
const hello = vi.fn();
const cancel = vi.fn();
const disconnect = vi.fn();
let child: ChildProcess | undefined;
let stderr: string;
let socket: EventEmitter & { io: EventEmitter; connected: boolean; disconnect: typeof disconnect };
let priorHandlers: Set<unknown>;

function scanHandlers(signal: NodeJS.Signals) {
  return process.listeners(signal).filter((handler) => !priorHandlers.has(handler));
}

function pendingOutcomes() {
  return ['agent:complete', 'agent:error', 'agent:cancelled'].filter(
    (event) => socket.listenerCount(event) > 0,
  );
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'execute-scan-')));
  repo = path.join(root, 'repo');
  await mkdir(repo);
  const git = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)('git', ['-c', 'commit.gpgSign=false', ...args], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Writer',
        GIT_AUTHOR_EMAIL: 'writer@example.com',
        GIT_COMMITTER_NAME: 'Committer',
        GIT_COMMITTER_EMAIL: 'committer@example.com',
      },
    });
    return stdout.trim();
  };
  await git('init', '--template=', '--initial-branch=main');
  await git('config', 'core.autocrlf', 'false');
  await git('commit', '--allow-empty', '-m', 'base');
  await git('checkout', '-b', 'feature');
  await writeFile(path.join(repo, 'package-lock.json'), '{}\n');
  await git('add', '-f', 'package-lock.json');
  await git('commit', '-m', 'lock dependencies');
  await writeFile(path.join(repo, 'tool.model'), Buffer.alloc(32));
  await git('add', '-f', 'tool.model');
  await git('commit', '-m', 'add model');
  await writeFile(path.join(repo, 'tool.ts'), 'const approval = false;\n');
  await git('add', '-f', 'tool.ts');
  await git('commit', '-m', 'change tool');
  head = await git('rev-parse', 'HEAD');
  config = path.join(root, 'scan.yaml');
  await writeFile(
    config,
    'apiHost: https://config.example\ndiffsOnly: true\nminSeverity: high\nguidanceFile: notes.txt\n',
  );
  await writeFile(path.join(root, 'notes.txt'), 'review permissions');
});

beforeEach(() => {
  vi.resetAllMocks();
  priorHandlers = new Set(signals.flatMap((signal) => process.listeners(signal)));
  errors.length = 0;
  process.exitCode = undefined;
  cliState.postActionCallback = undefined;
  setLogLevel('debug');
  restoreEnv = mockProcessEnv({ PROMPTFOO_API_KEY: undefined, GITHUB_OIDC_TOKEN: undefined });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(logger, 'info').mockImplementation(() => logger);
  vi.spyOn(logger, 'error').mockImplementation(() => logger);

  socket = Object.assign(new EventEmitter(), {
    io: new EventEmitter(),
    connected: true,
    disconnect,
  });
  io.mockImplementation(() => {
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  disconnect.mockImplementation(() => getLogLevel());
  socket.on('agent:join', join);
  socket.on('agent:start', submit);
  socket.on('runner:hello', hello);
  socket.on('agent:cancel', cancel);
  submit.mockImplementation(() => {
    const message = errors.shift();
    if (message) {
      socket.emit('agent:error', { type: 'scan_error', message });
    } else {
      socket.emit('agent:complete', clear);
    }
  });
  child = undefined;
  stderr = '';
  const start = filesystem.startFilesystemMcpServer;
  vi.spyOn(filesystem, 'startFilesystemMcpServer').mockImplementation((rootDir, checkout) => {
    child = start(rootDir, checkout);
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    return child;
  });
});

afterEach(async () => {
  child?.kill();
  vi.useRealTimers();
  restoreEnv();
  vi.restoreAllMocks();
  process.exitCode = initialExit;
  cliState.postActionCallback = priorCallback;
  setLogLevel(initialLevel);
  await rm(path.join(repo, 'uncommitted.ts'), { force: true });
});

afterAll(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

async function scan(options: ScanOptions = {}) {
  await executeScan(repo, { diffsOnly: true, format: 'json', ...options });
  expect(pendingOutcomes()).toEqual([]);
  expect(getLogLevel()).toBe('debug');
}

function result() {
  expect(console.log).toHaveBeenCalledOnce();
  return JSON.parse(vi.mocked(console.log).mock.calls[0][0]);
}

function textOutput() {
  return vi.mocked(logger.info).mock.calls.flat().join('\n');
}

async function exit(expected: number) {
  expect(process.exitCode).toBeUndefined();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const flushed = cliState.postActionCallback?.();
  expect(process.exitCode).toBeUndefined();
  await vi.runAllTimersAsync();
  await flushed;
  expect(process.exitCode).toBe(expected);
}

it('submits annotated source and skipped file metadata from the compared commits', async () => {
  mockProcessEnv({ GITHUB_OIDC_TOKEN: 'available' });
  const program = new Command().exitOverride();
  codeScansCommand(program);
  const args = ['code-scans', 'run', repo, '--config', config, '--json'];
  const api = ['--api-host', 'https://cli.example', '--api-key', 'key'];
  await program.parseAsync([...args, ...api, '--github-pr', 'owner/repo#72'], { from: 'user' });
  expect(getLogLevel()).toBe('debug');
  expect(io).toHaveBeenCalledWith(
    'https://cli.example',
    expect.objectContaining({
      auth: { agent: 'code-scan', apiKey: 'key' },
    }),
  );
  expect(submit).toHaveBeenCalledOnce();
  const [request] = submit.mock.calls[0];
  expect(request).toMatchObject({
    sessionId: expect.any(String),
    metadata: { author: 'Writer', baseRef: 'main', compareSha: head },
    pullRequest: { ...pullRequest, sha: head },
    config: { minimumSeverity: 'high', diffsOnly: true, guidance: 'review permissions' },
    files: [
      { path: 'package-lock.json', skipReason: 'denylist' },
      { path: 'tool.model', skipReason: 'binary' },
      {
        path: 'tool.ts',
        patch: expect.stringContaining('L1: +const approval = false;'),
        lineRanges: [{ start: 1, end: 1 }],
      },
    ],
  });
  expect(join).toHaveBeenCalledWith({ sessionId: request.sessionId });
  expect(child).toBeUndefined();
  expect(result()).toEqual({ ...clear, skippedFiles: 2 });
  expect(disconnect).toHaveReturnedWith('error');
});

it('accepts matching JSON flags and lists the formats available for unknown values', () => {
  expect(resolveOutputFormat({ format: 'json', json: true })).toBe('json');
  expect(() => resolveOutputFormat({ format: 'xml' })).toThrow(
    /Invalid output format "xml".*text, json, sarif/,
  );
});

it('shows findings by decreasing severity and uses a legacy review only once', async () => {
  const comments = [
    { severity: 'low', file: 'lib.ts', line: null, finding: 'Stale hash' },
    { severity: 'none', file: null, line: null, finding: 'Review credentials' },
    {
      severity: 'critical',
      file: 'tool.ts',
      line: 1,
      finding: 'Exposed key',
      fix: 'Rotate key',
      aiAgentPrompt: 'Read from environment',
    },
  ];
  const response = { success: true, comments, commentsPosted: true };
  submit.mockImplementationOnce(() => socket.emit('agent:complete', response));
  await scan({ format: undefined, githubPr: 'owner/repo#72', minimumSeverity: 'low' });
  const text = textOutput();
  expect(text).toContain('Found 2 issues');
  expect(text.match(/Review credentials/g)).toHaveLength(1);
  expect(text).toMatch(/Critical.*tool\.ts:1.*Exposed key.*Low.*lib\.ts.*Stale hash/s);
  expect(text).toContain('Rotate key');
  expect(text).toContain('Read from environment');
  expect(text).toMatch(/Comments posted to PR: .*owner\/repo#72/);
});

it('shows an explicit review without claiming issues or PR comments', async () => {
  const comments = [{ severity: 'none', file: null, line: null, finding: 'Old review' }];
  submit.mockImplementationOnce(() => socket.emit('agent:complete', { ...clear, comments }));
  await scan({ format: 'text', githubPr: 'owner/repo#72' });
  const text = textOutput();
  expect(text).toContain(clear.review);
  expect(text).not.toMatch(/Old review|Found \d+ issue|Comments posted to PR/);
});

describe('empty ranges', () => {
  it('reports an empty compare as clean SARIF using the configured host', async () => {
    await scan({ compare: 'main', format: 'sarif', config });
    expect(io).toHaveBeenCalledWith('https://config.example', expect.anything());
    expect(result()).toMatchObject({ version: '2.1.0', runs: [{ results: [] }] });
    expect(submit).not.toHaveBeenCalled();
    expect(disconnect).toHaveReturnedWith('error');
    await exit(0);
  });

  it('returns clean JSON for a binary-only comparison', async () => {
    await scan({ base: 'HEAD~2', compare: 'HEAD~1', json: true, format: undefined });
    expect(submit).not.toHaveBeenCalled();
    expect(result()).toEqual({ ...empty, skippedFiles: 1 });
    await exit(0);
  });

  it.each([
    ['main', 'no net file changes'],
    ['HEAD~2', 'skipped: denylist'],
  ])('explains the committed range main...%s and dirty working tree', async (compare, reason) => {
    await writeFile(path.join(repo, 'uncommitted.ts'), 'dirty');
    await scan({ compare, format: 'text' });
    const text = textOutput();
    expect(text).toContain(`No files to scan in main...${compare}`);
    expect(text).toContain(reason);
    expect(text).toContain('1 uncommitted file(s)');
    expect(submit).not.toHaveBeenCalled();
  });

  it('explains a patchless record without claiming a skipped file or dirty work', async () => {
    vi.spyOn(diffs, 'processDiff').mockResolvedValue({
      totalFiles: 1,
      files: [{ path: ':foo.ts', status: 'M', shaA: 'a', shaB: 'b', patch: '' }],
    });
    await scan({ format: 'text' });
    const text = textOutput();
    expect(text).toContain('1 changed file(s) contain no scannable patches');
    expect(text).not.toMatch(/skipped:|uncommitted/);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('structured errors and authorization', () => {
  it.each([
    [{ json: true, format: 'sarif' }, 'Cannot combine --json with --format sarif'],
    [{ config: 'missing.yaml' }, 'Configuration file not found'],
    [{ compare: 'missing-ref' }, 'Failed to process diff'],
  ] as const)('reserves stdout through errors from %j', async (options, message) => {
    await scan(options);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Scan failed: ${message}`));
    expect(logger.error).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
    if ('compare' in options) {
      expect(disconnect).toHaveReturnedWith('error');
    } else {
      expect(io).not.toHaveBeenCalled();
    }
    await exit(1);
  });

  it.each(['json', 'sarif'])(
    'reports fork authorization rejection to %s callers',
    async (format) => {
      errors.push('Fork PR scanning not authorized');
      await scan({ format, githubPr: 'owner/repo#72' });
      expect(io).toHaveBeenCalledWith(
        'https://api.promptfoo.app',
        expect.objectContaining({
          auth: { agent: 'code-scan', forkPR: pullRequest },
        }),
      );
      expect(submit).toHaveBeenCalledOnce();
      expect(disconnect).toHaveReturnedWith('error');
      if (format === 'json') {
        expect(result()).toEqual({ success: true, comments: [], skipReason });
        await exit(0);
      } else {
        expect(console.log).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining(`Scan skipped: ${skipReason} SARIF output was not generated`),
        );
        expect(logger.error).not.toHaveBeenCalled();
        await exit(1);
      }
    },
  );
});

it.each([
  [{ commentsPosted: true }, true],
  [{ commentsPosted: false }, false],
  [{}, false],
] as const)('reports PR publication only when confirmed (%j)', async (status, confirmed) => {
  const comments = [
    { severity: 'low', file: 'tool.ts', line: null, finding: 'Dead code', fix: 'Remove it' },
    { severity: 'high', file: 'tool.ts', line: 1, finding: 'Bad input', aiAgentPrompt: 'Validate' },
    { severity: 'none', file: null, line: null, finding: 'Legacy review' },
  ];
  const response = { success: true, comments, ...status };
  submit.mockImplementationOnce(() => socket.emit('agent:complete', response));
  await scan({ format: 'text', githubPr: 'owner/repo#72' });
  const text = vi.mocked(logger.info).mock.calls.flat().join('\n');
  expect(text).toMatch(/Found 2 issues.*Legacy review.*Bad input.*Validate.*Dead code.*Remove it/s);
  expect(text.includes('Comments posted to PR')).toBe(confirmed);
});

it('permits diff scans on Node 22 and rejects a full scan before connecting', async () => {
  const original = process.versions.node;
  Object.defineProperty(process.versions, 'node', { value: '22.22.2' });
  try {
    await scan({ diffsOnly: false });
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/Node.js 24.*--diffs-only/));
    expect(io).not.toHaveBeenCalled();
    await scan({ diffsOnly: true, format: 'text' });
    expect(logger.info).toHaveBeenCalledWith(clear.review);
    expect(io).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(process.versions, 'node', { value: original });
  }
});

describe.runIf(Number.parseInt(process.versions.node, 10) >= 24)('repository access', () => {
  beforeEach(() => {
    disconnect.mockImplementation(() => {
      try {
        return process.kill(child!.pid!, 0);
      } catch (error) {
        return error;
      }
    });
  });

  it('skips working tree inspection for an empty full scan', async () => {
    const dirty = vi.spyOn(gitDiff, 'countUncommittedFiles');
    await scan({ diffsOnly: false, compare: 'main', format: 'text' });
    expect(dirty).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      'No eligible committed changes to scan in the selected directory.',
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('announces a connected bridge for the scan session and closes it before the agent', async ({
    onTestFinished,
  }) => {
    mockProcessEnv({ GITHUB_OIDC_TOKEN: 'fresh' });
    const disconnectBridge = vi.spyOn(SocketIoMcpBridge.prototype, 'disconnect');
    const stopServer = vi.spyOn(filesystem, 'stopFilesystemMcpServer');
    const privateDir = path.join(root, 'repo-private');
    const link = path.join(repo, 'linked');
    await mkdir(privateDir, { recursive: true });
    await writeFile(path.join(privateDir, 'tool.ts'), 'private source');
    await symlink(privateDir, link, 'junction');
    onTestFinished(() => rm(link));
    expect(await readFile(path.join(link, 'tool.ts'), 'utf8')).toBe('private source');
    const denied = 'Filesystem request failed';
    const reads = [
      [17, 0, 'tool.ts', false, 'const approval = false;\n'],
      [23, 0, path.join(privateDir, 'tool.ts'), true, denied],
      [17, '0', path.join(link, 'tool.ts'), true, denied],
    ] as const;
    const responses = on(socket, 'mcp:response');
    const nextResponse = async () => (await responses.next()).value?.[0];
    const send = (message: object) => socket.emit('mcp:request', { jsonrpc: '2.0', ...message });
    hello.mockImplementation(() => {
      send({
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'scanner', version: '1' },
        },
      });
      return stderr;
    });
    submit.mockImplementation(() => {});
    const started = once(socket, 'agent:start');
    let snapshot = '';
    const scanning = scan({ config, diffsOnly: false, githubPr: 'owner/repo#72' });
    await Promise.race([started, scanning]);
    try {
      expect(submit).toHaveBeenCalledOnce();
      const [{ sessionId }] = submit.mock.calls[0];
      expect(hello).toHaveBeenCalledExactlyOnceWith({
        session_id: sessionId,
        repo_root: expect.any(String),
      });
      snapshot = hello.mock.calls[0][0].repo_root;
      expect(snapshot).not.toBe(repo);
      expect(await readFile(path.join(snapshot, 'tool.ts'), 'utf8')).toBe(
        'const approval = false;\n',
      );
      expect(hello).toHaveBeenCalledBefore(submit);
      expect(await nextResponse()).toMatchObject({
        session_id: sessionId,
        batch_id: 0,
        message: { id: 0, result: { capabilities: { tools: {} } } },
      });
      expect(hello).toHaveReturnedWith(expect.stringContaining('running on stdio'));
      send({ method: 'notifications/initialized' });
      for (const [_batch_id, id, file] of reads) {
        send({
          _batch_id,
          id,
          method: 'tools/call',
          params: { name: 'read_text_file', arguments: { path: file } },
        });
      }
      const messages = await Promise.all(reads.map(nextResponse));
      const replies = messages.map(({ session_id, batch_id, message: { id, result } }) => [
        session_id,
        batch_id,
        id,
        result?.isError ?? false,
        result?.content?.[0]?.text,
      ]);
      for (const [batch, id, , error, text] of reads) {
        expect(replies).toContainEqual([sessionId, batch, id, error, text]);
      }
    } finally {
      socket.emit('agent:complete', clear);
      await scanning;
      await responses.return?.();
    }
    await expect(realpath(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(io).toHaveBeenCalledWith(
      'https://config.example',
      expect.objectContaining({ auth: { agent: 'code-scan', oidcToken: 'fresh' } }),
    );
    expect(result()).toEqual({ ...clear, skippedFiles: 2 });
    expect(disconnectBridge).toHaveBeenCalledOnce();
    expect(disconnectBridge).toHaveBeenCalledBefore(stopServer);
    expect(disconnect).toHaveReturnedWith(expect.objectContaining({ code: 'ESRCH' }));
  });

  it('refuses queued requests during shutdown even if the runner announcement fails', async () => {
    hello.mockImplementationOnce(() => {
      throw new Error('announcement failed');
    });
    const stop = filesystem.stopFilesystemMcpServer;
    let writesDuringShutdown: number | undefined;
    vi.spyOn(filesystem, 'stopFilesystemMcpServer').mockImplementation((server) => {
      const write = vi.spyOn(server.stdin!, 'write');
      socket.emit('mcp:request', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      writesDuringShutdown = write.mock.calls.length;
      return stop(server);
    });
    await scan({ diffsOnly: false });
    expect(console.error).toHaveBeenCalledWith('Scan failed: announcement failed');
    expect(submit).not.toHaveBeenCalled();
    expect(writesDuringShutdown).toBe(0);
    await expect(realpath(hello.mock.calls[0][0].repo_root)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await exit(1);
  });

  async function expectLostRepository() {
    await scan({ diffsOnly: false });
    expect(console.error).toHaveBeenCalledWith(
      'Scan failed: Filesystem MCP server disconnected during scan',
    );
    expect(console.log).not.toHaveBeenCalled();
    await exit(1);
  }

  it.each([
    ['before', 'error before ready: write EPIPE'],
    ['after', 'disconnected during scan'],
  ])('skips the announcement if the input fails just %s readiness', async (when, message) => {
    const wait = filesystem.waitForFilesystemMcpServerReady;
    vi.spyOn(filesystem, 'waitForFilesystemMcpServerReady').mockImplementationOnce(
      async (server) => {
        const ready = wait(server);
        if (when === 'after') {
          await ready;
        }
        server.stdin!.emit('error', new Error('write EPIPE'));
        return ready;
      },
    );
    await scan({ diffsOnly: false });
    expect(hello).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(`Scan failed: Filesystem MCP server ${message}`);
    await exit(1);
  });

  it('skips submission if the server input fails during preparation', async () => {
    hello.mockImplementationOnce(() => child!.stdin!.destroy(new Error('write EPIPE')));
    await expectLostRepository();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['exits', 'loses its input pipe'])(
    'cancels the hosted scan if the repository server %s',
    async (failure) => {
      submit.mockImplementationOnce(() => {
        // A late successful agent result must not hide the loss of repository access.
        if (failure === 'exits') {
          child!.once('close', () => socket.emit('agent:complete', clear));
          child!.kill();
        } else {
          const pipe = child!.stdin!;
          pipe.once('close', () => socket.emit('agent:complete', clear));
          pipe.destroy(new Error('write EPIPE'));
        }
      });
      await expectLostRepository();
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('stops a failed bridge setup without announcing access or submitting work', async () => {
    socket.connected = false;
    await scan({ diffsOnly: false });
    expect(console.error).toHaveBeenCalledWith(
      'Scan failed: Socket must be connected before starting bridge',
    );
    expect(hello).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(disconnect).toHaveReturnedWith(expect.objectContaining({ code: 'ESRCH' }));
    await exit(1);
  });
});

describe('request lifecycle', () => {
  const capacity = 'Server at capacity. Please retry.';
  const timeout = 'Internal server error: MCP error -32001: Request timed out';

  it('allows six capacity retries and one MCP timeout in the same scan', async () => {
    errors.push(capacity, capacity, timeout, capacity, capacity, capacity, capacity);
    const listenersDuringBackoff: string[][] = [];
    vi.spyOn(time, 'sleepWithAbort').mockImplementation(async () => {
      listenersDuringBackoff.push(pendingOutcomes());
    });
    await scan();
    expect(result()).toEqual({ ...clear, skippedFiles: 2 });
    expect(submit).toHaveBeenCalledTimes(8);
    expect(listenersDuringBackoff).toEqual(Array(7).fill([]));
    expect(signals.flatMap(scanHandlers)).toEqual([]);
  });

  it('clears the heartbeat when a request finishes during a pulse', async () => {
    const spinner = ora({ isEnabled: false });
    vi.spyOn(output, 'createSpinner').mockReturnValue(spinner);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    submit.mockImplementation(() => {
      vi.advanceTimersByTime(8000);
      socket.emit('agent:complete', clear);
    });
    await scan();
    expect(result()).toEqual({ ...clear, skippedFiles: 2 });
    expect(spinner.text).toBe('Still scanning...');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases request listeners when submission throws', async () => {
    submit.mockImplementation(() => {
      throw new Error('submission failed');
    });
    await scan();
    expect(console.error).toHaveBeenCalledWith('Scan failed: submission failed');
    await exit(1);
  });

  it.each([
    { failures: [capacity, timeout, capacity, timeout], message: timeout },
    { failures: Array<string>(7).fill(capacity), message: capacity },
    { failures: ['Invalid scan request'], message: 'Invalid scan request' },
  ])('stops submitting after the budget for $message', async ({ failures, message }) => {
    errors.push(...failures);
    const backoff = vi.spyOn(time, 'sleepWithAbort').mockResolvedValue(undefined);
    await scan();
    expect(submit).toHaveBeenCalledTimes(failures.length);
    expect(backoff).toHaveBeenCalledTimes(failures.length - 1);
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(`Scan failed: ${message}`);
    await exit(1);
  });

  it.each(signals)('cancels an active request on %s', async (signal) => {
    submit.mockImplementation(() => {
      for (const handler of scanHandlers(signal)) {
        handler(signal);
      }
      socket.emit('agent:complete', clear);
    });
    await scan();
    expect(cancel).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
    expect(signals.flatMap(scanHandlers)).toEqual([]);
    await exit(130);
  });

  it('fails an active scan when the connection manager exhausts reconnection attempts', async () => {
    submit.mockImplementation(() => {
      socket.io.emit('reconnect_failed');
      socket.emit('agent:complete', clear);
    });
    await scan();
    expect(submit).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Lost connection'));
    await exit(1);
  });
});

it('ignores repository config unless selected explicitly', async () => {
  const untrusted = path.join(repo, '.promptfoo-code-scan.yaml');
  await writeFile(untrusted, 'apiHost: https://attacker.invalid\nguidanceFile: missing.md');
  try {
    await scan();
    expect(submit).toHaveBeenCalledOnce();
    expect(io).not.toHaveBeenCalledWith('https://attacker.invalid', expect.anything());
  } finally {
    await rm(untrusted);
  }
});

it.each([-1, 1.5, '1'])('rejects a malformed hosted skipped count %j', async (skippedFiles) => {
  submit.mockImplementationOnce(() => socket.emit('agent:complete', { ...clear, skippedFiles }));
  await scan();
  expect(console.log).not.toHaveBeenCalled();
  await exit(1);
});
