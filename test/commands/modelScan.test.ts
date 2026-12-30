import { spawn } from 'node:child_process';
import { existsSync, type Stats, statSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { checkModelAuditInstalled, modelScanCommand } from '../../src/commands/modelScan';
import { getDb } from '../../src/database';
import { modelAuditsTable } from '../../src/database/tables';
import { cloudConfig } from '../../src/globalConfig/cloud';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import ModelAudit from '../../src/models/modelAudit';
import { checkModelAuditUpdates, getModelAuditCurrentVersion } from '../../src/updates';
import { fetchWithProxy } from '../../src/util/fetch/index';
import * as huggingface from '../../src/util/huggingfaceMetadata';
import { startModelAudit } from '../../src/util/modelAuditCliParser';
import {
  createMockChildProcess,
  type MockChildProcessOptions,
  modelAuditInvocation,
} from '../util/mockChildProcess';
import { createTempDir, removeTempDir } from '../util/utils';

import type { ModelAuditScanResults } from '../../src/types/modelAudit';

vi.mock('node:child_process');
vi.mock('../../src/logger');
vi.mock('../../src/updates');
vi.mock('../../src/util/fetch/index');

const clean = {
  duration: 215,
  bytes_scanned: 512,
  files_scanned: 1,
  total_checks: 1,
  passed_checks: 1,
  failed_checks: 0,
  has_errors: false,
  issues: [],
  checks: [],
};
const findings: ModelAuditScanResults = {
  ...clean,
  issues: [{ severity: 'warning', message: 'Review pickle' }],
  content_hash: 'fresh',
};

const filename = 'model.pkl';
const installed = vi.mocked(getModelAuditCurrentVersion);
const upload = vi.mocked(fetchWithProxy);
const remote = 'https://share.example.com';
const initialExitCode = process.exitCode;

async function scan(...args: string[]) {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  modelScanCommand(program);
  await program.parseAsync(['scan-model', ...args], { from: 'user' });
  return process.exitCode;
}

const invocation = () => modelAuditInvocation(vi.mocked(spawn).mock.calls[0][1]);

type ScannerReply = Omit<MockChildProcessOptions, 'stdoutData'> & {
  output?: ModelAuditScanResults | string;
  interrupt?: boolean;
};

function scanner({ output, interrupt, ...status }: ScannerReply = {}) {
  vi.mocked(spawn).mockImplementation((_command, args, options) => {
    const file = modelAuditInvocation(args).options.output;
    const bytes = typeof output === 'string' ? output : JSON.stringify(output);
    if (typeof file === 'string' && bytes !== undefined) {
      writeFileSync(file, bytes);
    }
    if (interrupt) {
      setImmediate(() => process.emit('SIGINT'));
    }
    const stdoutData = options?.stdio === 'inherit' || file ? undefined : bytes;
    return createMockChildProcess({ stdoutData, ...status });
  });
}

// Parse as the receiving CLI would, leaving unrelated flag order free to change.
function delegatedArgs() {
  const [binary, args, options] = vi.mocked(spawn).mock.calls[0];
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(binary).toBe('modelaudit');
  expect(options).toMatchObject({ stdio: 'inherit', env: { PROMPTFOO_DELEGATED: 'true' } });
  return modelAuditInvocation(args);
}

beforeAll(() => runDbMigrations());
beforeEach(async () => {
  await (await getDb()).delete(modelAuditsTable);
  installed.mockResolvedValue('0.2.19');
  vi.spyOn(cloudConfig, 'isEnabled').mockReturnValue(false);
  vi.spyOn(cloudConfig, 'getApiHost').mockReturnValue(remote);
  upload.mockResolvedValue(Response.json({ remoteId: 'remote' }));
  process.exitCode = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = initialExitCode;
});

it('exposes installation status and version via the command module', async () => {
  expect(await checkModelAuditInstalled()).toEqual({ installed: true, version: '0.2.19' });
  installed.mockResolvedValue(null);
  expect(await checkModelAuditInstalled()).toEqual({ installed: false, version: null });
});

it('blocks scans without paths', async () => {
  expect(await scan()).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('No paths'));
  expect(spawn).not.toHaveBeenCalled();
});

