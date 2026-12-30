import { EventEmitter, once } from 'node:events';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'child_process';
import type { ChildProcess } from 'node:child_process';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../../src/database';
import { modelAuditsTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import ModelAudit from '../../../src/models/modelAudit';
import { modelAuditRouter } from '../../../src/server/routes/modelAudit';
import { createApp } from '../../../src/server/server';
import { ModelAuditSchemas } from '../../../src/types/api/modelAudit';
import { checkModelAuditInstalled } from '../../../src/util/modelAuditInstall';
import {
  createMockChildProcess,
  type MockChildProcessOptions,
  modelAuditInvocation,
} from '../../util/mockChildProcess';
import { setupTestServer } from '../../util/testServer';
import { createDeferred } from '../../util/utils';

vi.mock('child_process');
vi.mock('../../../src/util/modelAuditInstall', () => ({ checkModelAuditInstalled: vi.fn() }));

const api = setupTestServer(createApp, runDbMigrations);
const root = '/api/model-audit/';
const scans = root + 'scans';
const catalog = root + 'scanners';
const installation = root + 'check-installed';
const missing = { installed: false, version: null };
const installed = { installed: true, version: '0.2.30' };
const check = vi.mocked(checkModelAuditInstalled);
// Only the path lookup touches disk. The child supplies the scan bytes.
const filename = 'package.json';
const absolute = path.resolve(filename);
const absent = 'missing-model-asset.pkl';
const scan = (body: object = {}) => api.post(root + 'scan').send({ paths: [filename], ...body });
const clean = {
  total_checks: 5,
  passed_checks: 5,
  failed_checks: 0,
  files_scanned: 1,
  bytes_scanned: 9,
  has_errors: false,
  issues: [],
  checks: [],
  content_hash: 'sha256:abc123',
};
const output = JSON.stringify(clean);
const terminated = { signal: 'SIGTERM' } as const;
function child(options: MockChildProcessOptions = {}) {
  vi.mocked(spawn).mockImplementation(() =>
    createMockChildProcess({ stdoutData: output, ...options }),
  );
}
const delegated = expect.objectContaining({
  env: expect.objectContaining({ PROMPTFOO_DELEGATED: 'true' }),
});

beforeEach(async () => {
  await (await getDb()).delete(modelAuditsTable);
  check.mockResolvedValue(installed);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('reports installation with the working directory and handles detection failures', async () => {
  await api.get(installation).expect(200, { ...installed, cwd: process.cwd() });
  check.mockRejectedValue(new Error('pip not found'));
  await api.get(installation).expect(200, { ...missing, cwd: process.cwd() });
});

it('reports missing installation and blocks both child commands', async () => {
  check.mockResolvedValue(missing);
  await api.get(installation).expect(200, { ...missing, cwd: process.cwd() });
  const list = await api.get(catalog).expect(400);
  const run = await scan().expect(400);
  expect(list.body.error).toContain('ModelAudit is not installed');
  expect(run.body.error).toContain('ModelAudit is not installed');
  expect(spawn).not.toHaveBeenCalled();
});

const scanner = {
  id: 'pickle',
  class: 'PickleScanner',
  description: 'Scans pickle files',
  extensions: ['.pkl'],
  dependencies: [],
};
const minimal = { id: 'onnx', extra: { severity: 'high' } };
const catalogJson = JSON.stringify({ scanners: [scanner, minimal], raw: true });
it('lists scanners via the delegated CLI', async () => {
  child({ stdoutData: catalogJson });
  const response = await api.get(catalog).expect(200);
  expect(response.body).toMatchObject({
    scanners: [
      scanner,
      { ...minimal, class: '', description: '', extensions: [], dependencies: [] },
    ],
    raw: true,
  });
  expect(spawn).toHaveBeenCalledWith('modelaudit', expect.any(Array), delegated);
  expect(modelAuditInvocation(vi.mocked(spawn).mock.calls[0][1])).toEqual({
    command: 'scan',
    paths: [],
    options: { format: 'json', 'list-scanners': true },
  });
});

it('returns the scanner catalog after the JSON parser consumes the request', async () => {
  child({ stdoutData: catalogJson });
  const response = await api.get(catalog).send({}).timeout({ deadline: 1000 }).expect(200);
  expect(response.body.scanners).toHaveLength(2);
});

it.each([
  ['unsuccessful exit', { exitCode: 2, stdoutData: catalogJson }],
  ['terminated via signal', { ...terminated, stdoutData: catalogJson }],
  ['malformed output', { stdoutData: 'not json' }],
] as const)('rejects a catalog with %s', async (_reason, options) => {
  child(options);
  await api.get(catalog).expect(500, { error: 'Failed to list ModelAudit scanners' });
});

it('classifies a relative file, home directory and missing path', async () => {
  const info = (path: string) => api.post(root + 'check-path').send({ path });
  await info(filename).expect(200, {
    exists: true,
    type: 'file',
    name: filename,
    absolutePath: absolute,
  });
  const home = await info('  ~/  ').expect(200);
  expect(home.body).toMatchObject({
    exists: true,
    type: 'directory',
    name: path.basename(os.homedir()),
  });
  expect(path.resolve(home.body.absolutePath)).toBe(path.resolve(os.homedir()));
  await info(absent).expect(200, { exists: false, type: null });
  await info('   ').expect(400);
});

describe('scanning', () => {
  it.each([
    ['scan', 'preflight'],
    ['scan', 'close'],
    ['scan', 'error'],
    ['scan', 'persistence'],
    ['scanners', 'preflight'],
    ['scanners', 'close'],
    ['scanners', 'error'],
  ] as const)(
    'ignores /%s %s completion after the client disconnects',
    async (endpoint, terminalEvent) => {
      const isCatalog = endpoint === 'scanners';
      const preflightStarted = createDeferred<void>();
      const preflight = createDeferred<{ installed: boolean; version: string }>();
      const installation = { installed: true, version: '0.2.30' };
      if (terminalEvent === 'preflight') {
        check.mockImplementation(() => {
          preflightStarted.resolve();
          return preflight.promise;
        });
      } else {
        check.mockResolvedValue(installation);
      }
      const pendingSave = createDeferred<Awaited<ReturnType<typeof ModelAudit.create>>>();
      const saveStarted = createDeferred<void>();
      const savedAudit = {
        id: 'disconnected-scan',
      } as Awaited<ReturnType<typeof ModelAudit.create>>;
      const createSpy = vi.spyOn(ModelAudit, 'create').mockImplementation(async () => {
        saveStarted.resolve();
        return terminalEvent === 'persistence' ? pendingSave.promise : savedAudit;
      });
      const catalogParseSpy = vi.spyOn(ModelAuditSchemas.ListScanners.Response, 'parse');
      const responseParseSpy = vi.spyOn(ModelAuditSchemas.Scan.Response, 'parse');
      const errorParseSpy = vi.spyOn(ModelAuditSchemas.Scan.ErrorResponse, 'parse');
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
      });
      const spawned = createDeferred<void>();
      vi.mocked(spawn).mockImplementation(() => {
        spawned.resolve();
        return child as unknown as ChildProcess;
      });
      const disconnected = createDeferred<void>();
      const app = express();
      app.use(express.json());
      app.use((_req, res, next) => {
        res.once('close', disconnected.resolve);
        next();
      });
      app.use('/api/model-audit', modelAuditRouter);
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a loopback address');
      }
      const request = httpRequest({
        host: '127.0.0.1',
        port: address.port,
        method: isCatalog ? 'GET' : 'POST',
        path: root + endpoint,
        headers: { 'Content-Type': 'application/json' },
      });
      request.on('error', () => {});

      try {
        request.end(isCatalog ? undefined : JSON.stringify({ paths: [absolute] }));
        await (terminalEvent === 'preflight' ? preflightStarted.promise : spawned.promise);
        child.stdout.end(isCatalog ? catalogJson : output);
        if (terminalEvent === 'persistence') {
          child.emit('close', 0);
          await saveStarted.promise;
        }
        // The request body has completed; closing the response connection must
        // still cancel the scan even though IncomingMessage.close already fired.
        request.destroy();
        await disconnected.promise;
        if (terminalEvent === 'preflight') {
          preflight.resolve(installation);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(vi.mocked(spawn).mock.calls.length).toBe(0);
        } else if (terminalEvent === 'close') {
          child.emit('close', 0);
        } else if (terminalEvent === 'error') {
          child.emit('error', new Error('modelaudit exited after disconnect'));
        } else {
          pendingSave.resolve(savedAudit);
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(createSpy).toHaveBeenCalledTimes(terminalEvent === 'persistence' ? 1 : 0);
        expect(catalogParseSpy).not.toHaveBeenCalled();
        expect(responseParseSpy).not.toHaveBeenCalled();
        expect(errorParseSpy).not.toHaveBeenCalled();
        if (terminalEvent === 'preflight' || terminalEvent === 'persistence') {
          // The scanner has either not started or already exited.
          expect(child.kill).not.toHaveBeenCalled();
        } else {
          expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
        }
      } finally {
        request.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        createSpy.mockRestore();
        catalogParseSpy.mockRestore();
        responseParseSpy.mockRestore();
        errorParseSpy.mockRestore();
      }
    },
  );

  it('persists by default when options are absent, including scanner and artifact provenance', async () => {
    child();
    const response = await scan().expect(200);
    expect(response.body).toMatchObject({
      auditId: expect.any(String),
      persisted: true,
      ...clean,
      rawOutput: output,
    });
    const detail = await api.get(scans + '/' + response.body.auditId).expect(200);
    expect(detail.body).toMatchObject({
      modelPath: absolute,
      results: { ...clean, rawOutput: output },
      contentHash: 'sha256:abc123',
      scannerVersion: '0.2.30',
      hasErrors: false,
    });
  });

  it('returns a completed scan without an audit ID when persistence fails', async () => {
    child();
    const save = vi
      .spyOn(ModelAudit, 'create')
      .mockRejectedValueOnce(new Error('storage unavailable'));
    const response = await scan({ paths: [absolute] }).expect(200);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelPath: absolute }));
    expect(response.body).toMatchObject({ ...clean, rawOutput: output, persisted: false });
    expect(response.body).not.toHaveProperty('auditId');
  });

  it('applies the zero timeout default and forwards and saves the scanner and size options', async () => {
    child();
    const selected = {
      scanners: ['pickle,tf_savedmodel'],
      excludeScanner: ['weight_distribution'],
    };
    const paths = [' ', filename];
    const response = await scan({
      paths,
      options: { ...selected, maxFileSize: '500MB', timeout: 0 },
    }).expect(200);
    expect(spawn).toHaveBeenCalledWith('modelaudit', expect.any(Array), delegated);
    expect(modelAuditInvocation(vi.mocked(spawn).mock.calls[0][1])).toMatchObject({
      command: 'scan',
      paths: [absolute],
      options: {
        scanners: ['pickle,tf_savedmodel'],
        'exclude-scanner': ['weight_distribution'],
        'max-size': '500MB',
        timeout: '3600',
        format: 'json',
      },
    });
    const detail = await api.get(scans + '/' + response.body.auditId).expect(200);
    expect(detail.body.metadata).toMatchObject({
      paths: [absolute],
      originalPaths: paths,
      options: { ...selected, maxSize: '500MB' },
    });
  });

  it('rejects unsupported options and invalid paths before starting a scan', async () => {
    const removed = await scan({ options: { maxTotalSize: '2GB' } }).expect(400);
    expect(removed.body.error).toContain('maxTotalSize is no longer supported');
    await scan({ options: { timeout: -1 } }).expect(400);
    await scan({ options: { format: 'xml' } }).expect(400);
    for (const paths of [[], 'invalid', [' ', '\n']]) {
      await scan({ paths }).expect(400);
    }
    const noFile = await scan({ paths: [filename, absent] }).expect(400);
    expect(noFile.body.error).toContain('Path does not exist: ' + absent);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['incomplete JSON', { stdoutData: '{}' }, 'Failed to parse scan results'],
    ['empty output', { stdoutData: ' ' }, 'No output'],
    ['signal with valid output', terminated, 'terminated by signal SIGTERM'],
    ['absent exit status', { exitCode: null }, 'without an exit code'],
    ['unknown scanner error', { exitCode: 2, stderrData: 'private-marker' }, 'exit code 2'],
  ] as const)('never persists a clean scan after %s', async (_reason, options, message) => {
    child(options);
    const res = await scan().expect(500);
    expect(res.body.error).toContain(message);
    expect(res.text).not.toContain('private-marker');
    expect(await ModelAudit.count()).toBe(0);
  });

  it.each([
    ['Access denied', 'permission_error', /permission/i],
    ['No such file or directory', 'file_not_found', /not found/i],
    ['MemoryError', 'memory_error', /memory/i],
    ['Timed out', 'timeout_error', /timed out/i],
    ['Malformed pickle', 'invalid_model', /malformed/i],
    ['Unsupported format', 'unsupported_format', /unsupported/i],
    ['Connection reset', 'network_error', /network/i],
    ['No space left on device', 'disk_space_error', /disk space/i],
    ['Wrong Python version', 'python_version_error', /python version/i],
    ['Usage: scan. Try --help. No such option', 'invalid_option_error', /option/i],
    ['Usage: scan. Try --help', 'usage_error', /syntax/i],
  ] as const)(
    'reports %s without exposing scanner stderr or saving its clean stdout',
    async (stderr, type, message) => {
      child({ exitCode: 2, stderrData: stderr + ' private-marker' });
      const res = await scan().expect(500);
      expect(res.body).toMatchObject({
        type,
        error: expect.stringMatching(message),
        suggestion: expect.stringMatching(/\S/),
      });
      expect(res.text).not.toContain('private-marker');
      expect(res.text).not.toContain(clean.content_hash);
      expect(await ModelAudit.count()).toBe(0);
    },
  );

  it('decodes findings split across UTF-8 chunks on exit 1 and respects persist=false', async () => {
    const message = 'cafe\u0301';
    const findings = {
      ...clean,
      passed_checks: 4,
      failed_checks: 1,
      has_errors: true,
      issues: [{ severity: 'critical', message }],
      checks: [{ name: 'pickle', status: 'failed', message }],
    };
    const bytes = Buffer.from(JSON.stringify(findings));
    const split = bytes.indexOf(Buffer.from('\u0301')) + 1;
    child({ exitCode: 1, stdoutData: [bytes.subarray(0, split), bytes.subarray(split)] });
    const response = await scan({ options: { persist: false } }).expect(200);
    expect(response.body).toMatchObject({
      persisted: false,
      issues: [{ message }],
      checks: [{ message }],
      has_errors: true,
    });
    expect(await ModelAudit.count()).toBe(0);
  });

  it('sends one response when error then close fire and error DTO parsing throws', async () => {
    child({ error: new Error('ENOENT'), exitCode: 1 });
    vi.spyOn(ModelAuditSchemas.Scan.ErrorResponse, 'parse').mockImplementationOnce(() => {
      throw new Error('invalid error DTO');
    });
    await scan().timeout({ deadline: 1000 }).expect(500, { error: 'ModelAudit command not found' });
    // The second event carries valid output. It must not commit a scan after the failure.
    expect(await ModelAudit.count()).toBe(0);
  });

  it('falls back to an error envelope if the success DTO cannot be serialized', async () => {
    child();
    vi.spyOn(ModelAuditSchemas.Scan.Response, 'parse').mockImplementationOnce(() => {
      throw new Error('bad scan response DTO');
    });
    await scan({ options: { persist: false } })
      .timeout({ deadline: 1000 })
      .expect(500, { error: 'Error processing scan results' });
  });
});

