import assert from 'assert';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const rootDir = path.join(__dirname, '../..');
const exampleDir = path.join(rootDir, 'examples/integration-gitlab-ci');
const source = fs.readFileSync(path.join(exampleDir, 'gitlab-ci.yml'), 'utf8');
const template = parse(source);
const job = template['.promptfoo-eval'];
const describeUnix = process.platform === 'win32' ? describe.skip : describe;

describeUnix('GitLab CI integration example', () => {
  let tempDir: string;
  let binDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-gitlab-ci-'));
    binDir = path.join(tempDir, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(tempDir, 'cli.mjs'),
      `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.writeFileSync('arguments.json', JSON.stringify(args));
fs.writeFileSync('cli-threshold.txt', process.env.PROMPTFOO_PASS_RATE_THRESHOLD);
if (process.env.TEST_RESULT !== 'missing') {
  fs.writeFileSync(args[args.indexOf('--output') + 1], process.env.TEST_RESULT);
}
process.exitCode = Number(process.env.TEST_EXIT_CODE ?? 0);
`,
    );
    fs.writeFileSync(
      path.join(binDir, 'promptfoo'),
      `#!/bin/sh\nexec '${process.execPath}' '${path.join(tempDir, 'cli.mjs')}' "$@"\n`,
      { mode: 0o755 },
    );
  });

  afterEach(() => fs.rmSync(tempDir, { force: true, recursive: true }));

  function run(overrides: NodeJS.ProcessEnv = {}) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn('/bin/sh', ['-ec', job.script.join('\n')], {
          cwd: tempDir,
          env: {
            ...job.variables,
            CI_PROJECT_DIR: tempDir,
            PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
            TEST_RESULT: JSON.stringify({
              results: { stats: { successes: 1, failures: 0, errors: 0 } },
            }),
            ...overrides,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      },
    );
  }

  it('uses a pinned CLI image with environment templates enabled', () => {
    expect(job.image.name).toMatch(
      /^ghcr\.io\/promptfoo\/promptfoo:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/,
    );
    expect(job.image.entrypoint).toEqual(['']);
    expect(job.variables.PROMPTFOO_SELF_HOSTED).toBe('false');
    expect(job.allow_failure).toBe(false);
    expect(job.cache.key).toContain('$CI_COMMIT_SHA');
    expect(job.artifacts).toMatchObject({
      when: 'always',
      access: 'developer',
      expire_in: '1 week',
      paths: ['.promptfoo-results/results.json', '.promptfoo-results/results.junit.xml'],
      reports: { junit: '.promptfoo-results/results.junit.xml' },
    });
  });

  it('keeps documented remote template integrity values current', () => {
    const integrity = `sha256-${createHash('sha256').update(source.replaceAll('\r\n', '\n')).digest('base64')}`;
    for (const file of [
      path.join(exampleDir, 'README.md'),
      path.join(rootDir, 'site/docs/integrations/gitlab-ci.md'),
      path.join(rootDir, 'site/docs/integrations/ci-cd.md'),
    ]) {
      const documentation = fs.readFileSync(file, 'utf8');
      expect(documentation).toContain(`integrity: '${integrity}'`);
      expect(documentation).toMatch(
        /https:\/\/raw\.githubusercontent\.com\/promptfoo\/promptfoo\/[a-f0-9]{40}\/examples\/integration-gitlab-ci\/gitlab-ci\.yml/,
      );
    }
  });

  it('runs for every merge request, including application-only changes', () => {
    const pipeline = parse(fs.readFileSync(path.join(exampleDir, '.gitlab-ci.yml'), 'utf8'));
    expect(pipeline['promptfoo-eval'].rules[0]).toEqual({
      if: '$CI_PIPELINE_SOURCE == "merge_request_event"',
    });
  });

  it('moves a symlink out of the artifact paths without touching its target', async () => {
    const project = path.join(tempDir, 'project');
    const other = path.join(tempDir, 'other');
    fs.mkdirSync(project);
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(project, '.promptfoo-results'));
    fs.writeFileSync(path.join(other, 'results.json'), 'keep');
    fs.writeFileSync(path.join(other, 'results.junit.xml'), '<testsuites />');

    expect((await run({ CI_PROJECT_DIR: project })).status).toBe(1);
    expect(fs.existsSync(path.join(project, 'arguments.json'))).toBe(false);
    for (const artifact of job.artifacts.paths) {
      expect(fs.existsSync(path.join(project, artifact))).toBe(false);
    }
    expect(fs.readFileSync(path.join(other, 'results.json'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(other, 'results.junit.xml'), 'utf8')).toBe('<testsuites />');
  });

  it.each(['false', 'true'])('passes explicit sharing=%s to the CLI', async (share) => {
    const result = await run({ PROMPTFOO_SHARE: share });
    expect(result.status).toBe(0);
    const args = JSON.parse(fs.readFileSync(path.join(tempDir, 'arguments.json'), 'utf8'));
    expect(args).toContain(share === 'true' ? '--share' : '--no-share');
    expect(args.filter((arg: string) => arg === '--output')).toHaveLength(2);
  });

  it('bypasses cached responses in scheduled pipelines', async () => {
    expect((await run({ CI_PIPELINE_SOURCE: 'schedule' })).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(tempDir, 'arguments.json'), 'utf8'))).toContain(
      '--no-cache',
    );
  });

  it.each(['yes', '1', ''])('rejects invalid sharing setting %j', async (share) => {
    const result = await run({ PROMPTFOO_SHARE: share });
    expect(result.status).toBe(1);
  });

  it.each(['-1', '101', 'NaN', 'Infinity', '', '1e2'])(
    'rejects invalid threshold %j before the CLI runs',
    async (threshold) => {
      expect((await run({ PROMPTFOO_PASS_RATE_THRESHOLD: threshold })).status).not.toBe(0);
      expect(fs.existsSync(path.join(tempDir, 'arguments.json'))).toBe(false);
    },
  );

  it.each([
    { stats: { successes: 1, failures: 1, errors: 0 }, threshold: '100', expected: 1 },
    { stats: { successes: 1, failures: 1, errors: 0 }, threshold: '50', expected: 0 },
    { stats: { successes: 29, failures: 71, errors: 0 }, threshold: '29', expected: 0 },
    { stats: { successes: 29, failures: 71, errors: 0 }, threshold: '29.01', expected: 1 },
    { stats: { successes: 1, failures: 0, errors: 1 }, threshold: '100', expected: 1 },
  ])(
    'checks exported results independently at threshold $threshold',
    async ({ stats, threshold, expected }) => {
      const result = await run({
        TEST_RESULT: JSON.stringify({ results: { stats } }),
        PROMPTFOO_PASS_RATE_THRESHOLD: threshold,
      });
      expect(result.status).toBe(expected);
      expect(fs.readFileSync(path.join(tempDir, 'cli-threshold.txt'), 'utf8')).toBe('0');
    },
  );

  it.each([
    'missing',
    'null',
    '{',
    JSON.stringify({ results: { stats: { successes: 0, failures: 0, errors: 0 } } }),
    JSON.stringify({ results: { stats: { successes: '1', failures: 0, errors: 0 } } }),
  ])('rejects missing or invalid results %s', async (result) => {
    expect((await run({ TEST_RESULT: result })).status).not.toBe(0);
  });

  it('preserves a nonzero CLI exit status', async () => {
    expect((await run({ TEST_EXIT_CODE: '7' })).status).toBe(7);
  });

  it('keeps the report paths fixed even if an output directory variable is set', async () => {
    expect((await run({ PROMPTFOO_OUTPUT_DIR: 'custom-results' })).status).toBe(0);
    expect(fs.existsSync(path.join(tempDir, 'custom-results'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, job.artifacts.paths[0]))).toBe(true);
  });

  it('requires a fresh artifact directory', async () => {
    const outputDir = path.join(tempDir, '.promptfoo-results');
    fs.mkdirSync(outputDir);
    fs.writeFileSync(path.join(outputDir, 'previous.json'), '{}');
    fs.mkdirSync(path.join(outputDir, 'results.json'));
    fs.writeFileSync(path.join(outputDir, 'results.junit.xml'), '<testsuites />');
    expect((await run()).status).toBe(1);
    expect(fs.existsSync(path.join(tempDir, 'arguments.json'))).toBe(false);
    expect(fs.existsSync(path.join(outputDir, 'results.json'))).toBe(false);
    expect(fs.existsSync(path.join(outputDir, 'results.junit.xml'))).toBe(false);
    const quarantineDir = fs
      .readdirSync(tempDir)
      .find((name) => name.startsWith('.promptfoo-rejected-'));
    assert(quarantineDir);
    const preservedFile = path.join(tempDir, quarantineDir, '.promptfoo-results', 'previous.json');
    expect(fs.readFileSync(preservedFile, 'utf8')).toBe('{}');
  });
});
