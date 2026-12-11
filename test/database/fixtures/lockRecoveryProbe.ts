import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client/node';
import { Sqlite3Client } from '@libsql/client/sqlite3';
import { closeDb, getDb, getDbPath, isDbOpen } from '../../../src/database';

assert(process.env.PROMPTFOO_CONFIG_DIR);
const mode = process.argv[2];
const noWal = mode === 'wal-failure' || mode === 'wal-refused';
const failedRecovery = ['reconnect-failure', 'configuration-failure', 'close-failure'].includes(
  mode,
);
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
const closeClient = client.close.bind(client);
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
  if (attached) {
    await contender.execute(schema);
  }

  if (mode === 'close-failure') {
    client.close = () => {
      throw new Error('Cannot close');
    };
  }
  if (mode === 'reconnect-failure' || mode === 'close-failure') {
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
    await assert.rejects(db.run(next).execute(), (err: Error) => /closed/i.test(String(err.cause)));
    await assert.rejects(
      db.transaction(async () => {
        callbackCalls++;
      }),
      /closed/i,
    );
    assert.equal(callbackCalls, 0);
    assert.equal(client.closed, mode !== 'close-failure');
    assert.equal(isDbOpen(), false);

    const replacement = await getDb();
    assert.notEqual(replacement.$client, client);
    assert.equal((await replacement.run('INSERT INTO writes VALUES (5)')).rowsAffected, 1);
    await assert.rejects(db.all('SELECT id FROM writes'), (err: Error) =>
      /closed/i.test(`${err} ${err.cause}`),
    );
    assert.equal(await getDb(), replacement);
  } else {
    assert.deepEqual(await db.get('PRAGMA busy_timeout'), { timeout: 0 });
    assert.deepEqual(await db.get('PRAGMA foreign_keys'), { foreign_keys: 1 });
    assert.deepEqual(await db.get('PRAGMA synchronous'), { synchronous: noWal ? 2 : 1 });
    assert.deepEqual(await db.get('PRAGMA wal_autocheckpoint'), { wal_autocheckpoint: 1000 });
    assert.equal((await db.run(next)).rowsAffected, 1);
  }
  const ids = failedRecovery ? [1, 5] : mode === 'script' ? [1, 2, 100] : [1, 100];
  assert.deepEqual(await persistedIds(), ids);
  await closeDb();
  assert.deepEqual(await persistedIds(), ids);
} finally {
  contender.close();
  if (mode === 'close-failure') {
    closeClient();
  }
  await closeDb();
}
console.log('database probe passed');
