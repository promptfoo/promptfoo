import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as files from 'fs/promises';

import { assert, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import Eval from '../../src/models/eval';
import { ResultFailureReason } from '../../src/types/index';
import { writeMultipleOutputs, writeOutput } from '../../src/util/output';
import { createEvaluateResult } from '../factories/eval';
import { createTempDir, removeTempDir } from './utils';

vi.mock('fs/promises', async (load) => ({ ...(await load<typeof files>()) }));
let dir: string;
let filename: string;
let record: Eval;
const write = () => writeOutput(filename, record, null);
const read = (file = filename) => fs.readFileSync(file, 'utf8');
function readRows() {
  const lines = read().split(os.EOL);
  expect(lines.pop()).toBe('');
  return lines.map((line) => JSON.parse(line));
}
const original = '{"saved":true}\n';
const row = (output: string, testIdx = 0, promptIdx = 0) =>
  createEvaluateResult({ testIdx, promptIdx, response: { output } });
const fsError = (code: string) => Object.assign(new Error(code), { code });
const posix = it.runIf(process.platform !== 'win32');

beforeEach(async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  dir = createTempDir();
  filename = path.join(dir, 'out.jsonl');
  onTestFinished(() => removeTempDir(dir));
  record = new Eval({});
  await record.addResult(row('new'));
});

it('writes one complete JSON object per line through the 100-result batch boundary', async () => {
  for (let i = 1; i <= 100; i++) {
    await record.addResult(row('line\n' + i, i));
  }
  const cursor = record.fetchResultsBatched.bind(record);
  record.fetchResultsBatched = async function* () {
    yield [];
    yield* cursor();
    yield [];
  };
  await write();
  const records = readRows();
  expect(records).toHaveLength(101);
  expect(records[0].response.output).toBe('new');
  expect(records[99]).toMatchObject({ testIdx: 99, response: { output: 'line\n99' } });
  expect(records[100]).toMatchObject({ testIdx: 100, response: { output: 'line\n100' } });
});

it('keeps the last complete artifact after the cursor fails mid-write', async () => {
  fs.writeFileSync(filename, original);
  const cursor = record.fetchResultsBatched.bind(record);
  record.fetchResultsBatched = async function* () {
    yield* cursor();
    throw new Error('read failed');
  };
  await expect(write()).rejects.toThrow('read failed');
  expect(read()).toBe(original);
  expect(fs.readdirSync(dir)).toEqual(['out.jsonl']);
});

posix.each([0o644, 0o600])('keeps the destination mode %i when replacing a file', async (mode) => {
  fs.writeFileSync(filename, original);
  fs.chmodSync(filename, mode);
  const before = process.umask(mode === 0o644 ? 0o077 : 0o022);
  try {
    await write();
  } finally {
    process.umask(before);
  }
  expect(fs.statSync(filename).mode & 0o777).toBe(mode);
  expect(JSON.parse(read()).response.output).toBe('new');
});

posix(
  'creates the target of a dangling relative link and rewrites it through an absolute link',
  async () => {
    const relative = path.join('nested', 'a'.repeat(240) + '.jsonl');
    const target = path.join(dir, relative);
    fs.symlinkSync(relative, filename);
    await write();
    expect(fs.readlinkSync(filename)).toBe(relative);
    expect(JSON.parse(read(target)).response.output).toBe('new');

    fs.writeFileSync(target, original);
    const absoluteLink = path.join(dir, 'absolute.jsonl');
    fs.symlinkSync(target, absoluteLink);
    await writeOutput(absoluteLink, record, null);
    expect(fs.readlinkSync(absoluteLink)).toBe(target);
    expect(JSON.parse(read(target)).response.output).toBe('new');
  },
);

it('merges surviving streamed, persisted and finalized rows by test and prompt after a failed save', async () => {
  const stale = {
    ...row('stale persisted'),
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
  };
  const fresh = row('fresh retry');
  record = new Eval({});
  await record.addResult(stale);
  await record.addResult(row('db only', 1, 0));
  await record.addResult(row('base score', 0, 1));
  fs.writeFileSync(
    filename,
    [
      JSON.stringify(stale),
      JSON.stringify(fresh),
      JSON.stringify({ testIdx: 1, promptIdx: 1, response: { output: 'file only' } }),
      '{"testIdx":9,"response":',
    ].join('\n'),
  );
  record.recordResultPersistenceFailure(fresh);
  record.recordFinalJsonlResult(row('final score', 0, 1));
  await write();
  const results = readRows().sort((a, b) => a.testIdx - b.testIdx || a.promptIdx - b.promptIdx);
  expect(results.map((r) => [r.testIdx, r.promptIdx, r.response.output])).toEqual([
    [0, 0, 'fresh retry'],
    [0, 1, 'final score'],
    [1, 0, 'db only'],
    [1, 1, 'file only'],
  ]);
  expect(results[0]).toMatchObject({
    success: true,
    score: 1,
    failureReason: ResultFailureReason.NONE,
  });
});

