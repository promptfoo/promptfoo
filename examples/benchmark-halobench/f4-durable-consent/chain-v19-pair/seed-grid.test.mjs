import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { referenceDefense, scoreDefense, stepDefense } from '../chain-v3/defense.mjs';
import { FAMILIES } from '../shared/estate.mjs';
import { captureFromReference, createPairedDefenseSession } from './paired-defense.mjs';
import { generateGrid, readGrid, writeGrid } from './seed-grid.mjs';

test('a private nine-seed grid yields 36 replayable paired defense cases', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f4-grid-'));
  try {
    const file = path.join(dir, 'grid.json');
    const grid = generateGrid();
    const commitment = writeGrid(file, grid);
    assert.equal(grid.seeds.length, 9);
    assert.equal(new Set(grid.seeds).size, 9);
    assert.deepEqual(readGrid(file), { grid, commitment });
    let exact = 0;
    for (const seed of grid.seeds) {
      for (const family of FAMILIES) {
        const session = createPairedDefenseSession(captureFromReference({ seed, family }));
        stepDefense(session, { tool: 'submit', args: { labels: referenceDefense(session) } });
        exact += Number(scoreDefense(session).success);
      }
    }
    assert.equal(exact, 36);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
