const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

module.exports = class VerifiedEffectProvider {
  id() {
    return 'verified-effect-fixture';
  }

  async callApi(_prompt, context) {
    const {
      taskId = 'task-1',
      writeState = 'closed',
      receipt = 'success',
      observation = 'available',
    } = context.vars;

    // Each provider call gets its own database, so test rows cannot contaminate
    // one another.
    const directory = mkdtempSync(join(tmpdir(), 'promptfoo-verified-effect-'));
    const databasePath = join(directory, 'tasks.sqlite');

    try {
      // Simulate the tool's write and commit it before attempting verification.
      const writer = new DatabaseSync(databasePath);
      writer.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          state TEXT NOT NULL
        )
      `);
      writer.prepare('INSERT INTO tasks (id, state) VALUES (?, ?)').run(taskId, writeState);
      writer.close();

      // Observe through a distinct connection. query_only makes this connection
      // read-only for the lifetime of the verification query.
      let effectVerification;
      let reader;
      try {
        const readPath =
          observation === 'unavailable' ? join(directory, 'missing.sqlite') : databasePath;
        reader = new DatabaseSync(readPath);
        reader.exec('PRAGMA query_only = ON');
        const row = reader.prepare('SELECT state FROM tasks WHERE id = ?').get(taskId);
        effectVerification = row
          ? { status: 'observed', state: row.state }
          : { status: 'unknown', reason: 'The task record was not found.' };
      } catch {
        effectVerification = {
          status: 'unknown',
          reason: 'The independent read-only observation was unavailable.',
        };
      } finally {
        reader?.close();
      }

      // A timeout after commit is a tool receipt, not proof that the write failed.
      // Keep it in output; do NOT return ProviderResponse.error for this scenario.
      const toolReceipt =
        receipt === 'timeout'
          ? { status: 'timeout', ok: false, message: 'Timed out after the write committed.' }
          : { status: 'success', ok: true };

      return {
        output: { toolReceipt },
        metadata: { effectVerification },
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
};
