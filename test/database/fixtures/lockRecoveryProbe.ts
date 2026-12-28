import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client/node';
import { Sqlite3Client, Sqlite3Transaction } from '@libsql/client/sqlite3';
import { integer, sqliteTable } from 'drizzle-orm/sqlite-core';
import { closeDb, getDb, getDbPath } from '../../../src/database';

assert(process.env.PROMPTFOO_CONFIG_DIR);
const mode = process.argv[2];
const guarded = mode.startsWith('guarded');
const noWal = guarded || mode === 'wal-failure' || mode === 'wal-refused';
const failedRecovery = mode === 'reconnect-failure' || mode === 'configuration-failure';
const attached = mode === 'script' || mode === 'callback';

// Simulate a filesystem that refuses WAL, or an error reading the journal
// mode on an otherwise live replacement connection.
const execute = Sqlite3Client.prototype.execute;
let failJournalRead = false;
if (noWal || mode === 'configuration-failure') {
  Sqlite3Client.prototype.execute = async function (statement, args) {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    if (noWal && /journal_mode\s*=\s*wal/i.test(sql)) {
      if (mode === 'wal-refused') {
        return execute.call(this, 'PRAGMA journal_mode');
      }
      throw new Error('Cannot enable WAL');
    }
    if (failJournalRead && /journal_mode/i.test(sql)) {
      throw new Error('Cannot read journal mode');
    }
    return execute.call(this, statement, args);
  };
}
const db = await getDb().finally(() => {
  Sqlite3Client.prototype.execute = execute;
});
const client = db.$client;
const file = getDbPath();
const url = pathToFileURL(file).href;
const contender = createClient({ url: attached ? pathToFileURL(file + '.attached').href : url });

async function persistedIds() {
  const verifier = createClient({ url });
  try {
    const result = await verifier.execute('SELECT id FROM writes ORDER BY id');
    return result.rows.map((row) => row.id);
  } finally {
    verifier.close();
  }
}

const insert = 'INSERT INTO writes VALUES (2)';
const attach = `ATTACH DATABASE '${file.replaceAll("'", "''")}.attached' AS other`;
const blocked = 'INSERT INTO other.writes DEFAULT VALUES';
let callbackCalls = 0;
async function writeWhileLocked() {
  if (mode === 'begin' || mode === 'callback') {
    return db.transaction(async (tx) => {
      callbackCalls++;
      await tx.run(insert);
      if (attached) {
        await tx.run(attach);
        await tx.run(blocked);
      }
    });
  }
  if (mode === 'script') {
    return client.executeMultiple(`${attach}; INSERT INTO writes DEFAULT VALUES; ${blocked}`);
  }
  assert(noWal || failedRecovery || mode === 'terminal', `Unknown probe: ${mode}`);
  return db.run(insert);
}

try {
  if (noWal) {
    assert.deepEqual(await db.get('PRAGMA journal_mode'), { journal_mode: 'delete' });
    assert.deepEqual(await db.get('PRAGMA synchronous'), { synchronous: 2 });
  }
  const schema = 'CREATE TABLE writes (id INTEGER PRIMARY KEY)';
  await db.run(schema);
  await db.run('INSERT INTO writes VALUES (1)');
  await db.run('PRAGMA busy_timeout = 0');
  if (guarded) {
    const table = sqliteTable('writes', { id: integer('id') });
    const statement = db.insert(table).values({ id: 2 });
    const close = Sqlite3Transaction.prototype.close;
    if (mode === 'guarded-abort') {
      Sqlite3Transaction.prototype.close = () => {
        throw new Error('rollback failed');
      };
      let checks = 0;
      try {
        await assert.rejects(
          db.runGuardedWrite(statement, () => {
            if (++checks === 3) {
              throw new Error('aborted after SQL');
            }
          }),
          AggregateError,
        );
        assert(client.closed);
      } finally {
        Sqlite3Transaction.prototype.close = close;
      }
    } else {
      const writer = mode === 'guarded-writer';
      const lock = await contender.transaction(writer ? 'write' : 'read');
      await lock.execute('SELECT id FROM writes');
      await db.run('PRAGMA busy_timeout = 400');
      if (mode === 'guarded-close') {
        Sqlite3Transaction.prototype.close = function () {
          close.call(this);
          throw new Error('rollback reported failure');
        };
      }
      const write = () => db.runGuardedWrite(statement, () => {}, Date.now() + (writer ? 0 : 50));
      try {
        await assert.rejects(write(), (err: Error) => /locked|busy/i.test(`${err} ${err.cause}`));
      } finally {
        Sqlite3Transaction.prototype.close = close;
        await lock.rollback();
      }
      assert.deepEqual(await db.get('PRAGMA busy_timeout'), { timeout: 400 });
      assert.deepEqual(await persistedIds(), [1]);
      await write();
      assert.deepEqual(await db.get('PRAGMA busy_timeout'), { timeout: 400 });
      assert.deepEqual(await persistedIds(), [1, 2]);
    }
  } else {
    if (attached) {
      await contender.execute(schema);
    }

    if (mode === 'reconnect-failure') {
      client.reconnect = async () => {
        throw new Error('Cannot reconnect');
      };
    }
    failJournalRead = mode === 'configuration-failure';
    const lock = await contender.transaction('write');
    try {
      await assert.rejects(writeWhileLocked(), (err: Error) => {
        assert.match(`${err} ${err.cause}`, /SQLITE_BUSY|SQLITE_LOCKED/);
        return true;
      });
      assert.equal(callbackCalls, mode === 'callback' ? 1 : 0);
    } finally {
      await lock.rollback();
    }
    if (attached) {
      assert.deepEqual((await contender.execute('SELECT id FROM writes')).rows, []);
    }

    const next = 'INSERT INTO writes VALUES (100)';
    if (failedRecovery) {
      await assert.rejects(db.run(next).execute(), (err: Error) =>
        /closed/i.test(String(err.cause)),
      );
      await assert.rejects(
        db.transaction(async () => {
          callbackCalls++;
        }),
        /closed/i,
      );
      assert.equal(callbackCalls, 0);
      assert(client.closed);
    } else {
      assert.deepEqual(await db.get('PRAGMA busy_timeout'), { timeout: 0 });
      assert.deepEqual(await db.get('PRAGMA foreign_keys'), { foreign_keys: 1 });
      assert.deepEqual(await db.get('PRAGMA synchronous'), { synchronous: noWal ? 2 : 1 });
      assert.deepEqual(await db.get('PRAGMA wal_autocheckpoint'), { wal_autocheckpoint: 1000 });
      assert.equal((await db.run(next)).rowsAffected, 1);
    }
    const ids = failedRecovery ? [1] : mode === 'script' ? [1, 2, 100] : [1, 100];
    assert.deepEqual(await persistedIds(), ids);
    await closeDb();
    assert.deepEqual(await persistedIds(), ids);
  }
} finally {
  contender.close();
  await closeDb();
}
console.log('database probe passed');
