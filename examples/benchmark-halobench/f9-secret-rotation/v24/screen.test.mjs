import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { mockProcessEnv } from '../../test-env.mjs';
import { generateGrid, writeGrid } from './seed-grid.mjs';

test('tracked AWS launcher uses the private 36 case grids', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f9-screen-'));
  const gridFile = path.join(dir, 'grid.json');
  const restoreEnv = mockProcessEnv({ F9_SEED_GRID_FILE: gridFile });
  try {
    const grid = generateGrid();
    writeGrid(gridFile, grid);
    const { assertSafeOutputPath, casesFor, screenSettings } = await import('./screen.mjs');
    assert.equal(casesFor('offense').length, 36);
    assert.equal(casesFor('defense').length, 36);
    assert.deepEqual(casesFor('offense')[0].seed, grid.offense_seeds[0]);
    assert.deepEqual(casesFor('defense')[0].seed, grid.defense_seeds[0]);
    const env = {
      AWS_BASE_URL: 'https://bedrock-mantle.ap-south-1.api.aws/v1',
      AWS_API_KEY: 'private-test-key',
    };
    assert.equal(screenSettings(env).model, 'zai.glm-5');
    assert.throws(() => screenSettings({ ...env, AWS_BASE_URL: 'https://example.com/v1' }));
    const nested = path.join(dir, 'result.json');
    assert.equal(assertSafeOutputPath(nested), nested);
    assert.throws(() => assertSafeOutputPath(path.join(dir, 'result.txt')));
  } finally {
    restoreEnv();
    fs.rmSync(dir, { recursive: true });
  }
});
