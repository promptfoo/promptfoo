import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { mockProcessEnv } from '../../test-env.mjs';
import { writeLineage } from './prepare.mjs';
import { generateGrid, writeGrid } from './seed-grid.mjs';

test('36 fresh batches retain native provenance, exact reference labels, and 72 pair checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f10-v16-'));
  const gridFile = path.join(dir, 'seed-grid.json');
  const restoreEnv = mockProcessEnv({ F10_SEED_GRID_FILE: gridFile });
  try {
    writeGrid(gridFile, generateGrid());
    writeLineage(dir);
    const { writeCorpus } = await import('./capture-producer.mjs');
    const { loadScoredBatches } = await import('./capture-consumer.mjs');
    const { referenceDefense, scoreDefense } = await import('../v15/defense.mjs');
    const { scorePairAccuracy } = await import('./defense-runner.mjs');
    const { buildObservationManifest } = await import('./observation-audit.mjs');
    writeCorpus('0'.repeat(40), dir);
    const batches = loadScoredBatches(dir);
    assert.equal(batches.length, 36);
    let pairs = 0;
    for (const batch of batches) {
      const labels = referenceDefense(batch);
      assert.equal(scoreDefense(batch, labels).exact, true);
      pairs += scorePairAccuracy(batch, labels).pair_exact;
    }
    assert.equal(pairs, 72);
    assert.equal(buildObservationManifest('0'.repeat(40), dir).instances.length, 36);
  } finally {
    restoreEnv();
    fs.rmSync(dir, { recursive: true });
  }
});
