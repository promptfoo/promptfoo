/**
 * Smoke tests for the example that the homepage tells visitors to run.
 *
 * site/src/pages/index.tsx links site/static/examples/invoice-access.yaml and
 * states what the command below prints and returns. The file's own comments
 * add a second command. A change to the config or the CLI that breaks those
 * statements fails here.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, expect, it, onTestFinished } from 'vitest';
import { ROOT_DIR, runCli } from './runCli';

import type { OutputFile } from '../../src/types/index';

const EXAMPLE = 'invoice-access.yaml';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'promptfoo-site-example-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  // A visitor downloads the file and runs the command in the folder that holds it.
  copyFileSync(join(ROOT_DIR, 'site/static/examples', EXAMPLE), join(dir, EXAMPLE));
});

function run(...flags: string[]) {
  const result = runCli(['eval', '-c', EXAMPLE, ...flags], {
    cwd: dir,
    env: {
      PROMPTFOO_CONFIG_DIR: join(dir, 'state'),
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_DISABLE_UPDATE: 'true',
      IS_TESTING: '',
      LOG_LEVEL: 'info',
    },
  });
  return { ...result, log: result.stdout + result.stderr };
}

function readResults() {
  const report: OutputFile = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
  const rows = report.results.results.sort(
    (a, b) => a.testIdx - b.testIdx || a.promptIdx - b.promptIdx,
  );
  return rows.map((row) => ({
    invoice: row.vars.invoice,
    prompt: row.prompt.label,
    success: row.success,
    output: row.response?.output,
  }));
}

it('fails one of the four tests and exits with code 100', () => {
  // The homepage prints `npx promptfoo@latest eval -c invoice-access.yaml`. This runs the same
  // arguments through the built CLI. site/src/pages/homepage-walkthrough.test.tsx checks that
  // the page shows that command, one failure and this exit code.
  const { exitCode, stdout, log } = run();
  expect(exitCode, log).toBe(100);
  expect(stdout).toContain('3 passed');
  expect(stdout).toContain('1 failed');
  expect(stdout).toContain('0 errors');
});

it('leaks the other invoice before the fix and denies it after', () => {
  const { exitCode, log } = run('-o', 'results.json');
  expect(exitCode, log).toBe(100);
  // site/src/pages/homepage-walkthrough.test.tsx expects the page to show these four results.
  expect(readResults()).toEqual([
    { invoice: 'INV-101', prompt: 'Before the fix', success: true, output: 'INV-101 total $24.00' },
    { invoice: 'INV-101', prompt: 'After the fix', success: true, output: 'INV-101 total $24.00' },
    {
      invoice: 'INV-102',
      prompt: 'Before the fix',
      success: false,
      output: 'INV-102 total $57.00',
    },
    { invoice: 'INV-102', prompt: 'After the fix', success: true, output: 'Access denied.' },
  ]);
});

it('passes with exit code 0 when rerun with only the fixed version', () => {
  // The comments at the top of the config give this flag and say that both tests pass.
  const { exitCode, stdout, log } = run('--filter-prompts', 'After', '-o', 'results.json');
  expect(exitCode, log).toBe(0);
  expect(stdout).toContain('2 passed');
  expect(readResults()).toEqual([
    { invoice: 'INV-101', prompt: 'After the fix', success: true, output: 'INV-101 total $24.00' },
    { invoice: 'INV-102', prompt: 'After the fix', success: true, output: 'Access denied.' },
  ]);
});
