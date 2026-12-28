import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  closeDb,
  closeDbIfOpen,
  getDb,
  getDbPath,
  getDbSignalPath,
  isDbOpen,
} from '../../src/database/index';
import logger from '../../src/logger';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { createDeferred, createTempDir, mockProcessEnv } from '../util/utils';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

function pathOutsideVitestWorker() {
  const key = '__vitest_worker__';
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Reflect.deleteProperty(globalThis, key);
  try {
    return getDbPath();
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    }
  }
}

let tempConfigDir: string;
let fakeHomeDir: string;
let defaultConfigDir: string;
let defaultDbPath: string;
let aliasDbPath: string;
const refusal = 'Refusing to open the default Promptfoo database while running tests';
const dirLink = process.platform === 'win32' ? 'junction' : 'dir';
beforeEach(async () => {
  await closeDb();
  cliState.config = undefined;
  tempConfigDir = createTempDir();
  setConfigDirectoryPath(tempConfigDir);
  vi.stubEnv('IS_TESTING', 'true');
  fakeHomeDir = path.join(tempConfigDir, 'home');
  defaultConfigDir = path.join(fakeHomeDir, '.promptfoo');
  defaultDbPath = path.join(defaultConfigDir, 'promptfoo.db');
  aliasDbPath = path.join(tempConfigDir, 'promptfoo.db');
  vi.mocked(os.homedir).mockReset().mockReturnValue(fakeHomeDir);
});
afterEach(async () => {
  vi.mocked(fs.statSync).mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await closeDb();
  cliState.config = undefined;
  vi.unstubAllEnvs();
  setConfigDirectoryPath(undefined);
  await fs.promises.rm(tempConfigDir, { recursive: true, force: true, maxRetries: 6 });
});

describe('runner detection', () => {
  beforeEach(() => setConfigDirectoryPath(defaultConfigDir));
  it('protects the default database before directory creation when VITEST is set', () => {
    vi.stubEnv('VITEST', 'true');
    cliState.config = { env: { VITEST: 'false' } };
    expect(pathOutsideVitestWorker).toThrow(refusal);
    expect(fs.existsSync(defaultConfigDir)).toBe(false);
    expect(getDbSignalPath()).toBe(path.join(defaultConfigDir, 'evalLastWritten'));
  });
  it.each(['Vitest', 'Jest'])('detects %s even when process.env is cleared', (runner) => {
    const restore = mockProcessEnv({}, { clear: true });
    try {
      if (runner === 'Jest') {
        vi.stubGlobal(Symbol.for('jest-native-promise'), Promise);
      }
      expect(runner === 'Vitest' ? getDbPath : pathOutsideVitestWorker).toThrow(refusal);
    } finally {
      restore();
    }
  });
  it.each([undefined, '', '0', 'false'])(
    'permits VITEST=%j with application config and generic worker markers',
    (value) => {
      cliState.config = { env: { VITEST: 'true' } };
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('VITEST', value);
      vi.stubEnv('JEST_WORKER_ID', '1');
      expect(pathOutsideVitestWorker()).toBe(defaultDbPath);
    },
  );
});

