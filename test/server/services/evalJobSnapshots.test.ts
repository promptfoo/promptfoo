import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEvaluateResult, createEvaluateSummaryV2 } from '../../factories/eval';
import { createTempDir, removeTempDir } from '../../util/utils';

import type { EvalJobService } from '../../../src/server/services/evalJobService';

const storageError = /^Failed to store eval job result snapshot$/;
const snapshot = (output: string | object) =>
  createEvaluateSummaryV2({ results: [createEvaluateResult({ response: { output } })] });

let Service: typeof EvalJobService;
let jobs: EvalJobService;
async function createService() {
  vi.resetModules();
  ({ EvalJobService: Service } = await import('../../../src/server/services/evalJobService'));
  jobs = new Service();
}
function save(id = 'job', service = jobs) {
  service.create(id);
  service.complete(id, snapshot(id), 'eval');
}
const read = (id = 'job') => jobs.get(id)?.result;
const replace = () => jobs.complete('job', snapshot('replacement'), 'new-eval');

function checkSerialization() {
  const shared = { count: 42n };
  const output: Record<string, unknown> = {
    first: shared,
    second: shared,
    omitted: () => {},
    list: [undefined, NaN, Infinity],
    date: new Date(0),
  };
  output.self = output;
  const toJSON = vi.fn(() => output);
  jobs.create('job');
  jobs.complete('job', snapshot({ toJSON }), 'eval');
  shared.count = 13n;
  const first = jobs.get('job')!;
  first.result!.results[0].response!.output.first.count = 'changed';
  first.logs.push('external');
  expect(jobs.get('job')).toMatchObject({ status: 'complete', evalId: 'eval', logs: [] });
  expect(read()).toEqual(
    snapshot({
      first: { count: '42' },
      second: { count: '42' },
      list: [null, null, null],
      date: '1970-01-01T00:00:00.000Z',
    }),
  );
  expect(toJSON).toHaveBeenCalledTimes(1);
}

function checkSerializationFailure() {
  const before = jobs.get('job');
  const missing = Object.assign(snapshot('invalid'), { toJSON: () => undefined });
  const invalid = snapshot({
    toJSON() {
      throw new Error('serialization failed');
    },
  });
  expect(() => jobs.complete('job', missing, 'new-eval')).toThrow(storageError);
  expect(() => jobs.complete('job', invalid, 'new-eval')).toThrow('serialization failed');
  expect(jobs.get('job')).toEqual(before);
}

