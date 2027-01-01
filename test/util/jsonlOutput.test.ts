import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as files from 'fs/promises';

import { assert, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import Eval from '../../src/models/eval';
import { ResultFailureReason } from '../../src/types/index';
import { JsonlFileWriter } from '../../src/util/exportToFile/writeToFile';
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
  dir = fs.realpathSync.native(createTempDir());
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

it.each(['open', 'appendFile', 'rename'] as const)(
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
  vi.spyOn(files, 'open').mockRejectedValueOnce(fsError('EACCES'));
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
    const physical = await files.realpath(filename);
    const copy = files.copyFile;
    let backup = '';
    vi.spyOn(files, 'copyFile').mockImplementation(async (src, dst, mode) => {
      if (src === physical) {
        backup = String(dst);
        onTestFinished(() => removeTempDir(path.dirname(backup)));
      }
      if (dst === physical) {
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

posix.each(['link', 'existing'])(
  'rewrites a %s path through a symlink before dot-dot',
  async (kind) => {
    const physical = path.join(dir, 'real', 'nested', 'result.jsonl');
    const lexical = path.join(dir, 'nested');
    fs.mkdirSync(path.dirname(physical), { recursive: true });
    fs.mkdirSync(path.join(dir, 'real', 'inner'));
    fs.writeFileSync(lexical, 'keep this file');
    fs.symlinkSync('real/inner', path.join(dir, 'pivot'));
    const target = 'pivot/../nested/result.jsonl';
    if (kind === 'link') {
      fs.symlinkSync(target, filename);
      await write();
      expect(fs.readlinkSync(filename)).toBe(target);
    } else {
      fs.writeFileSync(physical, original);
      await writeOutput(`${dir}/${target}`, record, null);
    }
    expect(JSON.parse(read(physical)).response.output).toBe('new');
    expect(read(lexical)).toBe('keep this file');
  },
);

posix('creates parents behind a dangling directory symlink during a rewrite', async () => {
  const directoryLink = path.join(dir, 'linked-dir');
  const outputPath = path.join(directoryLink, 'result.jsonl');
  const targetPath = path.join(dir, 'missing-parent', 'nested', 'result.jsonl');
  fs.symlinkSync(
    path.relative(path.dirname(directoryLink), path.dirname(targetPath)),
    directoryLink,
  );

  await writeOutput(outputPath, record, null);

  expect(fs.lstatSync(directoryLink).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(targetPath, 'utf8')).toContain('"output":"new"');
});

it('streams and rewrites relative paths from a writable child directory', async () => {
  const cwd = process.cwd();
  const child = path.join(dir, 'inside');
  // POSIX permits relative access from the cwd even if an ancestor stops
  // granting search permission. Windows lacks this directory mode.
  const restrictParent = process.platform !== 'win32';
  fs.mkdirSync(child);
  process.chdir(child);
  try {
    if (restrictParent) {
      fs.chmodSync(dir, 0);
    }
    fs.writeFileSync('out.jsonl', '');
    const writer = new JsonlFileWriter('out.jsonl');
    await writer.write({ row: 1 });
    await writer.close();
    expect(JSON.parse(fs.readFileSync('out.jsonl', 'utf8'))).toEqual({ row: 1 });

    await writeOutput('nested/final.jsonl', record, null);
    expect(fs.existsSync('nested/final.jsonl')).toBe(true);
  } finally {
    if (restrictParent) {
      fs.chmodSync(dir, 0o700);
    }
    process.chdir(cwd);
  }
});

it('uses the native parent of a junction followed by dot-dot for streaming and final export', async () => {
  const inner = path.join(dir, 'real', 'inner');
  fs.mkdirSync(inner, { recursive: true });
  fs.symlinkSync(inner, path.join(dir, 'pivot'), 'junction');
  const parent = process.platform === 'win32' ? dir : path.dirname(inner);
  const other = parent === dir ? path.dirname(inner) : dir;

  for (const kind of ['stream', 'final']) {
    const output = [dir, 'pivot', '..', kind, 'out.jsonl'].join(path.sep);
    if (kind === 'stream') {
      const writer = new JsonlFileWriter(output);
      await Promise.all([writer.write({ value: 'new' }), writer.close()]);
    } else {
      await writeOutput(output, record, null);
    }
    expect(read(path.join(parent, kind, 'out.jsonl'))).toContain('"new"');
    expect(fs.existsSync(path.join(other, kind))).toBe(false);
  }
});

it.runIf(process.platform === 'linux')(
  'keeps working when only the expanded path exceeds PATH_MAX',
  async () => {
    const component = 'a'.repeat(210);
    const parents: string[] = [];
    let current = dir;
    try {
      for (let i = 0; i < 21; i++) {
        parents.push(current);
        fs.mkdirSync(path.join(current, component));
        fs.symlinkSync(component, path.join(current, 's'));
        current = path.join(current, 's');
      }
      const output = path.join(current, 'out.jsonl');
      fs.writeFileSync(output, original);
      const writer = new JsonlFileWriter(output);
      await writer.write({ value: 1 });
      await writer.close();
      expect(JSON.parse(read(output))).toEqual({ value: 1 });
      await writeOutput(output, record, null);
      expect(JSON.parse(read(output)).response.output).toBe('new');
    } finally {
      // Removing the full expanded tree also exceeds PATH_MAX.
      for (const parent of parents.reverse()) {
        fs.rmSync(path.join(parent, component), { recursive: true, force: true });
      }
    }
  },
);

posix('preserves an unreadable stream through aliases even if realpath fails', async () => {
  const alias = path.join(dir, 'alias.jsonl');
  fs.writeFileSync(filename, original);
  fs.symlinkSync('out.jsonl', alias);
  record = new Eval({ outputPath: filename });
  record.recordResultPersistenceFailure(row('new'));
  const denied = fsError('EACCES');
  vi.spyOn(files, 'readFile').mockRejectedValue(denied);
  vi.spyOn(files, 'realpath').mockRejectedValue(denied);

  await expect(writeMultipleOutputs([filename, alias], record, null)).rejects.toMatchObject({
    errors: [denied, denied],
  });
  await expect(writeOutput(alias, record, null)).rejects.toBe(denied);
  expect(read()).toBe(original);
});

posix(
  'creates a directory behind chained links with trailing and repeated separators',
  async () => {
    fs.symlinkSync('missing', path.join(dir, 'a'));
    fs.symlinkSync('a/', path.join(dir, 'b'));
    await writeOutput(`${dir}/b//out.jsonl`, record, null);
    expect(JSON.parse(read(path.join(dir, 'missing/out.jsonl'))).response.output).toBe('new');
  },
);

it.runIf(process.platform === 'linux')(
  'respects the OS link limit across the whole output path',
  async () => {
    fs.writeFileSync(filename, original);
    fs.symlinkSync('.', path.join(dir, 'a'));
    fs.symlinkSync('out.jsonl', path.join(dir, 'alias.jsonl'));
    const output = `${dir}/${'a/'.repeat(40)}alias.jsonl`;
    await expect(writeOutput(output, record, null)).rejects.toMatchObject({ code: 'ELOOP' });
    expect(read()).toBe(original);
  },
);

it('keeps an unreadable stream when access returns during recovery', async () => {
  fs.writeFileSync(filename, original);
  record = new Eval({ outputPath: filename });
  record.recordResultPersistenceFailure(row('new'));
  const denied = fsError('EACCES');
  vi.spyOn(files, 'readFile').mockRejectedValueOnce(denied);
  const stat = vi.spyOn(files, 'stat').mockRejectedValue(denied);
  const fetchResults = record.fetchResultsBatched.bind(record);
  record.fetchResultsBatched = async function* () {
    stat.mockRestore();
    yield* fetchResults();
  };
  const healthy = path.join(dir, 'healthy.jsonl');
  await expect(writeMultipleOutputs([filename, healthy], record, null)).rejects.toMatchObject({
    errors: [denied],
  });
  expect(read()).toBe(original);
  expect(JSON.parse(read(healthy)).response.output).toBe('new');
});

it.runIf(process.platform === 'linux').each(['existing', 'missing'])(
  'streams and rewrites a %s symlink target without decoding its filename bytes',
  async (kind) => {
    const target = Buffer.concat([Buffer.from('résult-'), Buffer.of(0xe9)]);
    fs.symlinkSync(target, filename);
    if (kind === 'existing') {
      fs.writeFileSync(filename, original);
    }
    const neighbor = path.join(dir, target.toString());
    fs.writeFileSync(neighbor, 'unrelated');

    const writer = new JsonlFileWriter(filename);
    await writer.write({ value: 1 });
    await writer.close();
    expect(JSON.parse(read())).toEqual({ value: 1 });
    await write();
    expect(JSON.parse(read()).response.output).toBe('new');
    expect(fs.readlinkSync(filename, { encoding: 'buffer' })).toEqual(target);
    expect(read(neighbor)).toBe('unrelated');
  },
);

it.runIf(process.platform === 'linux').each(['existing', 'missing'])(
  'uses a short %s target when concatenating the symlinks would exceed PATH_MAX',
  async (kind) => {
    fs.mkdirSync(path.join(dir, 's'));
    const prefix = 's/../'.repeat(500);
    filename = dir + '/' + prefix + 'out.jsonl';
    fs.symlinkSync(prefix + 'next', filename);
    fs.symlinkSync(prefix + 'short', path.join(dir, 'next'));
    if (kind === 'existing') {
      fs.writeFileSync(filename, original);
    }

    const writer = new JsonlFileWriter(filename);
    await writer.write({ value: 1 });
    await writer.close();
    expect(JSON.parse(read())).toEqual({ value: 1 });
    await write();
    expect(JSON.parse(read(path.join(dir, 'short'))).response.output).toBe('new');
    expect(fs.readlinkSync(filename)).toBe(prefix + 'next');
  },
);

it.runIf(process.platform === 'linux')(
  'keeps an atomic rewrite when only the longer temporary name would exceed PATH_MAX',
  async () => {
    fs.mkdirSync(path.join(dir, 's'));
    const count = Math.floor((4095 - Buffer.byteLength(filename)) / 's/../'.length);
    const output = dir + '/' + 's/../'.repeat(count) + 'out.jsonl';
    fs.writeFileSync(output, original);
    const snapshot = path.join(dir, 'snapshot');
    fs.linkSync(filename, snapshot);

    await writeOutput(output, record, null);

    expect(JSON.parse(read()).response.output).toBe('new');
    expect(read(snapshot)).toBe(original);
  },
);

it.each(['before writing', 'after writing', 'without realpath'])(
  'protects the other destination if a directory link changes %s',
  async (timing) => {
    const first = path.join(dir, timing === 'before writing' ? 'longer-first' : 'a');
    const other = path.join(dir, 'other');
    const alias = path.join(dir, 'alias');
    fs.mkdirSync(first);
    fs.mkdirSync(other);
    fs.symlinkSync(first, alias, 'junction');
    fs.writeFileSync(path.join(first, 'out.jsonl'), original);
    fs.writeFileSync(path.join(other, 'out.jsonl'), 'unrelated');
    if (timing === 'without realpath') {
      vi.spyOn(files, 'realpath').mockRejectedValue(fsError('ENAMETOOLONG'));
    }
    const cursor = record.fetchResultsBatched.bind(record);
    record.fetchResultsBatched = async function* () {
      if (timing === 'after writing') {
        yield* cursor();
      }
      fs.renameSync(alias, path.join(dir, 'old-alias'));
      fs.symlinkSync(other, alias, 'junction');
      if (timing !== 'after writing') {
        yield* cursor();
      }
    };

    const writing = writeOutput(path.join(alias, 'out.jsonl'), record, null);
    if (timing === 'without realpath') {
      await expect(writing).rejects.toMatchObject({ code: 'ENOENT' });
      expect(read(path.join(first, 'out.jsonl'))).toBe(original);
    } else {
      await writing;
      expect(JSON.parse(read(path.join(first, 'out.jsonl'))).response.output).toBe('new');
      expect(fs.readdirSync(first)).toEqual(['out.jsonl']);
    }
    expect(read(path.join(other, 'out.jsonl'))).toBe('unrelated');
    expect(fs.readdirSync(other)).toEqual(['out.jsonl']);
  },
);