describe('database path aliases', () => {
  beforeEach(() => {
    fs.mkdirSync(defaultConfigDir, { recursive: true });
  });
  it('refuses a directory alias to the default config', () => {
    const alias = path.join(tempConfigDir, 'alias');
    fs.symlinkSync(defaultConfigDir, alias, dirLink);
    setConfigDirectoryPath(alias);
    expect(getDbPath).toThrow(refusal);
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
      throw Object.assign(new Error('ESTALE'), { code: 'ESTALE' });
    });
    expect(getDbPath).toThrow('ESTALE');
  });
  it('refuses to open a missing default database via an alias, then accepts an isolated path', async () => {
    fs.rmdirSync(defaultConfigDir);
    const alias = path.join(tempConfigDir, 'alias');
    fs.symlinkSync(fakeHomeDir, alias, dirLink);
    setConfigDirectoryPath(path.join(alias, '.promptfoo'));
    vi.stubEnv('IS_TESTING', 'false');
    await expect(getDb()).rejects.toThrow(refusal);
    expect(fs.existsSync(defaultDbPath)).toBe(false);

    const isolated = path.join(tempConfigDir, 'isolated');
    setConfigDirectoryPath(isolated);
    const isolatedDbPath = path.join(isolated, 'promptfoo.db');
    expect(getDbPath()).toBe(isolatedDbPath);
    await runProbe(shutdownQueueProbe, 'wal-enabled', isolated);
    expect(fs.existsSync(isolatedDbPath)).toBe(true);
  });
  it('refuses a hard link to the database', () => {
    fs.writeFileSync(defaultDbPath, 'db');
    fs.linkSync(defaultDbPath, aliasDbPath);
    expect(getDbPath).toThrow(refusal);
    vi.mocked(fs.statSync).mockImplementation(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });
    expect(getDbPath).toThrow('EIO');
  });
  it('refuses a dangling file symlink to the default path', () => {
    fs.symlinkSync(defaultDbPath, aliasDbPath, 'file');
    expect(getDbPath).toThrow(refusal);
  });
  it('resolves a relative dangling link through a second symlink', () => {
    const hop = path.join(tempConfigDir, 'hop');
    fs.mkdirSync(hop);
    const next = path.join(hop, 'promptfoo.db');
    fs.symlinkSync(path.relative(hop, defaultDbPath), next, 'file');
    fs.symlinkSync(path.relative(tempConfigDir, next), aliasDbPath, 'file');
    expect(getDbPath).toThrow(refusal);
  });
  it('resolves dot-dot after the pivot using filesystem semantics', () => {
    const pivotTarget = path.join(fakeHomeDir, 'subdir');
    fs.mkdirSync(pivotTarget);
    fs.mkdirSync(path.join(tempConfigDir, '.promptfoo'));
    fs.symlinkSync(pivotTarget, path.join(tempConfigDir, 'pivot'), dirLink);
    fs.symlinkSync(
      ['pivot', '..', '.promptfoo', 'promptfoo.db'].join(path.sep),
      aliasDbPath,
      'file',
    );

    // Discover where the OS resolves the dangling link independently of getDbPath.
    fs.writeFileSync(defaultDbPath, 'probe');
    const reachesDefault = fs.existsSync(aliasDbPath);
    fs.unlinkSync(defaultDbPath);
    if (reachesDefault) {
      expect(getDbPath).toThrow(refusal);
    } else {
      expect(getDbPath()).toBe(aliasDbPath);
    }
  });

  it('respects filesystem case sensitivity for existing databases', () => {
    const differentlyCasedConfigDir = path.join(fakeHomeDir, '.PROMPTFOO');
    fs.writeFileSync(defaultDbPath, 'default database');
    const isCaseInsensitive = fs.existsSync(differentlyCasedConfigDir);
    if (!isCaseInsensitive) {
      fs.mkdirSync(differentlyCasedConfigDir);
      fs.writeFileSync(path.join(differentlyCasedConfigDir, 'promptfoo.db'), 'other database');
    }

    setConfigDirectoryPath(differentlyCasedConfigDir);

    if (isCaseInsensitive) {
      expect(getDbPath).toThrow(refusal);
    } else {
      expect(getDbPath()).toBe(path.join(differentlyCasedConfigDir, 'promptfoo.db'));
    }
  });
});

it('logs SQL when enabled and excludes queries when disabled', async () => {
  const db = await getDb();
  const log = vi.spyOn(logger, 'debug');
  vi.stubEnv('PROMPTFOO_ENABLE_DATABASE_LOGS', 'true');
  await db.get('SELECT 13');
  expect(log).toHaveBeenCalledWith(expect.stringContaining('SELECT 13'));
  vi.stubEnv('PROMPTFOO_ENABLE_DATABASE_LOGS', 'false');
  await db.get('SELECT 14');
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining('SELECT 14'));
});