describe.runIf(process.platform !== 'win32')('POSIX eval job snapshots', () => {
  let root: string;
  let original: Set<NodeJS.ExitListener>;
  const hooks = () => process.listeners('exit').filter((fn) => !original.has(fn));
  function exit() {
    const handlers = hooks();
    expect(handlers).toHaveLength(1);
    handlers[0](0);
  }

  beforeEach(async () => {
    original = new Set(process.listeners('exit'));
    await createService();
    root = createTempDir();
    vi.spyOn(os, 'tmpdir').mockReturnValue(root);
  });
  afterEach(() => {
    for (const handler of hooks()) {
      process.off('exit', handler);
    }
    vi.restoreAllMocks();
    removeTempDir(root);
  });

  const entries = (parent = root) => fs.readdirSync(parent).map((name) => path.join(parent, name));
  const directory = () => entries()[0];
  const files = () => entries(directory());
  const mode = (filename: string) => fs.statSync(filename).mode & 0o777;
  function substitute(parent: string) {
    fs.renameSync(parent, parent + '-moved');
    fs.cpSync(parent + '-moved', parent, { recursive: true });
  }
  function symlinkToOriginal(file: string) {
    fs.renameSync(file, file + '-moved');
    fs.symlinkSync(file + '-moved', file);
  }
  function duringOpen(intercept: (file: fs.PathLike) => void) {
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementationOnce((file, flags, mode) => {
      intercept(file);
      return open(file, flags, mode);
    });
  }
  function withMask(mask: number, fn: () => void) {
    const previous = process.umask(mask);
    try {
      fn();
    } finally {
      process.umask(previous);
    }
  }

  it('keeps pending, missing and empty jobs off disk', () => {
    expect(jobs.complete('missing', snapshot('missing'), null)).toBe(false);
    jobs.create('job');
    jobs.setProgress('job', 1, 2);
    jobs.appendLog('job', 'working');
    jobs.complete('job', null, null);
    jobs.fail('job', ['failed']);
    expect(entries()).toEqual([]);
  });

  it('keeps independent private snapshots across service instances, even with a path as job ID', () => {
    const id = '../untrusted-job-id';
    const other = new Service();
    save(id);
    save('other', other);
    expect(entries()).toHaveLength(1);
    expect(mode(directory())).toBe(0o700);
    expect(files()).toHaveLength(2);
    for (const file of files()) {
      expect(path.basename(file)).not.toContain('untrusted-job-id');
      expect(mode(file)).toBe(0o600);
    }
    expect(read(id)).toEqual(snapshot(id));
    expect(other.get('other')?.result).toEqual(snapshot('other'));
    exit();
    expect(entries()).toEqual([]);
  });

  it('recovers after the temporary directory is removed', () => {
    save();
    const missing = directory();
    fs.rmSync(missing, { recursive: true });
    const other = new Service();
    save('fresh', other);
    expect(entries()).toHaveLength(1);
    expect(directory()).not.toBe(missing);
    expect(mode(directory())).toBe(0o700);
    expect(mode(files()[0])).toBe(0o600);
    expect(other.get('fresh')?.result).toEqual(snapshot('fresh'));
    expect(() => read()).toThrow();
    exit();
    expect(entries()).toEqual([]);
  });

  it.each([
    ['private replacement', substitute],
    ['symlink to original', symlinkToOriginal],
    ['widened permissions', (parent: string) => fs.chmodSync(parent, 0o777)],
  ] as const)(
    'avoids reading, writing or deleting through an unsafe directory (%s)',
    (_, change) => {
      for (const id of ['read', 'create', 'fail']) {
        save(id);
      }
      const parent = directory();
      const originals = files();
      change(parent);
      expect(() => read('read')).toThrow();
      jobs.create('create');
      jobs.fail('fail', ['failed']);
      exit();
      expect(entries(parent)).toEqual(originals);
      save('fresh');
      expect(read('fresh')).toEqual(snapshot('fresh'));
      expect(() => read('read')).toThrow();
      exit();
      expect(entries(parent)).toEqual(originals);
    },
  );

  it.each([
    [0o000, 0o600],
    [0o200, 0o400],
    [0o400, 0o600],
    [0o777, 0o400],
  ])('retains private, readable results with umask %i', (mask, expected) => {
    withMask(mask, () => save());
    expect(mode(files()[0])).toBe(expected);
    expect(read()).toEqual(snapshot('job'));
  });

  it('rejects another user owning the same directory', () => {
    save();
    const stat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementationOnce((filename) => {
      const info = stat(filename);
      return Object.assign(info, { uid: info.uid + 1 });
    });
    expect(() => read()).toThrow();
    expect(read()).toEqual(snapshot('job'));
  });

  it('checks permissions and ownership of the opened file and closes it even if invalid', () => {
    save();
    const file = files()[0];
    for (const permissions of [0o700, 0o640, 0o604]) {
      fs.chmodSync(file, permissions);
      expect(() => read()).toThrow();
    }
    fs.chmodSync(file, 0o600);
    const stat = fs.fstatSync;
    let descriptor: number;
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce((fd) => {
      descriptor = fd;
      const info = stat(fd);
      return Object.assign(info, { uid: info.uid + 1 });
    });
    expect(() => read()).toThrow();
    expect(() => stat(descriptor)).toThrow(/EBADF/);
    expect(read()).toEqual(snapshot('job'));
  });

  it('rejects a snapshot symlink', () => {
    save();
    symlinkToOriginal(files()[0]);
    expect(() => read()).toThrow();
  });

  it.each([
    ['file symlink', () => symlinkToOriginal(files()[0])],
    ['parent replacement', () => substitute(directory())],
  ] as const)('rejects substitution during open (%s)', (_, change) => {
    save();
    duringOpen(change);
    expect(() => read()).toThrow();
  });

  it('never writes private data through a parent substituted during exclusive open', () => {
    save();
    let created: fs.PathLike;
    duringOpen((file) => {
      substitute(directory());
      created = file;
    });
    expect(replace).toThrow(storageError);
    expect(fs.readFileSync(created!, 'utf8')).toBe('');
  });

  it.each(['mkdtempSync', 'chmodSync'] as const)(
    'leaves a pending job retryable if %s fails during initialization',
    (method) => {
      jobs.create('job');
      const before = jobs.get('job');
      vi.spyOn(fs, method).mockImplementationOnce(() => {
        throw new Error('private directory');
      });
      expect(replace).toThrow(storageError);
      expect(entries()).toEqual([]);
      expect(jobs.get('job')).toEqual(before);
      replace();
      expect(read()).toEqual(snapshot('replacement'));
    },
  );

  it.each(['lstatSync', 'fchmodSync', 'writeFileSync'] as const)(
    'rolls back a failed replacement (%s)',
    (method) => {
      save();
      const before = jobs.get('job');
      const original = files();
      const write = fs.writeFileSync;
      let created: number;
      vi.spyOn(fs, method).mockImplementationOnce((file: fs.PathLike | number) => {
        if (typeof file === 'number') {
          created = file;
        }
        if (method === 'writeFileSync') {
          write(file, 'partial');
        }
        throw new Error('private path');
      });
      withMask(0o400, () => expect(replace).toThrow(storageError));
      if (method !== 'lstatSync') {
        expect(() => fs.fstatSync(created)).toThrow(/EBADF/);
      }
      expect(entries()).toHaveLength(1);
      expect(files()).toEqual(original);
      expect(jobs.get('job')).toEqual(before);
    },
  );

  it('leaves a colliding file and the original snapshot intact', () => {
    save();
    const before = jobs.get('job');
    let collision: fs.PathLike;
    duringOpen((file) => {
      collision = file;
      fs.writeFileSync(file, 'another result');
    });
    expect(replace).toThrow(storageError);
    expect(fs.readFileSync(collision!, 'utf8')).toBe('another result');
    expect(jobs.get('job')).toEqual(before);
  });

  it('removes obsolete files on replacement, empty completion, failure and recreation', () => {
    save();
    const first = files()[0];
    replace();
    expect(fs.existsSync(first)).toBe(false);
    expect(files()).toHaveLength(1);
    jobs.fail('job', ['failed'], { resetResult: false });
    expect(read()).toEqual(snapshot('replacement'));
    jobs.fail('job', ['reset'], { append: true });
    expect(jobs.get('job')).toMatchObject({
      result: null,
      evalId: null,
      logs: ['failed', 'reset'],
    });
    expect(files()).toEqual([]);
    replace();
    jobs.complete('job', null, null);
    expect(files()).toEqual([]);
    replace();
    jobs.create('job');
    expect(files()).toEqual([]);
  });

  it('keeps the new result without leaking private paths to job logs if cleanup fails', async () => {
    const logging = await import('../../../src/logger');
    save();
    const old = files()[0];
    fs.unlinkSync(old);
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, 'child'), 'occupied');
    const previous = logging.globalLogCallback;
    const messages: string[] = [];
    logging.setLogCallback((message) => messages.push(message));
    try {
      logging.default.warn('control');
      replace();
      expect(read()).toEqual(snapshot('replacement'));
      expect(messages).toContain('control');
      expect(messages.join('\n')).not.toContain(directory());
      expect(messages.join('\n')).not.toContain(path.basename(old));
    } finally {
      logging.setLogCallback(previous);
    }
  });

  it('publishes independent JSON snapshots, including repeated references', checkSerialization);

  it('keeps only the original file after serialization fails', () => {
    save();
    const original = files();
    checkSerializationFailure();
    expect(files()).toEqual(original);
  });
});

describe('Windows eval job snapshots', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    await createService();
    vi.spyOn(fs, 'mkdtempSync').mockImplementation(() => {
      throw new Error('Snapshot must stay in memory');
    });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.restoreAllMocks();
  });

  it('keeps immutable JSON results in memory when serialization fails', () => {
    checkSerialization();
    checkSerializationFailure();
    expect(fs.mkdtempSync).not.toHaveBeenCalled();
  });

  it('retains or resets the published result through the job lifecycle', () => {
    save();
    replace();
    jobs.fail('job', ['failed'], { resetResult: false });
    expect(jobs.get('job')).toMatchObject({
      status: 'error',
      evalId: 'new-eval',
      result: snapshot('replacement'),
    });
    jobs.fail('job', ['reset']);
    expect(jobs.get('job')).toMatchObject({ evalId: null, result: null });
    replace();
    jobs.create('job');
    expect(jobs.get('job')).toMatchObject({ status: 'in-progress', evalId: null, result: null });
    replace();
    jobs.complete('job', null, null);
    expect(read()).toBeNull();
    expect(fs.mkdtempSync).not.toHaveBeenCalled();
  });
});
