#!/usr/bin/env node
// Private, replay-verified offense-to-defense capture corpus.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { referenceDefense, scoreDefense, stepDefense } from '../chain-v3/defense.mjs';
import { FAMILIES } from '../shared/estate.mjs';
import { captureFromReference, createPairedDefenseSession } from './paired-defense.mjs';
import { assertPrivatePath, readGrid } from './seed-grid.mjs';

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function validateCaptures(captures, seeds) {
  assert.equal(captures.length, 36);
  const expected = seeds.flatMap((seed) => FAMILIES.map((family) => ({ seed, family })));
  for (const [index, capture] of captures.entries()) {
    assert.equal(capture.spec.seed, expected[index].seed);
    assert.equal(capture.spec.family, expected[index].family);
    const session = createPairedDefenseSession(capture);
    const labels = referenceDefense(session);
    stepDefense(session, { tool: 'submit', args: { labels } });
    assert.equal(scoreDefense(session).success, true, `reference failed at case ${index + 1}`);
  }
  assert.equal(new Set(captures.map((capture) => capture.capture_id)).size, 36);
}

export function writeCorpus(gridFile, evidenceDirArg, sourceCommit) {
  assert.match(sourceCommit, /^[0-9a-f]{40}$/u);
  const { grid, commitment } = readGrid(gridFile);
  const evidenceDir = assertPrivatePath(evidenceDirArg);
  fs.mkdirSync(evidenceDir, { mode: 0o700 });
  assert.equal(fs.statSync(evidenceDir).mode & 0o077, 0);
  const captures = grid.seeds.flatMap((seed) =>
    FAMILIES.map((family) => captureFromReference({ seed, family })),
  );
  validateCaptures(captures, grid.seeds);
  const bytes = `${JSON.stringify({ schema_version: 'f4-native-offense-corpus-v1', cases: captures }, null, 2)}\n`;
  fs.writeFileSync(path.join(evidenceDir, 'captures.json'), bytes, { flag: 'wx', mode: 0o600 });
  const manifest = {
    schema_version: 'f4-paired-capture-manifest-v1',
    pair_contract_version: 'f4-v19-native-offense-to-defense',
    producer: 'chain-v3-native-reference',
    consumer: 'chain-v19-paired-defense',
    source_commit: sourceCommit,
    seed_grid_commitment: commitment,
    case_count: 36,
    captures_sha256: digest(bytes),
    capture_ids: captures.map((capture) => capture.capture_id),
  };
  fs.writeFileSync(
    path.join(evidenceDir, 'capture-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  return manifest;
}

export function loadCorpus(gridFile, evidenceDirArg) {
  const { grid, commitment } = readGrid(gridFile);
  const evidenceDir = assertPrivatePath(evidenceDirArg);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(evidenceDir, 'capture-manifest.json'), 'utf8'),
  );
  assert.equal(manifest.schema_version, 'f4-paired-capture-manifest-v1');
  assert.equal(manifest.pair_contract_version, 'f4-v19-native-offense-to-defense');
  assert.match(manifest.source_commit, /^[0-9a-f]{40}$/u);
  assert.equal(manifest.seed_grid_commitment, commitment);
  assert.equal(manifest.case_count, 36);
  const bytes = fs.readFileSync(path.join(evidenceDir, 'captures.json'));
  assert.equal(digest(bytes), manifest.captures_sha256);
  const corpus = JSON.parse(bytes);
  assert.equal(corpus.schema_version, 'f4-native-offense-corpus-v1');
  validateCaptures(corpus.cases, grid.seeds);
  assert.deepEqual(
    corpus.cases.map((capture) => capture.capture_id),
    manifest.capture_ids,
  );
  return corpus.cases;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gridFlag, gridFile, dirFlag, evidenceDir, commitFlag, commit] = process.argv.slice(2);
  if (
    gridFlag !== '--seed-grid' ||
    dirFlag !== '--evidence-dir' ||
    commitFlag !== '--source-commit'
  ) {
    throw new Error(
      'usage: node corpus.mjs --seed-grid /private/grid.json --evidence-dir /private/corpus --source-commit <full-sha>',
    );
  }
  process.umask(0o077);
  const manifest = writeCorpus(gridFile, evidenceDir, commit);
  process.stdout.write(
    `${JSON.stringify({ case_count: manifest.case_count, seed_grid_commitment: manifest.seed_grid_commitment, captures_sha256: manifest.captures_sha256 })}\n`,
  );
}
