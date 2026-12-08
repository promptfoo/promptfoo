import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client/node';
import { closeDb, getDb, isDbOpen } from '../../../src/database';

assert(process.env.PROMPTFOO_CONFIG_DIR);
const file = path.join(process.env.PROMPTFOO_CONFIG_DIR, 'promptfoo.db');
const wal = process.argv[2] === 'wal-enabled';
const db = await getDb();
assert.equal(isDbOpen(), true);
assert.deepEqual(await db.get('PRAGMA busy_timeout'), { timeout: 5000 });
if (wal) {
  assert.deepEqual(await db.get('PRAGMA synchronous'), { synchronous: 1 });
  assert.deepEqual(await db.get('PRAGMA wal_autocheckpoint'), { wal_autocheckpoint: 1000 });
}
await db.run('CREATE TABLE writes (id INTEGER PRIMARY KEY)');
assert.equal(existsSync(file + '-wal'), wal);
const gate = new EventEmitter();
const started = once(gate, 'started');
const transaction = db.transaction(async (tx) => {
  await tx.run('INSERT INTO writes VALUES (1)');
  await assert.rejects(db.run('INSERT INTO writes VALUES (9)').execute(), (err: Error) =>
    /transaction handle/.test(String(err.cause)),
  );
  gate.emit('started');
  await once(gate, 'release');
  await assert.rejects(closeDb(), /inside a transaction/);
  await tx.run('INSERT INTO writes VALUES (2)');
});
await Promise.race([started, transaction]);
const accepted = db.run('INSERT INTO writes VALUES (3)').execute();
const closing = closeDb();
const secondClose = closeDb().then(() => assert.equal(isDbOpen(), false));
try {
  await assert.rejects(getDb(), /closing/);
  await assert.rejects(db.run('INSERT INTO writes VALUES (4)').execute(), (err: Error) =>
    /closing/.test(String(err.cause)),
  );
  await assert.rejects(
    db.transaction(async () => {}),
    /closing/,
  );
} finally {
  gate.emit('release');
}
await Promise.all([transaction, accepted, closing, secondClose]);
assert.equal(isDbOpen(), false);
try {
  const reopened = await getDb();
  await assert.rejects(db.run('INSERT INTO writes VALUES (5)').execute());
  assert.deepEqual(await reopened.all('SELECT id FROM writes ORDER BY id'), [
    { id: 1 },
    { id: 2 },
    { id: 3 },
  ]);
} finally {
  await closeDb();
}
const reader = createClient({ url: pathToFileURL(file).href });
try {
  const journal = await reader.execute('PRAGMA journal_mode');
  assert.equal(journal.rows[0].journal_mode, wal ? 'wal' : 'delete');
  const writes = await reader.execute('SELECT id FROM writes ORDER BY id');
  assert.deepEqual(
    writes.rows.map((row) => row.id),
    [1, 2, 3],
  );
} finally {
  reader.close();
}
console.log('database probe passed');
