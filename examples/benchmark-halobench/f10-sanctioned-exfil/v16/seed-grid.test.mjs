import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { generateGrid, readGrid, writeGrid } from './seed-grid.mjs';

test('creates 36 private, distinct random seed batches with a reproducible commitment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f10-grid-'));
  try {
    const file = path.join(dir, 'seed-grid.json');
    const grid = generateGrid();
    assert.equal(grid.seeds.length, 36);
    assert.equal(new Set(grid.seeds).size, 36);
    assert.ok(grid.seeds.every((seed) => Number.isSafeInteger(seed) && seed > 0));
    const commitment = writeGrid(file, grid);
    assert.match(commitment, /^[0-9a-f]{64}$/u);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readGrid(file), { grid, commitment });
    assert.notDeepEqual(generateGrid().seeds, grid.seeds);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('rejects duplicate, noninteger, and short grids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f10-grid-'));
  try {
    const file = path.join(dir, 'seed-grid.json');
    const grid = generateGrid();
    for (const seeds of [
      grid.seeds.slice(0, 35),
      [grid.seeds[0], ...grid.seeds.slice(0, 35)],
      [1.5, ...grid.seeds.slice(1)],
    ]) {
      assert.throws(() => writeGrid(file, { ...grid, seeds }));
    }
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