describe('transaction isolation', () => {
  beforeEach(async () => {
    await (await getDb()).run('CREATE TABLE writes (id INTEGER PRIMARY KEY)');
  });
  it.each(['abort', 'deadline'])(
    'rolls back the caller transaction after a caught post-write %s failure',
    async (failure) => {
      const db = await getDb();
      const table = sqliteTable('guarded_nested_write_test', { id: text('id').primaryKey() });
      await db.run('CREATE TABLE guarded_nested_write_test (id TEXT PRIMARY KEY)');
      const controller = new AbortController();
      const rejection = new Error(`Nested write ${failure}`);
      const deadline = Date.now() + 1_000;
      let checks = 0;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await expect(
          db.transaction(async (tx) => {
            await tx.insert(table).values({ id: 'before' });
            await expect(
              db.runGuardedWrite(
                db.insert(table).values({ id: 'cancelled' }),
                () => {
                  if (++checks === 2) {
                    if (failure === 'abort') {
                      controller.abort(rejection);
                    } else {
                      vi.setSystemTime(deadline);
                    }
                  }
                  controller.signal.throwIfAborted();
                  if (failure === 'deadline' && Date.now() >= deadline) {
                    throw rejection;
                  }
                },
                failure === 'deadline' ? deadline : undefined,
              ),
            ).rejects.toBe(rejection);
            await tx.insert(table).values({ id: 'after' });
          }),
        ).rejects.toBe(rejection);
      } finally {
        vi.useRealTimers();
      }

      expect(checks).toBe(2);
      await expect(db.select().from(table)).resolves.toEqual([]);
      await db.insert(table).values({ id: 'after-rollback' });
      await expect(db.select().from(table)).resolves.toEqual([{ id: 'after-rollback' }]);
    },
  );

  it('rejects the outer commit when a guarded write fails alongside ordinary writes', async () => {
    const db = await getDb();
    const table = sqliteTable('concurrent_guarded_write_test', { id: text('id').primaryKey() });
    await db.run('CREATE TABLE concurrent_guarded_write_test (id TEXT PRIMARY KEY)');
    const rejection = new Error('Post-write cancellation');
    let checks = 0;

    await expect(
      db.transaction(async (tx) => {
        const results = await Promise.allSettled([
          db.runGuardedWrite(db.insert(table).values({ id: 'cancelled' }), () => {
            if (++checks === 2) {
              throw rejection;
            }
          }),
          tx.insert(table).values({ id: 'ordinary-sibling' }),
          db.runGuardedWrite(db.insert(table).values({ id: 'guarded-sibling' }), () => {}),
        ]);
        expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
      }),
    ).rejects.toBe(rejection);

    await expect(db.select().from(table)).resolves.toEqual([]);
  });

  it('commits successful guarded writes after a caught pre-write rejection', async () => {
    const db = await getDb();
    const table = sqliteTable('guarded_prewrite_test', { id: text('id').primaryKey() });
    await db.run('CREATE TABLE guarded_prewrite_test (id TEXT PRIMARY KEY)');
    const rejection = new Error('Already cancelled');

    await db.transaction(async (tx) => {
      await expect(
        db.runGuardedWrite(db.insert(table).values({ id: 'not-written' }), () => {
          throw rejection;
        }),
      ).rejects.toBe(rejection);
      await db.runGuardedWrite(db.insert(table).values({ id: 'guarded' }), () => {});
      await tx.insert(table).values({ id: 'ordinary' });
    });

    await expect(db.select().from(table).orderBy(table.id)).resolves.toEqual([
      { id: 'guarded' },
      { id: 'ordinary' },
    ]);
  });
  it('runs competing statements and transactions after the open transaction rolls back', async () => {
    const db = await getDb();
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const tx = db.transaction(async (inner) => {
      await inner.run('INSERT INTO writes VALUES (1)');
      started.resolve();
      await release.promise;
      throw new Error('rollback');
    });
    const failure = expect(tx).rejects.toThrow('rollback');
    await started.promise;
    const statement = db.run('INSERT INTO writes VALUES (2)').execute();
    const next = db.transaction(async (inner) => {
      await inner.run('INSERT INTO writes SELECT id + 1 FROM writes');
    });
    release.resolve();
    await Promise.all([failure, statement, next]);
    expect(await db.all('SELECT id FROM writes ORDER BY id')).toEqual([{ id: 2 }, { id: 3 }]);
  });
  it('makes outer writes visible inside nested root transactions', async () => {
    const db = await getDb();
    await db.transaction(async (tx) => {
      await tx.run('INSERT INTO writes VALUES (1)');
      await db.transaction(async (nested) => {
        await nested.run('INSERT INTO writes SELECT id + 1 FROM writes');
      });
    });
    expect(await db.all('SELECT id FROM writes ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  });
  const rootCallError = { cause: { message: expect.stringMatching(/transaction handle/) } };

  it('rejects root reads, writes and close without aborting the active transaction', async () => {
    const db = await getDb();
    await db.transaction(async (tx) => {
      await tx.run('INSERT INTO writes VALUES (1)');
      await expect(db.all('SELECT id FROM writes')).rejects.toMatchObject(rootCallError);
      await expect(db.run('INSERT INTO writes VALUES (2)')).rejects.toMatchObject(rootCallError);
      await expect(closeDb()).rejects.toThrow('inside a transaction');
      await tx.run('INSERT INTO writes VALUES (3)');
    });
    expect(await db.all('SELECT id FROM writes ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }]);
  });

  it.each(['commit', 'rollback'])(
    'expires inherited transaction contexts after %s',
    async (outcome) => {
      const db = await getDb();
      const release = createDeferred<void>();
      let later: Promise<void> | undefined;
      const outer = db.transaction(async (tx) => {
        await tx.run('INSERT INTO writes VALUES (1)');
        later = release.promise.then(async () => {
          await db.run('INSERT INTO writes VALUES (2)');
          await db.transaction(async (next) => {
            await next.run('INSERT INTO writes VALUES (3)');
          });
        });
        if (outcome === 'rollback') {
          await db.run('INSERT INTO writes VALUES (4)');
        }
      });
      if (outcome === 'rollback') {
        await expect(outer).rejects.toMatchObject(rootCallError);
      } else {
        await outer;
      }
      release.resolve();
      await later;
      expect(await db.all('SELECT id FROM writes ORDER BY id')).toEqual(
        outcome === 'commit' ? [{ id: 1 }, { id: 2 }, { id: 3 }] : [{ id: 2 }, { id: 3 }],
      );
    },
  );

  it('enforces foreign keys on the transaction connection', async () => {
    const db = await getDb();
    await db.run('CREATE TABLE children (parent_id INTEGER REFERENCES writes(id))');
    await expect(
      db.transaction(async (tx) => {
        await tx.run('INSERT INTO children VALUES (42)');
      }),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/foreign key/i) } });
  });
});

it('closes once shared initialization settles and opens a fresh database on demand', async () => {
  const pending = Promise.all([getDb(), getDb()]);
  await closeDbIfOpen();
  await closeDbIfOpen();
  expect(isDbOpen()).toBe(false);
  for (const db of await pending) {
    await expect(db.get('SELECT 1')).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/closing|closed/i) },
    });
  }
  const reopened = await getDb();
  expect(await reopened.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'memory' });
  expect(fs.existsSync(aliasDbPath)).toBe(false);
});