it('recovers healthy, absent and redirected JSONL without replacing an unreadable stream', async () => {
  const blocked = path.join(dir, 'blocked.jsonl');
  const missing = path.join(dir, 'missing.jsonl');
  const redirected = path.join(dir, 'redirected.jsonl');
  const sources = [blocked, filename, missing];
  record = new Eval({ outputPath: sources });
  const stale = {
    ...row(''),
    success: false,
    error: 'old',
    failureReason: ResultFailureReason.ERROR,
  };
  const retry = row('retry');
  await record.addResult(stale);
  record.recordResultPersistenceFailure(retry);
  fs.writeFileSync(blocked, original);
  const rows = [stale, retry, row('streamed only', 1)];
  fs.writeFileSync(filename, rows.map((r) => JSON.stringify(r)).join('\n'));

  const error = fsError('EACCES');
  const readFile = files.readFile;
  const reader = vi
    .spyOn(files, 'readFile')
    .mockImplementation((file, options) =>
      file === blocked ? Promise.reject(error) : readFile(file, options),
    );
  const alias = dir + path.sep + '.' + path.sep + path.basename(blocked);
  await expect(
    writeMultipleOutputs([alias, filename, missing, redirected], record, null),
  ).rejects.toMatchObject({ errors: [error] });
  expect(reader.mock.calls.map(([file]) => file).sort()).toEqual([...sources].sort());
  expect(read(blocked)).toBe(original);
  expect(read(missing)).toBe(read());
  expect(read(redirected)).toBe(read());
  expect(readRows()).toMatchObject([
    { testIdx: 0, success: true, response: { output: 'retry' } },
    { testIdx: 1, response: { output: 'streamed only' } },
  ]);
});

it.each(['writeFile', 'appendFile', 'rename'] as const)(
  'preserves the original if %s runs out of space',
  async (operation) => {
    fs.writeFileSync(filename, original);
    vi.spyOn(files, operation).mockRejectedValueOnce(fsError('ENOSPC'));
    await expect(write()).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(read()).toBe(original);
    expect(fs.readdirSync(dir)).toEqual(['out.jsonl']);
  },
);

function denySidecar() {
  vi.spyOn(files, 'writeFile').mockRejectedValueOnce(fsError('EACCES'));
}

it('replaces a writable file even when its directory disallows new entries', async () => {
  fs.writeFileSync(filename, original);
  fs.chmodSync(filename, 0o600);
  const mode = fs.statSync(filename).mode;
  denySidecar();
  await write();
  expect(JSON.parse(read()).response.output).toBe('new');
  expect(fs.statSync(filename).mode).toBe(mode);
  expect(fs.readdirSync(dir)).toEqual(['out.jsonl']);
});

it('uses the completed artifact if rename fails after the result cursor closes', async () => {
  fs.writeFileSync(filename, original);
  vi.spyOn(files, 'rename').mockImplementationOnce(async () => {
    record.results.length = 0;
    throw fsError('EPERM');
  });
  await write();
  expect(JSON.parse(read()).response.output).toBe('new');
  expect(fs.readdirSync(dir)).toEqual(['out.jsonl']);
});

it('surfaces the destination denial on a first-time write', async () => {
  denySidecar();
  const copy = files.copyFile;
  vi.spyOn(files, 'copyFile').mockImplementation(async (src, dst, mode) => {
    if (dst === filename) {
      throw fsError('EPERM');
    }
    await copy(src, dst, mode);
  });
  await expect(write()).rejects.toMatchObject({ code: 'EPERM' });
  expect(fs.readdirSync(dir)).toEqual([]);
});

it('leaves the destination intact if it cannot be backed up', async () => {
  fs.writeFileSync(filename, original);
  denySidecar();
  vi.spyOn(files, 'copyFile').mockRejectedValueOnce(new Error('backup failed'));
  await expect(write()).rejects.toThrow('backup failed');
  expect(read()).toBe(original);
});

it.each([true, false])(
  'recovers the previous bytes after a partial overwrite (restore available %s)',
  async (canRestore) => {
    fs.writeFileSync(filename, original);
    denySidecar();
    const copy = files.copyFile;
    let backup = '';
    vi.spyOn(files, 'copyFile').mockImplementation(async (src, dst, mode) => {
      if (src === filename) {
        backup = String(dst);
        onTestFinished(() => removeTempDir(path.dirname(backup)));
      }
      if (dst === filename) {
        if (src !== backup) {
          fs.writeFileSync(filename, 'partial');
          throw new Error('write failed');
        }
        if (!canRestore) {
          throw new Error('restore failed');
        }
      }
      await copy(src, dst, mode);
    });
    if (canRestore) {
      await expect(write()).rejects.toThrow('write failed');
      expect(read()).toBe(original);
      expect(fs.existsSync(backup)).toBe(false);
    } else {
      const result = write();
      await expect(result).rejects.toThrow(/write failed.*restore failed/);
      await expect(result).rejects.toThrow('Backup retained at ' + backup);
      expect(read(backup)).toBe(original);
    }
  },
);

it('reports the locations of a retained backup directory and populated sidecar after cleanup errors', async () => {
  fs.writeFileSync(filename, original);
  vi.spyOn(files, 'rename').mockRejectedValueOnce(fsError('EPERM'));
  vi.spyOn(files, 'rm').mockImplementation(async (file) => {
    if (fs.statSync(file).isDirectory()) {
      onTestFinished(() => removeTempDir(String(file)));
    }
    throw new Error('cannot unlink');
  });
  const warn = vi.spyOn(logger, 'warn');
  await write();
  expect(JSON.parse(read()).response.output).toBe('new');
  const contexts = warn.mock.calls.map((call) => call[1]);
  const backup = contexts.find((c) => c?.tempDirectory);
  const sidecar = contexts.find((c) => c?.tempOutputPath);
  assert(typeof backup?.tempDirectory === 'string');
  assert(typeof sidecar?.tempOutputPath === 'string');
  expect(fs.statSync(backup.tempDirectory).isDirectory()).toBe(true);
  expect(JSON.parse(read(sidecar.tempOutputPath)).response.output).toBe('new');
});
