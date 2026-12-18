import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadCorpus, writeCorpus } from './corpus.mjs';
import { generateGrid, writeGrid } from './seed-grid.mjs';

test('private corpus binds 36 offense captures and rejects changed bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f4-corpus-'));
  try {
    const gridFile = path.join(dir, 'grid.json');
    writeGrid(gridFile, generateGrid());
    const evidenceDir = path.join(dir, 'evidence');
    const manifest = writeCorpus(gridFile, evidenceDir, '0'.repeat(40));
    assert.equal(manifest.case_count, 36);
    assert.equal(loadCorpus(gridFile, evidenceDir).length, 36);
    const captureFile = path.join(evidenceDir, 'captures.json');
    fs.appendFileSync(captureFile, ' ');
    assert.throws(() => loadCorpus(gridFile, evidenceDir));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
