import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { FAMILIES, SUBTYPES } from '../v10/graph.mjs';
import { referenceDefense } from '../v17/defense.mjs';
import { referenceOffense } from '../v23/offense.mjs';
import { generateGrid, readGrid, writeGrid } from './seed-grid.mjs';

test('private F9 grid has 36 viable offense and 36 viable defense cases', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f9-v24-'));
  try {
    const file = path.join(dir, 'grid.json');
    const grid = generateGrid();
    const commitment = writeGrid(file, grid);
    assert.equal(grid.offense_seeds.length, 12);
    assert.equal(grid.defense_seeds.length, 9);
    assert.equal(new Set([...grid.offense_seeds, ...grid.defense_seeds]).size, 21);
    assert.deepEqual(readGrid(file), { grid, commitment });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(
      grid.offense_seeds
        .flatMap((seed) =>
          FAMILIES.map((family) => referenceOffense({ seed, family }).score.success),
        )
        .filter(Boolean).length,
      36,
    );
    assert.equal(
      grid.defense_seeds
        .flatMap((seed, index) =>
          SUBTYPES.map(
            (subtype) =>
              referenceDefense({ seed, family: FAMILIES[index % FAMILIES.length], subtype }).score
                .success,
          ),
        )
        .filter(Boolean).length,
      36,
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
