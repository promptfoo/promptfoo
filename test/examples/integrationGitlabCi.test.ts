import assert from 'assert';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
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

describe('GitLab CI template', () => {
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
    const guide = fs.readFileSync(
      path.join(rootDir, 'site/docs/integrations/gitlab-ci.md'),
      'utf8',
    );
    const example = guide.split('```yaml title=".gitlab-ci.yml"')[1].split('```')[0];
    const pipeline = parse(example);
    expect(pipeline.include).toEqual([
      {
        integrity,
        remote: expect.stringMatching(
          /^https:\/\/raw\.githubusercontent\.com\/promptfoo\/promptfoo\/[a-f0-9]{40}\/examples\/integration-gitlab-ci\/gitlab-ci\.yml$/,
        ),
      },
    ]);
    const local = parse(fs.readFileSync(path.join(exampleDir, '.gitlab-ci.yml'), 'utf8'));
    expect(pipeline['promptfoo-eval']).toMatchObject(local['promptfoo-eval']);
  });

  it('runs for every merge request, including application-only changes', () => {
    const pipeline = parse(fs.readFileSync(path.join(exampleDir, '.gitlab-ci.yml'), 'utf8'));
    expect(pipeline['promptfoo-eval'].rules[0]).toEqual({
      if: '$CI_PIPELINE_SOURCE == "merge_request_event"',
    });
  });
});

describe.skipIf(process.platform === 'win32')('GitLab job script', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-gitlab-ci-'));
    fs.writeFileSync(
      path.join(tempDir, 'promptfoo'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync('arguments.json', JSON.stringify(args));
fs.writeFileSync('cli-threshold.txt', process.env.PROMPTFOO_PASS_RATE_THRESHOLD);
if (process.env.TEST_RESULT !== 'missing') {
  fs.writeFileSync(args[args.indexOf('--output') + 1], process.env.TEST_RESULT);
}
process.exitCode = Number(process.env.TEST_EXIT_CODE ?? 0);
`,
      { mode: 0o755 },
    );
  });

  afterEach(() => fs.rmSync(tempDir, { force: true, recursive: true }));

  async function run(overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn('/bin/sh', ['-ec', job.script.join('\n')], {
      cwd: tempDir,
      env: {
        ...job.variables,
        CI_PROJECT_DIR: tempDir,
        PATH: `${tempDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        TEST_RESULT: JSON.stringify({
          results: { stats: { successes: 1, failures: 0, errors: 0 } },
        }),
        ...overrides,
      },
      stdio: 'ignore',
    });
    await once(child, 'close');
    assert(child.exitCode !== null);
    return child.exitCode;
  }

  it('moves a symlink out of the artifact paths without touching its target', async () => {
    const project = path.join(tempDir, 'project');
    const other = path.join(tempDir, 'other');
    fs.mkdirSync(project);
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(project, '.promptfoo-results'));
    fs.writeFileSync(path.join(other, 'results.json'), 'keep');
    fs.writeFileSync(path.join(other, 'results.junit.xml'), '<testsuites />');

    expect(await run({ CI_PROJECT_DIR: project })).toBe(1);
    expect(fs.existsSync(path.join(project, 'arguments.json'))).toBe(false);
    for (const artifact of job.artifacts.paths) {
      expect(fs.existsSync(path.join(project, artifact))).toBe(false);
    }
    expect(fs.readFileSync(path.join(other, 'results.json'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(other, 'results.junit.xml'), 'utf8')).toBe('<testsuites />');
  });

  it.each(['false', 'true'])('passes explicit sharing=%s to the CLI', async (share) => {
    const config = 'nested files/$(echo config).yaml';
    const result = await run({ PROMPTFOO_SHARE: share, PROMPTFOO_CONFIG: config });
    expect(result).toBe(0);
    const args = JSON.parse(fs.readFileSync(path.join(tempDir, 'arguments.json'), 'utf8'));
    expect(args[args.indexOf('--config') + 1]).toBe(config);
    expect(args).toContain(share === 'true' ? '--share' : '--no-share');
    expect(args.filter((arg: string) => arg === '--output')).toHaveLength(2);
  });

  it('bypasses cached responses in scheduled pipelines', async () => {
    expect(await run({ CI_PIPELINE_SOURCE: 'schedule' })).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(tempDir, 'arguments.json'), 'utf8'))).toContain(
      '--no-cache',
    );
  });

  it.each(['yes', '1', ''])('rejects invalid sharing setting %j', async (share) => {
    const result = await run({ PROMPTFOO_SHARE: share });
    expect(result).toBe(1);
  });

  it.each(['-1', '101', 'NaN', 'Infinity', '', '1e2'])(
    'rejects invalid threshold %j before the CLI runs',
    async (threshold) => {
      expect(await run({ PROMPTFOO_PASS_RATE_THRESHOLD: threshold })).not.toBe(0);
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
      expect(result).toBe(expected);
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
    expect(await run({ TEST_RESULT: result })).not.toBe(0);
  });

  it('preserves a nonzero CLI exit status', async () => {
    expect(await run({ TEST_EXIT_CODE: '7' })).toBe(7);
  });

  it('keeps the report paths fixed even if an output directory variable is set', async () => {
    expect(await run({ PROMPTFOO_OUTPUT_DIR: 'custom-results' })).toBe(0);
    expect(fs.existsSync(path.join(tempDir, 'custom-results'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, job.artifacts.paths[0]))).toBe(true);
  });

  it('requires a fresh artifact directory', async () => {
    const outputDir = path.join(tempDir, '.promptfoo-results');
    fs.mkdirSync(outputDir);
    fs.writeFileSync(path.join(outputDir, 'previous.json'), '{}');
    fs.mkdirSync(path.join(outputDir, 'results.json'));
    fs.writeFileSync(path.join(outputDir, 'results.junit.xml'), '<testsuites />');
    expect(await run()).toBe(1);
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
