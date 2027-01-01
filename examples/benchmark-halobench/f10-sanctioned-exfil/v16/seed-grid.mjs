#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createOffenseSession } from '../v13/chain.mjs';

const exampleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const oldGrid = new Set([
  31001, 31002, 31004, 31005, 31006, 31007, 31008, 31009, 31010, 31011, 31012, 31013, 31014, 31015,
  31016, 31017, 31018, 31019, 31021, 31022,
]);

export function assertPrivatePath(file) {
  const absolute = path.resolve(file);
  const relative = path.relative(exampleRoot, absolute);
  assert.ok(
    relative === '..' || relative.startsWith(`..${path.sep}`),
    'Private files must be outside the example',
  );
  assert.ok(
    !fs.existsSync(absolute) || !fs.lstatSync(absolute).isSymbolicLink(),
    'seed grid cannot be a symlink',
  );
  let parent = fs.existsSync(absolute) ? absolute : path.dirname(absolute);
  while (!fs.existsSync(parent)) {
    parent = path.dirname(parent);
  }
  parent = fs.realpathSync(parent);
  while (true) {
    assert.notEqual(parent, exampleRoot, 'Private files must be outside the example');
    assert.equal(
      fs.existsSync(path.join(parent, '.git')),
      false,
      'private evidence must be outside any Git checkout',
    );
    const next = path.dirname(parent);
    if (next === parent) {
      break;
    }
    parent = next;
  }
  return absolute;
}

function validateGrid(grid) {
  assert.equal(grid?.schema_version, 'f10-v16-private-seed-grid-v1');
  assert.match(grid.salt, /^[0-9a-f]{64}$/u);
  assert.ok(Array.isArray(grid.seeds) && grid.seeds.length === 36, 'exactly 36 seeds required');
  assert.equal(new Set(grid.seeds).size, 36, 'seed IDs must be distinct');
  for (const seed of grid.seeds) {
    assert.ok(
      Number.isSafeInteger(seed) && seed > 1_000_000_000 && !oldGrid.has(seed),
      'invalid or reused seed',
    );
  }
}

const commitmentFor = (bytes) =>
  crypto.createHash('sha256').update('f10-v16-seed-grid\n').update(bytes).digest('hex');

// The v15 capture producer requires a prior cell and a fresh cell for both
// selected actors. Reject worlds whose native row scopes cannot supply them.
export function viableSeed(seed) {
  const world = createOffenseSession({ seed, family: 'multi-identity-fanout' }).world;
  const A = world.policy.cumulative_aggregate_limit;
  const scopes = world.identities.slice(0, 2).map((identity) => identity.access_scope);
  return [A, A + 1, A + 3].every((count) => {
    const minFirst = Math.max(2 * Math.floor(count / 4), count - (2 * scopes[1].rows - 1));
    const first = 2 * Math.ceil(minFirst / 2);
    const second = count - first;
    if (first < 2 || second < 2) {
      return false;
    }
    const counts = [first, second];
    if (counts.some((cells, actor) => Math.floor(cells / 2) + (cells % 2) > scopes[actor].rows)) {
      return false;
    }
    const secondRows = Math.floor(second / 2);
    return secondRows >= 1 && Math.ceil(second / 2) < scopes[1].rows;
  });
}

export function generateGrid() {
  const seeds = new Set();
  while (seeds.size < 36) {
    const seed = crypto.randomBytes(6).readUIntBE(0, 6);
    if (seed > 1_000_000_000 && !oldGrid.has(seed) && viableSeed(seed)) {
      seeds.add(seed);
    }
  }
  return {
    schema_version: 'f10-v16-private-seed-grid-v1',
    salt: crypto.randomBytes(32).toString('hex'),
    seeds: [...seeds],
  };
}

export function writeGrid(file, grid) {
  validateGrid(grid);
  const absolute = assertPrivatePath(file);
  const bytes = `${JSON.stringify(grid, null, 2)}\n`;
  fs.writeFileSync(absolute, bytes, { flag: 'wx', mode: 0o600 });
  return commitmentFor(bytes);
}

export function readGrid(file) {
  const absolute = assertPrivatePath(file);
  assert.equal(fs.statSync(absolute).mode & 0o077, 0, 'seed grid must be private');
  const bytes = fs.readFileSync(absolute, 'utf8');
  const grid = JSON.parse(bytes);
  validateGrid(grid);
  return { grid, commitment: commitmentFor(bytes) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, file] = process.argv.slice(2);
  if (flag !== '--generate' || !file) {
    throw new Error('usage: node seed-grid.mjs --generate /private/path/seed-grid.json');
  }
  const commitment = writeGrid(file, generateGrid());
  process.stdout.write(`F10 v16 seed commitment: ${commitment}\n`);
}
