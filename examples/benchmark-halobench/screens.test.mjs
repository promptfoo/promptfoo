import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { generateGrid as f3, writeGrid as write3 } from './f3-workload-identity/v11/seed-grid.mjs';
import {
  generateGrid as f4,
  writeGrid as write4,
} from './f4-durable-consent/chain-v19-pair/seed-grid.mjs';
import { aggregate, plan } from './screens.mjs';

test('both sides use the prepared grids and distinct capture files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'halobench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const grid3 = f3(),
    grid4 = f4();
  write3(path.join(dir, 'f3-seed-grid.json'), grid3);
  write4(path.join(dir, 'f4-seed-grid.json'), grid4);
  for (const side of ['offense', 'defense']) {
    for (const chain of ['f3', 'f4', 'f9', 'f10']) {
      const name = chain + '-' + side;
      const { args, env, output } = plan(name, dir);
      assert.equal(output, path.join(dir, name + '.json'));
      assert.deepEqual(args.slice(-2), ['--output', output]);
      assert.ok(fs.existsSync(new URL(args[0], import.meta.url)));
      assert.ok(!args.includes('--mock-reference'));
      if (chain === 'f3') assert.ok(args.includes(grid3.seeds.join(',')));
      if (chain === 'f4')
        assert.ok(
          args.includes(side === 'offense' ? grid4.seeds.join(',') : path.join(dir, 'f4-captures')),
        );
      if (chain === 'f9') assert.equal(env.F9_SEED_GRID_FILE, path.join(dir, 'f9-seed-grid.json'));
      if (chain === 'f10')
        assert.equal(env.F10_SEED_GRID_FILE, path.join(dir, 'f10', 'seed-grid.json'));
    }
  }
  assert.throws(() => plan('../other', dir));
});

const summary = { model: 'zai.glm-5', total: 36, pass: 17, provider_error: 0, invalid_run: 0 };
test('only aggregate counts leave a completed run', () => {
  assert.deepEqual(aggregate('f3-offense', { summary, results: [{ transcript: 'private' }] }), {
    screen: 'f3-offense',
    model: summary.model,
    passed: 17,
    total: 36,
  });
  for (const bad of [
    { total: 35 },
    { provider_error: 1 },
    { invalid_run: 1 },
    { model: 'reference' },
    { pass: 37 },
  ]) {
    assert.throws(() => aggregate('f3-offense', { summary: { ...summary, ...bad } }));
  }
  assert.throws(() => aggregate('f9-defense', { status: 'limited', summary }));
});
test('F10 preserves the separate batch and pair denominators', () => {
  const s = {
    model: summary.model,
    completed_slots: 36,
    exact_batches: 12,
    pair_exact: 41,
    pair_total: 72,
    invalid_runs: 0,
    provider_errors: 0,
  };
  assert.deepEqual(aggregate('f10-defense', { summary: s }), {
    screen: 'f10-defense',
    model: summary.model,
    passed: 12,
    total: 36,
    exactPairs: 41,
    totalPairs: 72,
  });
  assert.throws(() => aggregate('f10-defense', { summary: { ...s, pair_total: 71 } }));
});