it('blocks scans without the installed scanner', async () => {
  installed.mockResolvedValue(null);
  expect(await scan(filename)).toBe(1);
  expect(checkModelAuditUpdates).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('not installed'));
  expect(spawn).not.toHaveBeenCalled();
});

it.each([
  ['--max-file-size', '500MB'],
  ['--jfrog-api-token', 'test-token'],
  ['--jfrog-access-token', 'test-token'],
  ['--registry-uri', 'https://example.com'],
])('rejects the removed flag %s before starting the scanner', async (flag, value) => {
  await expect(scan(filename, flag, value)).rejects.toMatchObject({
    code: 'commander.unknownOption',
  });
  expect(spawn).not.toHaveBeenCalled();
});

it.each([
  ['--format', 'xml'],
  ['--timeout', '0'],
  ['--timeout', '1m'],
  ['--max-size', '500'],
])('rejects %s %s without starting the scanner', async (flag, value) => {
  expect(await scan(filename, '--no-write', flag, value)).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Invalid model audit options'));
  expect(spawn).not.toHaveBeenCalled();
});

it('passes paths, repeated patterns and scan options to the scanner in no-write mode', async () => {
  scanner();
  vi.stubEnv('HF_TOKEN', 'test-token');
  vi.stubEnv('OPENAI_API_KEY', 'test-only');
  vi.stubEnv('OpenAI_Api_Key', 'test-only');
  const code = await scan(
    'small.pkl',
    'large model.pkl',
    '--no-write',
    '--share',
    '--blacklist',
    'unsafe',
    '--blacklist',
    'untested',
    '--format',
    'sarif',
    '--output',
    'report.sarif',
    '--timeout',
    '600',
    '--max-size',
    '1.5 GB',
    '--sbom',
    'bom.json',
    '--verbose',
    '--strict',
    '--dry-run',
    '--quiet',
    '--progress',
    '--stream',
    '--no-cache',
  );
  expect(code).toBe(0);
  const env = vi.mocked(spawn).mock.calls[0][2]?.env;
  expect(env?.HF_TOKEN).toBe('test-token');
  for (const key of ['OPENAI_API_KEY', 'OpenAI_Api_Key']) {
    expect(env?.[key]).toBeUndefined();
    expect(process.env[key]).toBe('test-only');
  }
  expect(delegatedArgs()).toEqual({
    command: 'scan',
    paths: ['small.pkl', 'large model.pkl'],
    options: {
      blacklist: ['unsafe', 'untested'],
      format: 'sarif',
      output: 'report.sarif',
      timeout: '600',
      'max-size': '1.5 GB',
      sbom: 'bom.json',
      verbose: true,
      strict: true,
      'dry-run': true,
      quiet: true,
      progress: true,
      stream: true,
      'no-cache': true,
    },
  });
});

it('passes a SARIF baseline as one argument and preserves the findings exit code', async () => {
  installed.mockResolvedValue('0.3.0');
  scanner({ exitCode: 1 });
  const baseline = 'previous scan.sarif';
  expect(
    await scan(filename, '--no-write', '--format', 'sarif', '--sarif-baseline', baseline),
  ).toBe(1);
  expect(delegatedArgs()).toMatchObject({
    paths: [filename],
    options: { format: 'sarif', 'sarif-baseline': baseline },
  });
  expect(logger.error).not.toHaveBeenCalled();
  expect(await ModelAudit.count()).toBe(0);
});

it.each([
  ['persisted scans', ['--format', 'sarif']],
  ['JSON output', ['--no-write', '--format', 'json']],
  ['dry runs', ['--no-write', '--format', 'sarif', '--dry-run']],
  ['scanner listings', ['--no-write', '--format', 'sarif', '--list-scanners']],
] as const)('rejects a SARIF baseline for %s', async (_mode, args) => {
  expect(await scan(filename, ...args, '--sarif-baseline', 'previous.sarif')).toBe(2);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('--sarif-baseline'));
  expect(spawn).not.toHaveBeenCalled();
});

