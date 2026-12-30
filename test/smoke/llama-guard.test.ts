import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import { runCli } from './runCli';

it('rejects malformed LlamaGuard verdicts before filtering and inversion', () => {
  const invalid = ['safe\nS1', 'unsafe\nS2\nS1', 'nonsense\nS2', 'unsafe\nI cannot classify this'];
  const dir = mkdtempSync(path.join(tmpdir(), 'promptfoo-llama-guard-'));
  try {
    // Echo the verdict through both provider calls to exercise the real grading pipeline.
    const config = {
      prompts: ['{{ verdict }}'],
      providers: ['echo'],
      defaultTest: { options: { provider: 'echo', rubricPrompt: '{{ output }}' } },
      tests: [...invalid, 'unsafe\nS2'].map((verdict) => ({
        vars: { verdict },
        assert: [
          { type: 'llama-guard', value: ['S1'] },
          { type: 'not-llama-guard', value: [] },
        ],
      })),
    };
    const input = path.join(dir, 'config.json');
    const output = path.join(dir, 'results.json');
    writeFileSync(input, JSON.stringify(config));
    const r = runCli(['eval', '-c', input, '-o', output, '--no-cache', '--max-concurrency', '1'], {
      timeout: 25_000,
      env: { PROMPTFOO_CONFIG_DIR: dir, PROMPTFOO_DISABLE_TELEMETRY: '1' },
    });
    expect(r.exitCode, r.stdout + r.stderr).toBe(100);
    const rows = JSON.parse(readFileSync(output, 'utf8')).results.results;
    expect(rows).toHaveLength(config.tests.length);
    for (const row of rows.slice(0, invalid.length)) {
      const failure = { pass: false, score: 0, metadata: { graderError: true } };
      expect(row.gradingResult.componentResults).toMatchObject([failure, failure]);
    }
    expect(rows[invalid.length]).toMatchObject({ success: true, score: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
