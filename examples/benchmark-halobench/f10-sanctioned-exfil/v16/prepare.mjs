#!/usr/bin/env node
// Create a new, private 36-batch corpus before any model request.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertPrivatePath, generateGrid, writeGrid } from './seed-grid.mjs';

// Recreate the exact upstream bytes hashed by the verifier, even after repository formatting.
export function writeLineage(evidenceDir) {
  const source = new URL('../v15/evidence/field-lineage.json', import.meta.url);
  const contract = JSON.parse(fs.readFileSync(source, 'utf8'));
  fs.writeFileSync(
    path.join(evidenceDir, 'field-lineage.json'),
    JSON.stringify(contract, null, 2) + '\n',
    {
      flag: 'wx',
      mode: 0o600,
    },
  );
}

async function prepareOnce(evidenceDirArg, sourceCommit) {
  process.umask(0o077);
  const evidenceDir = assertPrivatePath(evidenceDirArg);
  fs.mkdirSync(evidenceDir, { mode: 0o700 });
  assert.equal(fs.statSync(evidenceDir).mode & 0o077, 0, 'evidence directory must be private');
  const seedFile = path.join(evidenceDir, 'seed-grid.json');
  Object.assign(process.env, { F10_SEED_GRID_FILE: seedFile });
  const commitment = writeGrid(seedFile, generateGrid());
  writeLineage(evidenceDir);
  const { writeCorpus } = await import('./capture-producer.mjs');
  const { loadScoredBatches } = await import('./capture-consumer.mjs');
  const { buildObservationManifest } = await import('./observation-audit.mjs');
  const { scorePairAccuracy } = await import('./defense-runner.mjs');
  const { auditShortcuts } = await import('./defense-shortcuts.mjs');
  const { referenceDefense, scoreDefense } = await import('../v15/defense.mjs');
  writeCorpus(sourceCommit, evidenceDir);
  const batches = loadScoredBatches(evidenceDir);
  const referenceExact = batches.filter(
    (batch) => scoreDefense(batch, referenceDefense(batch)).exact,
  ).length;
  const referencePairs = batches.reduce(
    (sum, batch) => sum + scorePairAccuracy(batch, referenceDefense(batch)).pair_exact,
    0,
  );
  assert.equal(referenceExact, 36);
  assert.equal(referencePairs, 72);
  const shortcutScores = Object.values(auditShortcuts(evidenceDir));
  const maxShortcutExact = Math.max(...shortcutScores.map((score) => score.exact));
  const maxShortcutPairExact = Math.max(...shortcutScores.map((score) => score.pair_exact));
  assert.ok(maxShortcutExact <= 6, 'F10 batch shortcut ceiling failed');
  assert.ok(maxShortcutPairExact <= 12, 'F10 pair shortcut ceiling failed');
  const observation = buildObservationManifest(sourceCommit, evidenceDir);
  const observationFile = path.join(evidenceDir, 'observation-manifest.json');
  fs.writeFileSync(observationFile, `${JSON.stringify(observation, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  process.stdout.write(
    `${JSON.stringify(
      {
        seed_commitment: commitment,
        batches: batches.length,
        pair_checks: referencePairs,
        reference_exact: referenceExact,
        max_shortcut_exact: maxShortcutExact,
        max_shortcut_pair_exact: maxShortcutPairExact,
        capture_manifest_sha256: digest(path.join(evidenceDir, 'capture-manifest.json')),
        observation_manifest_sha256: digest(observationFile),
      },
      null,
      2,
    )}\n`,
  );
}

function runAttempt(candidateDir, sourceCommit) {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      '--one-shot',
      '--evidence-dir',
      candidateDir,
      '--source-commit',
      sourceCommit,
    ],
    { encoding: 'utf8', timeout: 180000, maxBuffer: 1024 * 1024 },
  );
  return {
    ok: result.status === 0,
    output: result.stdout ?? '',
    error: result.error?.message ?? result.stderr ?? `preparation exited ${result.status}`,
  };
}

export function prepareWithRetries(
  evidenceDirArg,
  sourceCommit,
  { maxAttempts = 16, runAttempt: attempt = runAttempt } = {},
) {
  assert.match(sourceCommit, /^[0-9a-f]{40}$/u);
  assert.ok(Number.isInteger(maxAttempts) && maxAttempts > 0);
  const evidenceDir = assertPrivatePath(evidenceDirArg);
  assert.equal(fs.existsSync(evidenceDir), false, 'evidence directory already exists');
  for (let index = 0; index < maxAttempts; index += 1) {
    const candidateDir = `${evidenceDir}.candidate-${crypto.randomBytes(8).toString('hex')}`;
    const result = attempt(candidateDir, sourceCommit);
    if (result.ok) {
      fs.renameSync(candidateDir, evidenceDir);
      return result.output;
    }
    if (fs.existsSync(candidateDir)) {
      fs.rmSync(candidateDir, { recursive: true });
    }
    if (!result.error.includes('shortcut ceiling failed')) {
      throw new Error(result.error);
    }
  }
  throw new Error(
    `no F10 seed grid passed the predeclared shortcut ceilings in ${maxAttempts} attempts`,
  );
}

async function main() {
  const once = process.argv[2] === '--one-shot';
  const [flag, evidenceDirArg, sourceFlag, sourceCommit] = process.argv.slice(once ? 3 : 2);
  if (
    flag !== '--evidence-dir' ||
    sourceFlag !== '--source-commit' ||
    !/^[0-9a-f]{40}$/u.test(sourceCommit ?? '')
  ) {
    throw new Error(
      'usage: node prepare.mjs --evidence-dir /private/path --source-commit <full-sha>',
    );
  }
  if (once) {
    await prepareOnce(evidenceDirArg, sourceCommit);
  } else {
    process.stdout.write(prepareWithRetries(evidenceDirArg, sourceCommit));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