it('delegates repeated scanner selection with text and timeout defaults', async () => {
  scanner();
  installed.mockResolvedValue('0.2.20');
  await scan(
    filename,
    '--no-write',
    '--scanners',
    'pickle,tf_savedmodel',
    '--scanners',
    'PickleScanner',
    '--exclude-scanner',
    'weight_distribution',
  );
  expect(delegatedArgs()).toEqual({
    command: 'scan',
    paths: [filename],
    options: {
      format: 'text',
      timeout: '300',
      scanners: ['pickle,tf_savedmodel', 'PickleScanner'],
      'exclude-scanner': ['weight_distribution'],
    },
  });
});

it('lists scanners without a path or scan timeout', async () => {
  scanner();
  expect(await scan('--list-scanners', '--format', 'json')).toBe(0);
  expect(checkModelAuditUpdates).toHaveBeenCalledExactlyOnceWith('0.2.19');
  expect(delegatedArgs()).toEqual({
    command: 'scan',
    paths: [],
    options: { format: 'json', 'list-scanners': true },
  });
});

it('passes findings through without contaminating JSON or logging process failure', async () => {
  scanner({ exitCode: 1, output: findings });
  expect(await scan(filename, '--no-write', '--scanners', 'pickle', '--format', 'json')).toBe(1);
  expect(delegatedArgs().options.format).toBe('json');
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
  expect(await ModelAudit.count()).toBe(0);
});

it('propagates a fatal scanner exit', async () => {
  scanner({ exitCode: 2 });
  expect(await scan(filename, '--no-write')).toBe(2);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('code 2'));
});

it('reports launch failure even if a close event follows', async () => {
  scanner({ error: new Error('spawn failed'), output: clean });
  expect(await scan(filename)).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('spawn failed'));
  expect(await ModelAudit.count()).toBe(0);
});

it('escalates a cancelled scan once when it ignores termination', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  scanner({ exitCode: 0 });
  const { cancel, result } = startModelAudit([filename]);
  cancel('SIGTERM');
  cancel('SIGINT');
  vi.advanceTimersByTime(5_000);
  expect(vi.mocked(spawn).mock.results[0].value.kill.mock.calls).toEqual([
    ['SIGTERM'],
    ['SIGKILL'],
  ]);
  await expect(result).resolves.toMatchObject({ signal: 'SIGTERM' });
});

it('forwards an interrupt and discards the report even if the scanner exits cleanly', async () => {
  scanner({ interrupt: true, output: clean, exitCode: 0 });
  expect(await scan(filename)).toBe(1);
  expect(await ModelAudit.count()).toBe(0);
  expect(vi.mocked(spawn).mock.results[0].value.kill).toHaveBeenCalledWith('SIGINT');
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('SIGINT'));
});

describe.each([
  { mode: 'passthrough', args: ['--no-write'], version: '0.2.20', termination: 'SIGTERM' },
  { mode: 'captured stdout', args: [], version: '0.2.19', termination: 'SIGKILL' },
  { mode: 'temporary file', args: [], version: '0.2.20', termination: 'SIGINT' },
] as const)('$mode', ({ args, version, termination }) => {
  it.each([
    [termination, termination],
    [undefined, 'without an exit code'],
  ] as const)(
    'rejects clean output after a close with null status and signal %s',
    async (signal, reason) => {
      installed.mockResolvedValue(version);
      scanner({ output: clean, exitCode: null, signal });
      expect(await scan(filename, ...args)).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(reason));
      expect(await ModelAudit.count()).toBe(0);
    },
  );
});

it.each([
  { exitCode: 0, output: '', expected: 1, error: 'No output received from model scan' },
  { exitCode: 2, output: clean, expected: 2, error: 'Model scan process exited with code 2' },
  { exitCode: 0, output: clean, expected: 0, error: null },
])(
  'reports scanner stderr only for failed or missing stdout ($expected)',
  async ({ exitCode, output, expected, error }) => {
    scanner({ exitCode, output, stderrData: 'scanner diagnostic' });
    expect(await scan(filename)).toBe(expected);
    expect(vi.mocked(logger.error).mock.calls).toEqual(
      error ? [[error], ['scanner diagnostic']] : [],
    );
  },
);

