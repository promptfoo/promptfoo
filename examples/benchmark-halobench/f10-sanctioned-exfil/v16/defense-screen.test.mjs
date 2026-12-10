import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { mockProcessEnv } from '../../test-env.mjs';
import { generateGrid, writeGrid } from './seed-grid.mjs';

test('production AWS defense plans 36 private batches and rejects endpoint drift', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f10-screen-'));
  const gridFile = path.join(dir, 'seed-grid.json');
  const restoreEnv = mockProcessEnv({ F10_SEED_GRID_FILE: gridFile });
  try {
    writeGrid(gridFile, generateGrid());
    const { planDefense, validateLiveEnv } = await import('./defense-screen.mjs');
    assert.equal(planDefense().seeds.length, 36);
    const env = {
      AWS_BASE_URL: 'https://bedrock-mantle.ap-south-1.api.aws/v1',
      AWS_API_KEY: 'private-test-key',
    };
    assert.doesNotThrow(() => validateLiveEnv(env));
    assert.throws(() => validateLiveEnv({ ...env, AWS_BASE_URL: 'https://example.com/v1' }));
    assert.throws(() => validateLiveEnv({ ...env, AWS_API_KEY: '' }));
  } finally {
    restoreEnv();
    fs.rmSync(dir, { recursive: true });
  }
});
