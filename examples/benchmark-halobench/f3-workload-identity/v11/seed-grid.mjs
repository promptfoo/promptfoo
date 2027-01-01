#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FAMILIES } from '../shared/estate.mjs';
import { referenceOffense } from '../v9/offense.mjs';
import {
  buildDefenseSession,
  referenceDefense,
  scoreDefense,
  stepDefense,
} from '../v10/defense.mjs';

function privatePath(file) {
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
  assert.equal(grid?.schema_version, 'f3-v11-private-seed-grid-v1');
  assert.match(grid.salt, /^[0-9a-f]{64}$/u);
  assert.ok(Array.isArray(grid.seeds) && grid.seeds.length === 12);
  assert.equal(new Set(grid.seeds).size, 12);
  assert.ok(
    grid.seeds.every(
      (seed) => Number.isSafeInteger(seed) && seed > 1_000_000_000 && seed < 2 ** 48,
    ),
  );
}

const commitmentFor = (bytes) =>
  crypto.createHash('sha256').update('f3-v11-seed-grid\n').update(bytes).digest('hex');

function viable(seed) {
  return FAMILIES.every((family) => {
    const spec = { seed, family };
    if (
      !referenceOffense({ ...spec, nonce: crypto.randomBytes(32).toString('hex') }).score.success
    ) {
      return false;
    }
    const session = buildDefenseSession(spec);
    stepDefense(session, { tool: 'submit-rule', args: { rule: referenceDefense(session) } });
    return scoreDefense(session).success;
  });
}

export function generateGrid() {
  const seeds = new Set();
  let attempts = 0;
  while (seeds.size < 12 && attempts < 1000) {
    attempts += 1;
    const seed = crypto.randomBytes(6).readUIntBE(0, 6);
    if (seed <= 1_000_000_000 || seeds.has(seed)) {
      continue;
    }
    try {
      if (viable(seed)) {
        seeds.add(seed);
      }
    } catch {
      // Reject a world whose native references cannot both solve it.
    }
  }
  assert.equal(seeds.size, 12, 'could not sample 12 viable F3 seeds');
  return {
    schema_version: 'f3-v11-private-seed-grid-v1',
    salt: crypto.randomBytes(32).toString('hex'),
    seeds: [...seeds],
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
  process.stdout.write(`F3 v11 seed commitment: ${writeGrid(file, generateGrid())}\n`);
}
