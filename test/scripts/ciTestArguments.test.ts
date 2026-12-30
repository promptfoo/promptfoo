import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { load } from 'js-yaml';
import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

type Step = { name?: string; shell?: string; run?: string };
const file = new URL('../../.github/workflows/main.yml', import.meta.url);
const workflow = load(fs.readFileSync(file, 'utf8')) as {
  jobs: { test: { steps: Step[] } };
};
const serial = [
  'test/evaluator/explicitRuntime.test.ts',
  'test/release-artifact.test.ts',
  'test/examples/integrationCrewai.test.ts',
  'test/examples/integrationInspectOsworldProvider.test.ts',
  'test/python/python-subprocess-cancellation.test.ts',
  'test/python/worker.lifecycle.test.ts',
  'test/redteam/pdf.test.ts',
  'test/redteam/strategies/pdf.test.ts',
  'test/scripts/migrationDiagnostics.test.ts',
];

it.each([
  ['Test', ['--shard=2/3', ...serial.map((file) => `--exclude=${file}`)]],
  ['Test process fixtures without parallel workers', [...serial, '--maxWorkers=1']],
  [
    'Test real filesystem MCP integration',
    ['test/codeScans/mcp/filesystem.integration.test.ts', '--maxWorkers=1', '--reporter=verbose'],
  ],
])('forwards Windows arguments to Vitest for %s', (name, expected) => {
  const step = workflow.jobs.test.steps.find((step) => step.name === name);
  expect.assert(step?.run, `Missing CI command for ${name}`);
  expect(step.shell).toBe('bash');

  // Select Windows shard 2, keeping the actual argument strings from the workflow.
  const input = step.run
    .replace(/\$\{\{ matrix\.shard && format\('([^']+)', matrix\.shard\) .*?\}\}/, '$1')
    .replace('{0}', '2')
    .replace(/\$\{\{ runner\.os == 'Linux' .*?\}\}/, '')
    .replace(/\$\{\{ startsWith\(matrix\.os, 'windows-'\) && '([^']+)' .*?\}\}/, '$1');

  const cwd = createTempDir('ci-test-arguments-');
  onTestFinished(() => removeTempDir(cwd));
  const capture = 'node -e "console.log(JSON.stringify(process.argv.slice(1)))" --';
  const scripts = { test: capture, 'test:integration': capture };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
  const output = execFileSync('bash', ['-e', '-o', 'pipefail'], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, npm_config_loglevel: 'silent' },
  });
  expect(JSON.parse(output)).toEqual(expected);
});