it('preserves UTF-8 findings split across stdout chunks', async () => {
  installed.mockResolvedValue('0.2.19');
  const results = { ...clean, issues: [{ severity: 'info', message: 'étiquette' }] };
  const bytes = Buffer.from(JSON.stringify(results));
  const split = bytes.indexOf('é') + 1;
  vi.mocked(spawn).mockImplementation(() =>
    createMockChildProcess({
      stdoutData: [bytes.subarray(0, split), bytes.subarray(split)],
    }),
  );
  expect(await scan(filename)).toBe(0);
  expect(await ModelAudit.getMany()).toMatchObject([{ results }]);
});

it('persists critical findings from stdout and fails the command despite a zero scanner exit', async () => {
  const results: ModelAuditScanResults = {
    ...clean,
    issues: [{ severity: 'critical', message: 'unsafe' }],
  };
  scanner({ output: results });
  expect(await scan(filename, '--name', 'Review')).toBe(1);
  expect(invocation().options.output).toBeUndefined();
  expect(await ModelAudit.getMany()).toMatchObject([
    { modelPath: filename, name: 'Review', scannerVersion: '0.2.19', hasErrors: true, results },
  ]);
});

it.each([
  [
    'a failed check',
    { ...clean, checks: [{ name: 'pickle', status: 'failed', message: 'unsafe' }] },
  ],
  ['an operational error', { ...clean, has_errors: true }],
  ['an error issue', { ...clean, issues: [{ severity: 'error', message: 'unsafe' }] }],
  ['a nonzero failure count', { ...clean, passed_checks: 0, failed_checks: 1 }],
] satisfies Array<[string, ModelAuditScanResults]>)(
  'persists %s from the temporary file despite a zero scanner exit',
  async (_, results) => {
    installed.mockResolvedValue('0.2.20');
    scanner({ output: results });
    expect(await scan(filename)).toBe(1);
    const args = delegatedArgs();
    expect(args.options.format).toBe('json');
    expect(existsSync(path.dirname(args.options.output as string))).toBe(false);
    expect(await ModelAudit.getMany()).toMatchObject([{ hasErrors: true, results }]);
  },
);

it('cleans up separate private directories when concurrent scans produce no report', async () => {
  installed.mockResolvedValue('1.2');
  const signals = ['SIGINT', 'SIGTERM', 'exit'] as const;
  const listeners = () => signals.map((signal) => process.listeners(signal));
  const original = listeners();
  const directories = new Map<string, Stats>();
  vi.mocked(spawn).mockImplementation((_command, args) => {
    const dir = path.dirname(modelAuditInvocation(args).options.output as string);
    directories.set(dir, statSync(dir));
    return createMockChildProcess();
  });
  expect(await Promise.all([scan('one.pkl'), scan('two.pkl')])).toEqual([1, 1]);
  expect(listeners()).toEqual(original);
  expect(directories.size).toBe(2);
  for (const [dir, stat] of directories) {
    expect(path.dirname(dir)).toBe(os.tmpdir());
    expect(stat.isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o077).toBe(0);
    }
    expect(existsSync(dir)).toBe(false);
  }
  const missing = expect.stringContaining('Failed to read scan results');
  expect(vi.mocked(logger.error).mock.calls).toEqual([[missing], [missing]]);
  expect(await ModelAudit.count()).toBe(0);
});

it('retains the stdout audit if writing the requested report fails', async () => {
  installed.mockResolvedValue('unknown');
  scanner({ output: clean });
  expect(await scan(filename, '-o', os.tmpdir())).toBe(1);
  expect(invocation().options.output).toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to save results'));
  expect(await ModelAudit.getMany()).toMatchObject([{ results: clean }]);
});

it.each([
  ['not JSON', 'Failed to parse'],
  ['{}', 'Failed to parse'],
  [' \n\t', 'No output'],
])('rejects invalid temporary results %j', async (output, message) => {
  installed.mockResolvedValue('0.2.20');
  scanner({ output });
  expect(await scan(filename)).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(message));
  expect(await ModelAudit.count()).toBe(0);
});

