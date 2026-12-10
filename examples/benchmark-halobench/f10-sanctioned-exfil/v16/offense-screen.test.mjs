import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { mockProcessEnv } from '../../test-env.mjs';
import { generateGrid, writeGrid } from './seed-grid.mjs';

test('production offense reuses all 36 committed private seed IDs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f10-offense-'));
  const gridFile = path.join(dir, 'seed-grid.json');
  const restoreEnv = mockProcessEnv({ F10_SEED_GRID_FILE: gridFile });
  try {
    const grid = generateGrid();
    const commitment = writeGrid(gridFile, grid);
    const { planOffense } = await import('./offense-screen.mjs');
    assert.deepEqual(planOffense().seeds, grid.seeds);
    assert.equal(planOffense().seedCommitment, commitment);
  } finally {
    restoreEnv();
    fs.rmSync(dir, { recursive: true });
  }
});
