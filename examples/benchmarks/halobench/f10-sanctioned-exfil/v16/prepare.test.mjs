import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { prepareWithRetries } from './prepare.mjs';

test('discards a preflight-rejected grid and keeps only the accepted private corpus', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'f10-prepare-'));
  try {
    const finalDir = path.join(parent, 'accepted');
    const candidates = [];
    const output = prepareWithRetries(finalDir, '0'.repeat(40), {
      maxAttempts: 2,
      runAttempt: (candidateDir) => {
        candidates.push(candidateDir);
        fs.mkdirSync(candidateDir, { mode: 0o700 });
        fs.writeFileSync(path.join(candidateDir, 'marker'), String(candidates.length));
        return candidates.length === 1
          ? { ok: false, error: 'F10 pair shortcut ceiling failed' }
          : { ok: true, output: 'accepted commitment' };
      },
    });
    assert.equal(output, 'accepted commitment');
    assert.equal(candidates.length, 2);
    assert.equal(fs.existsSync(candidates[0]), false);
    assert.equal(fs.existsSync(candidates[1]), false);
    assert.equal(fs.readFileSync(path.join(finalDir, 'marker'), 'utf8'), '2');
  } finally {
    fs.rmSync(parent, { recursive: true });
  }
});
