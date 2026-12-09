import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client/node';
import { closeDb, getDb, getDbPath, isDbOpen } from '../../../src/database';
import logger from '../../../src/logger';

assert(process.env.PROMPTFOO_CONFIG_DIR);
const reader = process.argv[2] === 'reader';
const db = await getDb();
const file = getDbPath();
const url = pathToFileURL(file).href;
const other = createClient({ url });
const insert = 'INSERT INTO writes DEFAULT VALUES';
const select = 'SELECT id FROM writes ORDER BY id';
const walBytes = () => statSync(file + '-wal').size;

await db.run('PRAGMA wal_autocheckpoint = 0');
await db.run('CREATE TABLE writes (id INTEGER PRIMARY KEY)');
await db.run(insert);
assert(walBytes() > 0);

const checkpoints: Array<{ level: string; status?: Record<string, unknown> }> = [];
for (const level of ['warn', 'debug'] as const) {
  logger[level] = (message, status) => {
    if (/checkpoint/i.test(message)) {
      checkpoints.push({ level, status });
    }
  };
}

let start: number;
let elapsedAtClose: number;
let remainingBytes: number;
try {
  if (reader) {
    const { shutdownGracefully } = await import('../../../src/mainUtils');
    const tx = await other.transaction('read');
    await tx.execute(select);
    await db.run(insert);
    start = performance.now();
    await shutdownGracefully();
    await tx.rollback();
  } else {
    const tx = await other.transaction('write');
    // Disable the native wait so the contender can release on this event loop
    // while the accepted write retries and closeDb waits for it.
    await db.run('PRAGMA busy_timeout = 0');
    start = performance.now();
    const release = sleep(300).then(() => tx.rollback());
    const write = db.run(insert).execute();
    await Promise.all([release, write, closeDb()]);
  }
  elapsedAtClose = performance.now() - start;
  // The other connection keeps the WAL file alive after close.
  remainingBytes = walBytes();
  assert.equal(isDbOpen(), false);
} finally {
  other.close();
}
const verifier = createClient({ url });
try {
  assert.deepEqual(
    (await verifier.execute(select)).rows.map((row) => row.id),
    [1, 2],
  );
} finally {
  verifier.close();
}

const status = checkpoints[0]?.status;
if (reader) {
  assert(remainingBytes > 0);
  assert.equal(status?.busy, 1);
  assert(typeof status.log === 'number' && typeof status.checkpointed === 'number');
  assert(status.log > status.checkpointed);
} else {
  assert.equal(remainingBytes, 0);
  assert.equal(status?.busy, 0);
}
assert.deepEqual(
  checkpoints.map((entry) => entry.level),
  [reader ? 'warn' : 'debug'],
);

// An early forced exit during shutdown must fail the parent test.
process.once('exit', () => {
  // The reader exercises the process watchdog. The writer waits for accepted work and close.
  const elapsed = reader ? performance.now() - start : elapsedAtClose;
  assert(elapsed < 2_500, `shutdown took ${elapsed} ms`);
  console.log('database probe passed');
});
