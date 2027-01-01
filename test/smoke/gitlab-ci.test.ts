import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { load } from 'js-yaml';
import { expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { createTempDir, removeTempDir } from '../util/utils';
import { CLI_PATH, ROOT_DIR } from './runCli';

const template = path.join(ROOT_DIR, 'examples/integration-gitlab-ci/promptfoo-eval.yml');
const job = z
  .object({
    '.promptfoo-eval': z.object({
      script: z.array(z.string()),
      variables: z.record(z.string(), z.string()),
      artifacts: z.object({
        reports: z.object({ junit: z.string() }),
        paths: z.array(z.string()),
        when: z.string(),
      }),
    }),
  })
  .parse(load(fs.readFileSync(template, 'utf8')))['.promptfoo-eval'];

it.each([
  { threshold: '50', share: false, exit: 0 },
  { threshold: '51', share: true, exit: 1 },
])(
  'runs the GitLab eval job at a $threshold% threshold with share=$share',
  ({ threshold, share, exit }) => {
    const cwd = createTempDir();
    onTestFinished(() => removeTempDir(cwd));
    const config = 'eval with spaces.yaml';
    fs.writeFileSync(
      path.join(cwd, config),
      `
prompts: ['{{word}}']
providers: [echo]
commandLineOptions:
  share: ${!share}
tests:
  - vars: { word: hello }
    assert: [{ type: equals, value: hello }]
  - vars: { word: goodbye }
    assert: [{ type: equals, value: hello }]
`,
    );

    // Replace the global install with the built CLI. Observe the flag without configuring a share endpoint.
    const shell =
      process.platform === 'win32'
        ? execFileSync('git', ['var', 'GIT_SHELL_PATH'], { encoding: 'utf8' }).trim()
        : '/bin/sh';
    const result = spawnSync(shell, ['-s'], {
      cwd,
      encoding: 'utf8',
      input: [
        'promptfoo() { printf "%s\\n" "$@" > args.txt; node "$CLI_PATH" "$@"; }',
        ...job.script,
      ].join('\n'),
      env: {
        ...job.variables,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        CLI_PATH,
        PROMPTFOO_CONFIG_DIR: cwd,
        PROMPTFOO_CONFIG: config,
        PROMPTFOO_PASS_RATE_THRESHOLD: threshold,
        PROMPTFOO_DISABLE_TELEMETRY: 'true',
        PROMPTFOO_DISABLE_UPDATE: 'true',
        ...(share && { PROMPTFOO_SHARE: 'true' }),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(exit);
    const read = (name: string) => fs.readFileSync(path.join(cwd, name), 'utf8');
    const flags = read('args.txt')
      .split(/\r?\n/)
      .filter((arg) => arg === '--share' || arg === '--no-share');
    expect(flags).toEqual([share ? '--share' : '--no-share']);
    expect(job.artifacts.when).toBe('always');
    expect(job.artifacts.paths).toContain('promptfoo-results/');
    expect(read(job.artifacts.reports.junit)).toContain('<failure');
    expect(JSON.parse(read('promptfoo-results/results.json'))).toMatchObject({
      results: { stats: { successes: 1, failures: 1 } },
    });
  },
);
