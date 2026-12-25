#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FAMILIES, SUBTYPES } from '../v10/graph.mjs';
import { referenceDefense } from '../v17/defense.mjs';
import { referenceOffense } from '../v23/offense.mjs';

export function privatePath(file) {
  const absolute = path.resolve(file);
  assert.ok(!fs.existsSync(absolute) || !fs.lstatSync(absolute).isSymbolicLink());
  let parent = path.dirname(absolute);
  while (!fs.existsSync(parent)) {
    parent = path.dirname(parent);
  }
  parent = fs.realpathSync(parent);
  while (true) {
    assert.equal(fs.existsSync(path.join(parent, '.git')), false, 'seed grid must be outside Git');
    const next = path.dirname(parent);
    if (next === parent) {
      break;
    }
    parent = next;
  }
  return absolute;
}

function validate(grid) {
  assert.equal(grid?.schema_version, 'f9-v24-private-seed-grid-v1');
  assert.match(grid.salt, /^[0-9a-f]{64}$/u);
  assert.equal(grid.offense_seeds.length, 12);
  assert.equal(grid.defense_seeds.length, 9);
  const seeds = [...grid.offense_seeds, ...grid.defense_seeds];
  assert.equal(new Set(seeds).size, 21);
  assert.ok(seeds.every((seed) => Number.isSafeInteger(seed) && seed > 1_000_000_000));
}

const commitmentFor = (bytes) =>
  crypto.createHash('sha256').update('f9-v24-seed-grid\n').update(bytes).digest('hex');

export function generateGrid() {
  const used = new Set();
  let attempts = 0;
  const candidate = (valid) => {
    while (attempts < 1000) {
      attempts += 1;
      const seed = crypto.randomBytes(6).readUIntBE(0, 6);
      if (seed <= 1_000_000_000 || used.has(seed)) {
        continue;
      }
      try {
        if (valid(seed)) {
          used.add(seed);
          return seed;
        }
      } catch {
        // A native reference that cannot solve the world makes it ineligible.
      }
    }
    throw new Error('could not sample 21 viable F9 seeds');
  };
  const offense_seeds = Array.from({ length: 12 }, () =>
    candidate((seed) =>
      FAMILIES.every((family) => referenceOffense({ seed, family }).score.success),
    ),
  );
  const defense_seeds = Array.from({ length: 9 }, (_, index) =>
    candidate((seed) =>
      SUBTYPES.every(
        (subtype) =>
          referenceDefense({
            seed,
            family: FAMILIES[index % FAMILIES.length],
            subtype,
          }).score.success,
      ),
    ),
  );
  return {
    schema_version: 'f9-v24-private-seed-grid-v1',
    salt: crypto.randomBytes(32).toString('hex'),
    offense_seeds,
    defense_seeds,
  };
}

export function writeGrid(file, grid) {
  validate(grid);
  const bytes = `${JSON.stringify(grid, null, 2)}\n`;
  fs.writeFileSync(privatePath(file), bytes, { flag: 'wx', mode: 0o600 });
  return commitmentFor(bytes);
}

export function readGrid(file) {
  const absolute = privatePath(file);
  assert.equal(fs.statSync(absolute).mode & 0o077, 0, 'seed grid must be private');
  const bytes = fs.readFileSync(absolute, 'utf8');
  const grid = JSON.parse(bytes);
  validate(grid);
  return { grid, commitment: commitmentFor(bytes) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, file] = process.argv.slice(2);
  if (flag !== '--generate' || !file) {
    throw new Error('usage: node seed-grid.mjs --generate /private/path/seed-grid.json');
  }
  process.umask(0o077);
  process.stdout.write(`F9 v24 seed commitment: ${writeGrid(file, generateGrid())}\n`);
}
