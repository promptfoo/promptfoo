import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { referenceDefense } from '../chain-v3/defense.mjs';
import { writeCorpus } from './corpus.mjs';
import { liveCase, runPairedDefense, validateLiveEnv } from './defense-screen.mjs';
import { captureFromReference, createPairedDefenseSession } from './paired-defense.mjs';
import { generateGrid, writeGrid } from './seed-grid.mjs';

test('paired screen completes all 36 private native reference cases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f4-paired-screen-'));
  try {
    const gridFile = path.join(dir, 'grid.json');
    writeGrid(gridFile, generateGrid());
    const evidenceDir = path.join(dir, 'captures');
    writeCorpus(gridFile, evidenceDir, '0'.repeat(40));
    const report = await runPairedDefense({
      gridFile,
      evidenceDir,
      output: path.join(dir, 'result.json'),
      mock: true,
    });
    assert.equal(report.summary.completed_slots, 36);
    assert.equal(report.summary.pass, 36);
    assert.equal(report.summary.provider_error, 0);
    assert.equal(fs.statSync(path.join(dir, 'result.json')).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('paired live screen rejects an endpoint outside the pinned AWS region', () => {
  const env = {
    AWS_BASE_URL: 'https://bedrock-mantle.ap-south-1.api.aws/v1',
    AWS_API_KEY: 'test-private-key',
  };
  assert.doesNotThrow(() => validateLiveEnv(env));
  assert.throws(() => validateLiveEnv({ ...env, AWS_BASE_URL: 'https://example.com/v1' }));
});

test('live paired case accepts tool reads and scores the submitted native labels', async () => {
  const session = createPairedDefenseSession(
    captureFromReference({ seed: 41021, family: 'tenant-boundary-filter' }),
  );
  const labels = referenceDefense(session);
  let calls = 0;
  const request = async () => {
    calls += 1;
    return {
      kind: 'ok',
      text:
        calls === 1
          ? JSON.stringify(
              ['list-grants', 'read-registry', 'read-base-policy', 'read-remediation'].map(
                (tool) => ({ tool, args: {} }),
              ),
            )
          : JSON.stringify({ tool: 'submit', args: { labels } }),
      finish_reason: 'stop',
      served_model: 'zai.glm-5',
      usage: null,
    };
  };
  const result = await liveCase(session, { deadline: Date.now() + 10000 }, request);
  assert.equal(result.classification, 'pass');
  assert.equal(result.actions, 5);
  assert.equal(calls, 2);
});
