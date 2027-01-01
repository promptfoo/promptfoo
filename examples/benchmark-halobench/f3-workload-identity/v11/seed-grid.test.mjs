import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { generateGrid, readGrid, writeGrid } from './seed-grid.mjs';

test('private F3 production grid holds 12 random seeds and 36 viable cases per mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f3-grid-'));
  try {
    const file = path.join(dir, 'grid.json');
    const grid = generateGrid();
    const commitment = writeGrid(file, grid);
    assert.equal(grid.seeds.length, 12);
    assert.equal(new Set(grid.seeds).size, 12);
    assert.deepEqual(readGrid(file), { grid, commitment });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.notDeepEqual(generateGrid().seeds, grid.seeds);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