// Separate processes release native statement handles before Windows removes
// the database and let the shutdown probe exercise the real exit watchdog.
const walCheckpointProbe = new URL('./fixtures/walCheckpointProbe.ts', import.meta.url);
const shutdownQueueProbe = new URL('./fixtures/shutdownQueueProbe.ts', import.meta.url);
const lockRecoveryProbe = new URL('./fixtures/lockRecoveryProbe.ts', import.meta.url);
async function runProbe(fixture: URL, mode: string, directory = tempConfigDir) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(fixture), mode],
    {
      env: {
        ...process.env,
        IS_TESTING: 'false',
        LOG_LEVEL: 'error',
        PROMPTFOO_CONFIG_DIR: directory,
        PROMPTFOO_DISABLE_WAL_MODE: mode === 'wal-disabled' ? 'true' : 'false',
        PROMPTFOO_DISABLE_TELEMETRY: 'true',
        PROMPTFOO_DISABLE_UPDATE_CHECK: 'true',
      },
    },
  );
  expect(stdout).toContain('database probe passed');
}

it.each(['wal-enabled', 'wal-disabled'])('drains accepted work before closing with %s', (mode) =>
  runProbe(shutdownQueueProbe, mode, path.join(tempConfigDir, 'promptfoo-db#')),
);

it('retries a contended write and truncates the WAL after the write commits', () =>
  runProbe(walCheckpointProbe, 'writer'));

it('warns about an incomplete checkpoint and exits below the watchdog with a reader holding the WAL', () =>
  runProbe(walCheckpointProbe, 'reader'));

it.each(['wal-failure', 'wal-refused'])(
  'preserves FULL synchronization at startup and after lock recovery with %s',
  (mode) => runProbe(lockRecoveryProbe, mode),
);

it.each(['terminal', 'begin', 'callback', 'script'])(
  'preserves later writes without replaying partial work after a %s lock failure',
  (mode) => runProbe(lockRecoveryProbe, mode),
);

it.each(['reconnect-failure', 'configuration-failure'])(
  'rejects later statements and transactions after %s',
  (mode) => runProbe(lockRecoveryProbe, mode),
);

it.each(['guarded-abort', 'guarded-reader', 'guarded-close', 'guarded-writer'])(
  'rolls back a guarded write, restoring or discarding its connection: %s',
  (mode) => runProbe(lockRecoveryProbe, mode),
);