describe('history', () => {
  const provenance = {
    modelId: 'owner/model',
    revisionSha: 'abc123',
    contentHash: 'sha256:def456',
    modelSource: 'huggingface' as const,
    sourceLastModified: 1714176000000,
    scannerVersion: '0.2.30',
  };
  async function seed() {
    const record = (
      id: string,
      name: string,
      createdAt: number,
      totalChecks: number,
      failedChecks = 0,
    ) => ({
      id,
      name,
      modelPath: id + '.pkl',
      createdAt,
      totalChecks,
      passedChecks: totalChecks - failedChecks,
      failedChecks,
      results: {
        ...clean,
        total_checks: totalChecks,
        passed_checks: totalChecks - failedChecks,
        failed_checks: failedChecks,
      },
    });
    await new ModelAudit(record('b', 'Same', 100, 6, 1)).save();
    // Before #9050 a failed check alone left hasErrors false.
    await new ModelAudit({
      ...record('a', 'Same', 300, 8, 1),
      ...provenance,
      hasErrors: false,
      results: { total_checks: 8, passed_checks: 7, failed_checks: 1 },
    }).save();
    await new ModelAudit(record('c', 'Different', 200, 7)).save();
  }
  async function list(query: object = {}) {
    const response = await api.get(scans).query(query).expect(200);
    return { ...response.body, scans: response.body.scans.map((row: { id: string }) => row.id) };
  }
  it('paginates the filtered selection with a stable ID tie-breaker in both directions', async () => {
    expect(await list()).toMatchObject({ scans: [], total: 0, limit: 100, offset: 0 });
    await seed();
    expect(await list()).toMatchObject({ scans: ['a', 'c', 'b'], total: 3 });
    expect(await list({ search: 'Same', sort: 'name', order: 'asc', offset: 1, limit: 1 })).toEqual(
      { scans: ['b'], total: 2, offset: 1, limit: 1 },
    );
    expect((await list({ sort: 'name', order: 'asc' })).scans).toEqual(['c', 'a', 'b']);
    expect((await list({ sort: 'name', order: 'desc' })).scans).toEqual(['b', 'a', 'c']);
    expect((await list({ sort: 'id', order: 'asc' })).scans).toEqual(['a', 'b', 'c']);
    expect((await list({ sort: 'hasErrors', order: 'desc' })).scans).toEqual(['b', 'c', 'a']);
    expect((await list({ sort: 'failedChecks', order: 'asc' })).scans).toEqual(['c', 'a', 'b']);
    expect((await list({ sort: 'totalChecks', order: 'asc' })).scans).toEqual(['b', 'c', 'a']);
  });

  it('rejects invalid pagination and sorting requests', async () => {
    for (const query of [
      { sort: 'invalid' },
      { order: 'sideways' },
      { limit: 999 },
      { offset: -1 },
      { limit: 0 },
      { limit: 'abc' },
    ]) {
      await api.get(scans).query(query).expect(400);
    }
  });

  it('retrieves provenance, deletes the chosen scan and selects the newest surviving scan', async () => {
    const latest = () => api.get(scans + '/latest');
    await latest().expect(404, { error: 'No scans found' });
    await seed();
    expect((await latest().expect(200)).body).toMatchObject({ id: 'a', name: 'Same' });
    expect((await api.get(scans + '/a').expect(200)).body).toMatchObject({
      id: 'a',
      modelPath: 'a.pkl',
      results: { failed_checks: 1 },
      hasErrors: false,
      ...provenance,
    });
    await api
      .delete(scans + '/a')
      .expect(200, { success: true, message: 'Model scan deleted successfully' });
    await api.get(scans + '/a').expect(404, { error: 'Model scan not found' });
    await api.delete(scans + '/a').expect(404, { error: 'Model scan not found' });
    expect((await latest().expect(200)).body.id).toBe('c');
  });
});
