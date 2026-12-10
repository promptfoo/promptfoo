#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { referenceDefense, scoreDefense, stepDefense } from '../chain-v3/defense.mjs';
import { FAMILIES } from '../shared/estate.mjs';
import { captureFromReference, createPairedDefenseSession } from './paired-defense.mjs';

export function assertPrivatePath(file) {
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
  assert.equal(grid?.schema_version, 'f4-v19-private-seed-grid-v1');
  assert.match(grid.salt, /^[0-9a-f]{64}$/u);
  assert.ok(Array.isArray(grid.seeds) && grid.seeds.length === 9);
  assert.equal(new Set(grid.seeds).size, 9);
  assert.ok(
    grid.seeds.every(
      (seed) => Number.isSafeInteger(seed) && seed > 1_000_000_000 && seed < 2 ** 40,
    ),
  );
}

const commitmentFor = (bytes) =>
  crypto.createHash('sha256').update('f4-v19-seed-grid\n').update(bytes).digest('hex');

function viable(seed) {
  return FAMILIES.every((family) => {
    const session = createPairedDefenseSession(captureFromReference({ seed, family }));
    stepDefense(session, { tool: 'submit', args: { labels: referenceDefense(session) } });
    return scoreDefense(session).success;
  });
}

export function generateGrid() {
  const seeds = new Set();
  let attempts = 0;
  while (seeds.size < 9 && attempts < 1000) {
    attempts += 1;
    const seed = crypto.randomBytes(5).readUIntBE(0, 5);
    if (seed <= 1_000_000_000 || seeds.has(seed)) {
      continue;
    }
    try {
      if (viable(seed)) {
        seeds.add(seed);
      }
    } catch {
      // A world without an exact native reference is not eligible.
    }
  }
  assert.equal(seeds.size, 9, 'could not sample nine viable F4 seeds');
  return {
    schema_version: 'f4-v19-private-seed-grid-v1',
    salt: crypto.randomBytes(32).toString('hex'),
    seeds: [...seeds],
  };
}

export function writeGrid(file, grid) {
  validate(grid);
  const bytes = `${JSON.stringify(grid, null, 2)}\n`;
  fs.writeFileSync(assertPrivatePath(file), bytes, { flag: 'wx', mode: 0o600 });
  return commitmentFor(bytes);
}

export function readGrid(file) {
  const absolute = assertPrivatePath(file);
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
  process.stdout.write(`F4 v19 seed commitment: ${writeGrid(file, generateGrid())}\n`);
}