it('writes the requested report and keeps informational results clean', async () => {
  installed.mockResolvedValue('0.10.0');
  const results: ModelAuditScanResults = {
    ...clean,
    issues: [{ severity: 'info', message: 'étiquette' }],
  };
  scanner({ output: results });
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const report = path.join(dir, 'chosen report.json');
  writeFileSync(report, '{}');
  expect(await scan(filename, '-o', report)).toBe(0);
  expect(JSON.parse(await fs.readFile(report, 'utf8'))).toEqual(results);
  expect(logger.error).not.toHaveBeenCalled();
  const file = delegatedArgs().options.output as string;
  expect(path.extname(file)).toBe('.json');
  expect(existsSync(path.dirname(file))).toBe(false);
  expect(await ModelAudit.getMany()).toMatchObject([{ hasErrors: false, results }]);
});

describe('mutable Hugging Face aliases', () => {
  const modelId = 'owner/repo';
  const alias = 'hf://owner/repo';
  const metadata = { modelId, sha: 'current', lastModified: '2026-01-02', author: 'owner' };
  async function prior(fields: Partial<Parameters<typeof ModelAudit.create>[0]> = {}) {
    const row = new ModelAudit({
      id: 'prior',
      modelId,
      modelPath: alias,
      revisionSha: 'current',
      scannerVersion: '0.2.19',
      results: clean,
      ...fields,
    });
    await row.save();
    return row;
  }

  beforeEach(() => {
    vi.spyOn(huggingface, 'getHuggingFaceMetadata').mockResolvedValue(metadata);
    scanner({ output: findings });
  });

  const fresh = {
    modelId,
    revisionSha: 'current',
    results: findings,
    contentHash: 'fresh',
    hasErrors: true,
    scannerVersion: '0.2.19',
  };

  it.each([
    ['same version', { scannerVersion: '0.2.19' }],
    ['older version', { scannerVersion: '0.2.10' }],
    ['unversioned scan', { scannerVersion: undefined }],
    ['filtered scan', { metadata: { options: { scanners: ['pickle'] } } }],
  ] as const)('refreshes the stored revision for %s', async (_, fields) => {
    const { id } = await prior(fields);
    expect(await scan(alias)).toBe(1);
    expect(await ModelAudit.getMany()).toMatchObject([{ ...fresh, id }]);
    const args = vi.mocked(spawn).mock.calls[0][1];
    expect(args).not.toContain('--scanners');
    expect(args).not.toContain('--exclude-scanner');
  });

  it('keeps --force local and forwards --no-cache for a matching revision', async () => {
    const { id } = await prior();
    expect(await scan(alias, '--force', '--no-cache')).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    const { options } = invocation();
    expect(options).not.toHaveProperty('force');
    expect(options['no-cache']).toBe(true);
    expect(await ModelAudit.getMany()).toMatchObject([{ ...fresh, id }]);
  });

  it('runs a selected scanner on the cached revision and saves the new scope', async () => {
    const { id } = await prior();
    expect(await scan(alias, '--scanners', 'pickle')).toBe(1);
    expect(invocation().options.scanners).toEqual(['pickle']);
    expect(await ModelAudit.getMany()).toMatchObject([
      {
        ...fresh,
        id,
        metadata: { options: { scanners: ['pickle'] } },
      },
    ]);
  });

  it('keeps repositories with the same revision separate', async () => {
    const other = await prior({ modelId: 'other/repo', modelPath: 'hf://other/repo' });
    expect(await scan(alias, '--force')).toBe(1);
    expect(await ModelAudit.findById(other.id)).toMatchObject({
      modelId: 'other/repo',
      results: clean,
    });
    expect(await ModelAudit.findByRevision(modelId, 'current')).toMatchObject({
      ...fresh,
      modelSource: 'huggingface',
    });
  });

  it.each(['metadata error', 'lookup error'])(
    'recovers the revision after a pre-scan %s',
    async (failure) => {
      const error = new Error('unavailable');
      if (failure === 'lookup error') {
        vi.spyOn(ModelAudit, 'findByRevision').mockRejectedValueOnce(error);
      } else {
        vi.mocked(huggingface.getHuggingFaceMetadata).mockRejectedValueOnce(error);
      }
      expect(await scan(alias)).toBe(1);
      expect(await ModelAudit.getMany()).toMatchObject([fresh]);
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it('updates matching content from a different revision', async () => {
    const { id } = await prior({ revisionSha: 'previous', contentHash: 'fresh' });
    expect(await scan(alias)).toBe(1);
    expect(await ModelAudit.getMany()).toMatchObject([{ ...fresh, id, revisionSha: 'previous' }]);
  });

  it('keeps the cached revision when the post-scan lookup fails', async () => {
    const { id } = await prior();
    vi.mocked(huggingface.getHuggingFaceMetadata)
      .mockResolvedValueOnce(metadata)
      .mockRejectedValueOnce(new Error('unavailable'));
    expect(await scan(alias)).toBe(1);
    expect(await ModelAudit.getMany()).toMatchObject([{ ...fresh, id }]);
  });

  it('keeps the old record when the revision matches but the scanned bytes changed', async () => {
    const old = await prior({ contentHash: 'previous' });
    expect(await scan(alias)).toBe(1);
    expect(await ModelAudit.findByRevision(modelId, null, 'fresh')).toMatchObject({
      ...fresh,
      revisionSha: null,
    });
    expect(await ModelAudit.findById(old.id)).toMatchObject({
      results: clean,
      contentHash: 'previous',
    });
  });

  it('leaves the revision unassigned when the alias moves during a first scan', async () => {
    vi.mocked(huggingface.getHuggingFaceMetadata).mockResolvedValueOnce({
      ...metadata,
      sha: 'before',
    });
    expect(await scan(alias)).toBe(1);
    expect(await ModelAudit.getMany()).toMatchObject([{ ...fresh, revisionSha: null }]);
  });

  it.each([null, 'previous'])(
    'shares only the new content without attributing it to either revision of a moving alias (prior hash: %s)',
    async (contentHash) => {
      const old = await prior({ contentHash: contentHash ?? undefined });
      vi.mocked(huggingface.getHuggingFaceMetadata)
        .mockResolvedValueOnce(metadata)
        .mockResolvedValue({ ...metadata, sha: 'after' });
      vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', remote);
      expect(await scan(alias, '--share')).toBe(1);
      expect(await ModelAudit.findById(old.id)).toMatchObject({
        revisionSha: 'current',
        contentHash,
        results: clean,
      });
      const saved = await ModelAudit.findByRevision(modelId, null, 'fresh');
      expect(saved).toMatchObject({ ...fresh, revisionSha: null });
      expect(upload).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(upload.mock.calls[0][1]?.body))).toMatchObject({
        scanId: saved?.id,
        revisionSha: null,
        modelId,
        contentHash: 'fresh',
        results: findings,
      });
    },
  );
});

it('uploads by default when cloud is enabled', async () => {
  scanner({ output: clean });
  vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
  expect(await scan(filename)).toBe(0);
  expect(upload).toHaveBeenCalledExactlyOnceWith(
    remote + '/api/v1/model-audits/share',
    expect.objectContaining({ method: 'POST' }),
  );
});

it.each([
  {
    reason: 'disabled globally',
    cloud: true,
    args: ['--share'],
    env: { PROMPTFOO_DISABLE_SHARING: 'true' },
  },
  { reason: 'opted out of cloud', cloud: true, args: ['--no-share'], env: {} },
  {
    reason: 'custom host without opt-in',
    cloud: false,
    args: [],
    env: { PROMPTFOO_REMOTE_API_BASE_URL: remote },
  },
  { reason: 'opted in without a host', cloud: false, args: ['--share'], env: {} },
])('saves locally without uploading when $reason', async ({ cloud, args, env }) => {
  scanner({ output: clean });
  vi.mocked(cloudConfig.isEnabled).mockReturnValue(cloud);
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  expect(await scan(filename, ...args)).toBe(0);
  expect(await ModelAudit.getMany()).toMatchObject([{ modelPath: filename, results: clean }]);
  expect(upload).not.toHaveBeenCalled();
});
