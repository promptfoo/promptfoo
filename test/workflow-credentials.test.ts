import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { load } from 'js-yaml';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from './util/utils';

type Job = {
  permissions?: Record<string, string>;
  steps: { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }[];
};

function readWorkflow(name: string) {
  return load(
    fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'),
  ) as {
    on: { push: { paths: string[] } };
    permissions: Record<string, string>;
    jobs: Record<string, Job>;
  };
}

describe('workflow credential boundaries', () => {
  it('keeps test runners read-only and limits CI OIDC to reporting', () => {
    const workflow = readWorkflow('main');
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const permissions = job.permissions ?? workflow.permissions;
      if (name === 'codecov') {
        expect(permissions).toEqual({ contents: 'read', 'id-token': 'write' });
        expect(job.steps.every((step) => !step.run)).toBe(true);
      } else {
        expect(Object.values(permissions), name).not.toContain('write');
      }
      for (const step of job.steps.filter((s) => s.uses?.startsWith('actions/checkout@'))) {
        expect(step.with?.['persist-credentials'], name).toBe(false);
      }
    }
  });

  const launcher = readWorkflow('deploy-launcher');
  const { deploy } = launcher.jobs;

  it('redeploys browser dependency patches even when no app source changed', () => {
    expect(launcher.on.push.paths).toContain('package-lock.json');
  });

  it('only gives Cloudflare credentials to the uploader on a runner without a checkout', () => {
    const credentialed = deploy.steps.at(-1);
    expect(JSON.stringify(credentialed)).toContain('secrets.CLOUDFLARE_API_TOKEN');
    expect(credentialed?.run).toContain('pages deploy');
    expect(deploy.permissions).toEqual({});
    expect(deploy.steps.some((s) => s.uses?.startsWith('actions/checkout@'))).toBe(false);
    const rest = JSON.stringify(launcher, (_, value) => (value === credentialed ? null : value));
    expect(rest).not.toContain('secrets.');
  });

  it('refuses Pages workers and config in the launcher artifact', () => {
    const check = deploy.steps.find((step) => step.name === 'Require a static launcher')!.run!;
    const cwd = createTempDir();
    onTestFinished(() => removeTempDir(cwd));
    // Select Git Bash explicitly on Windows, where bash on PATH can launch WSL.
    const bash =
      process.platform === 'win32'
        ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git/bin/bash.exe')
        : 'bash';
    const run = () => {
      const result = spawnSync(bash, ['-e', '-c', check], { cwd });
      if (result.error) {
        throw result.error;
      }
      return result.status;
    };
    expect(run()).toBe(1);
    fs.writeFileSync(path.join(cwd, 'index.html'), '<html></html>');
    expect(run()).toBe(0);
    for (const name of ['_worker.js', '_redirects', 'wrangler.toml']) {
      fs.writeFileSync(path.join(cwd, name), '');
      expect(run(), name).toBe(1);
      fs.unlinkSync(path.join(cwd, name));
    }
  });
});
