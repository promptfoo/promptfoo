import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import * as yaml from 'js-yaml';
import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

type Step = { name?: string; run?: string; shell?: string; env?: Record<string, string> };
const workflow = yaml.load(
  fs.readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/main.yml'), 'utf8'),
) as { jobs: { test: { steps: Step[] } } };

const serialTests = [
  'test/release-artifact.test.ts',
  'test/examples/integrationCrewai.test.ts',
  'test/examples/integrationInspectOsworldProvider.test.ts',
  'test/python/python-subprocess-cancellation.test.ts',
  'test/python/worker.lifecycle.test.ts',
];

it.each([
  {
    name: 'Test',
    os: 'Windows',
    expected: ['--shard=2/3', ...serialTests.map((file) => `--exclude=${file}`)],
  },
  { name: 'Test', os: 'Linux', expected: ['--coverage'] },
  { name: 'Test', os: 'macOS', expected: [] },
  {
    name: 'Test process fixtures without parallel workers',
    os: 'Windows',
    expected: [...serialTests, '--maxWorkers=1'],
  },
  {
    name: 'Test real filesystem MCP integration',
    os: 'Windows',
    expected: [
      'test/codeScans/mcp/filesystem.integration.test.ts',
      '--maxWorkers=1',
      '--reporter=verbose',
    ],
  },
])('forwards arguments for $name on $os', ({ name, os, expected }) => {
  const step = workflow.jobs.test.steps.find((step) => step.name === name);
  if (!step?.run) {
    throw new Error(`Missing CI step: ${name}`);
  }
  // Assert the shell on every platform. The Windows default (PowerShell) loses npm's --.
  expect(step.shell).toBe('bash');
  const cwd = createTempDir('ci-test-arguments-');
  onTestFinished(() => removeTempDir(cwd));
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ scripts: { test: 'node argv.cjs', 'test:integration': 'node argv.cjs' } }),
  );
  fs.writeFileSync(
    path.join(cwd, 'argv.cjs'),
    "require('node:fs').writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));\n",
  );
  fs.writeFileSync(path.join(cwd, 'step.sh'), step.run);

  // Use PATH for both Bash and the real npm shim, as the hosted runner does.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUNNER_OS: os,
    npm_config_cache: path.join(cwd, 'npm-cache'),
  };
  for (const [key, value] of Object.entries(step.env ?? {})) {
    env[key] = value
      .replace('${{ matrix.node }}', '22.22')
      .replace('${{ matrix.shard }}', os === 'Windows' ? '2' : '');
  }
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', 'step.sh'], {
    cwd,
    encoding: 'utf8',
    env,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(cwd, 'argv.json'), 'utf8'))).toEqual(expected);
});
