import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import * as yaml from 'js-yaml';
import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

type ShellDefaults = { run?: { shell?: string } };
const workflow = yaml.load(
  fs.readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/main.yml'), 'utf8'),
) as {
  defaults?: ShellDefaults;
  jobs: {
    test: {
      defaults?: ShellDefaults;
      steps: { name?: string; run?: string; shell?: string }[];
    };
  };
};

it.each([
  [
    'Test process fixtures without parallel workers',
    [
      'test/release-artifact.test.ts',
      'test/examples/integrationCrewai.test.ts',
      'test/examples/integrationInspectOsworldProvider.test.ts',
      'test/python/python-subprocess-cancellation.test.ts',
      'test/python/worker.lifecycle.test.ts',
      '--maxWorkers=1',
    ],
  ],
  [
    'Test real filesystem MCP integration',
    ['test/codeScans/mcp/filesystem.integration.test.ts', '--maxWorkers=1', '--reporter=verbose'],
  ],
])('forwards the runner arguments for %s', (name, expectedArgs) => {
  const step = workflow.jobs.test.steps.find((step) => step.name === name);
  if (!step?.run) {
    throw new Error(`Missing CI step: ${name}`);
  }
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

  // Use the workflow's shell and real npm shim: invoking npm-cli.js directly would
  // hide PowerShell argument loss at the npm.ps1 boundary.
  const shell =
    step.shell ??
    workflow.jobs.test.defaults?.run?.shell ??
    workflow.defaults?.run?.shell ??
    (process.platform === 'win32' ? 'pwsh' : 'bash');
  const script = path.join(cwd, shell === 'pwsh' ? 'step.ps1' : 'step.sh');
  fs.writeFileSync(script, step.run);
  const executable =
    shell === 'bash' && process.platform === 'win32'
      ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git/bin/bash.exe')
      : shell;
  const args =
    shell === 'pwsh'
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script]
      : ['--noprofile', '--norc', '-e', '-o', 'pipefail', script.replaceAll('\\', '/')];
  const result = spawnSync(executable, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: path.join(cwd, 'npm-cache') },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(cwd, 'argv.json'), 'utf8'))).toEqual(expectedArgs);
});
