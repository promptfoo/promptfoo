import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as yaml from 'js-yaml';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from './util/utils';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_PLEASE_ACTION = 'googleapis/release-please-action';

type WorkflowStep = {
  id?: string;
  run?: string;
  name?: unknown;
  uses?: unknown;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type WorkflowJob = {
  outputs?: Record<string, unknown>;
  if?: unknown;
  needs?: unknown;
  permissions?: Record<string, unknown>;
  steps?: WorkflowStep[];
};
type ReleasePleaseWorkflow = {
  jobs?: Record<string, WorkflowJob>;
};

function readRepoFile(relativePath: string) {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

const config = JSON.parse(readRepoFile('release-please-config.json'));
const workflowYaml = readRepoFile('.github/workflows/release-please.yml');
const workflow = yaml.load(workflowYaml) as ReleasePleaseWorkflow;

function isShallowClone(): boolean {
  const result = spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return result.stdout.trim() === 'true';
}

describe('Docker image workflow', () => {
  const docker = yaml.load(readRepoFile('.github/workflows/docker.yml')) as ReleasePleaseWorkflow;
  const source = docker.jobs?.test;
  const native = docker.jobs?.['test-native'];
  const publish = docker.jobs?.['build-docker-and-push-digests'];

  it('resolves the source once regardless of push title and gates publishing on both native tests', () => {
    const matrix = {
      platforms: [
        { platform: 'linux/amd64', runner: 'ubuntu-latest', 'digest-suffix': 'linux-amd64' },
        { platform: 'linux/arm64', runner: 'ubuntu-24.04-arm', 'digest-suffix': 'linux-arm64' },
      ],
    };
    expect(docker).toMatchObject({
      env: {
        SOURCE_REF:
          "${{ inputs.tag_name && format('refs/tags/{0}', inputs.tag_name) || github.sha }}",
      },
    });
    expect(source).toMatchObject({
      if: "github.event_name != 'release' || github.event.release.author.type != 'Bot'",
      outputs: { sha: '${{ steps.source.outputs.sha }}' },
      permissions: { contents: 'read' },
    });
    expect(source).not.toHaveProperty('strategy.matrix');
    expect(native).toMatchObject({ needs: ['test'], strategy: { 'fail-fast': false, matrix } });
    expect(native?.outputs).toBeUndefined();
    expect(publish).toMatchObject({
      if: "(github.event_name != 'pull_request')",
      needs: ['test', 'test-native'],
      strategy: { matrix },
    });
    for (const job of [native, publish]) {
      expect(job?.steps?.find((step) => step.name === 'Checkout repository')?.with).toEqual({
        ref: '${{ needs.test.outputs.sha }}',
        'persist-credentials': false,
      });
      expect(job?.steps?.find((step) => step.name === 'Verify source commit')?.env).toEqual({
        EXPECTED_SHA: '${{ needs.test.outputs.sha }}',
      });
    }
  });

  it('runs both runtime profiles on each platform but produces the inventory only once', () => {
    const steps = native?.steps ?? [];
    for (const tag of ['official', 'custom']) {
      const build = steps.find((step) => step.with?.tags === `local-test-image:${tag}`);
      expect(build?.with).toMatchObject({
        platforms: '${{ matrix.platforms.platform }}',
        load: true,
        push: false,
      });
      expect(build?.with?.['build-args']).toContain('GIT_SHA=${{ needs.test.outputs.sha }}');
    }
    for (const name of [
      'Inventory the official runtime image',
      'Save Docker dependency inventory',
    ]) {
      expect(steps.find((step) => step.name === name)).toMatchObject({
        if: "matrix.platforms.platform == 'linux/amd64'",
      });
    }
  });
});

// Regression coverage for ccf46b849 ("ci(release): harden release-please history scan").
// Without these bounds, release-please re-scans the full git history on every run and
// either times out or emits a giant changelog when something perturbs the prior tag.
describe('release-please automation', () => {
  it('pins last-release-sha to a 40-char commit SHA', () => {
    const sha = config['last-release-sha'];
    expect(sha).toMatch(/^[0-9a-f]{40}$/);

    // CI uses fetch-depth: 2, so the pinned SHA isn't reachable there. Only enforce
    // reachability in full local clones, which catches typos before they ship.
    if (!isShallowClone()) {
      const result = spawnSync('git', ['cat-file', '-t', sha], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      expect(result.stdout.trim(), result.stderr).toBe('commit');
    }
  });

  it('bounds the history scan and keeps 100 commits of drift headroom', () => {
    expect(config['commit-batch-size']).toBe(25);
    expect(config['commit-search-depth']).toBe(500);
    const drift = yaml.load(
      readRepoFile('.github/workflows/release-please-sha-drift.yml'),
    ) as ReleasePleaseWorkflow;
    const check = drift.jobs?.['check-drift']?.steps?.find(
      (s) => s.name === 'Check last-release-sha drift',
    );
    expect(Number(check?.env?.MAX_DRIFT)).toBe(400);
  });

  it('pins the release-please job action to an immutable commit that Renovate can track', () => {
    // Scope to the actual step in the release-please job so the assertion can't
    // be satisfied by a stray match elsewhere (other job, commented-out line).
    const releaseStep = workflow.jobs?.['release-please']?.steps?.find(
      (step) => typeof step.uses === 'string' && step.uses.startsWith(`${RELEASE_PLEASE_ACTION}@`),
    );
    assert(
      releaseStep && typeof releaseStep.uses === 'string',
      `release-please job must include a ${RELEASE_PLEASE_ACTION} step`,
    );

    expect(releaseStep.uses).toMatch(new RegExp(`^${RELEASE_PLEASE_ACTION}@[0-9a-f]{40}$`));
    const usesLine = workflowYaml
      .split('\n')
      .find((line) => line.includes(`uses: ${releaseStep.uses}`));
    expect(usesLine).toMatch(/#\s+v\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?\s*$/);
  });

  it('gates code-scan mirror publication on isolated artifact attestation', () => {
    const buildJob = workflow.jobs?.['build-code-scan-action-release'];
    const attestJob = workflow.jobs?.['attest-code-scan-action'];
    const publishJob = workflow.jobs?.['publish-code-scan-action'];

    assert(buildJob, 'code-scan release build job is required');
    assert(attestJob, 'code-scan release attestation job is required');
    assert(publishJob, 'code-scan release publication job is required');

    expect(buildJob.permissions).toEqual({ contents: 'read' });
    expect(JSON.stringify(buildJob)).not.toMatch(/(?:GH_TOKEN|GITHUB_TOKEN|NODE_AUTH_TOKEN)/);
    expect(
      buildJob.steps?.some((step) => String(step.uses).includes('create-github-app-token')),
    ).toBe(false);

    const uploadStep = buildJob.steps?.find(
      (step) => step.name === 'Upload release payload for attestation',
    );
    assert(uploadStep?.with, 'build job must upload the code-scan release payload');
    expect(uploadStep.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(uploadStep.with.name).toBe('code-scan-action-release-payload');
    expect(uploadStep.id).toBe('upload');
    expect(buildJob.outputs?.['artifact-id']).toBe('${{ steps.upload.outputs.artifact-id }}');
    expect(uploadStep.with['if-no-files-found']).toBe('error');
    expect(uploadStep.with['include-hidden-files']).toBe(true);
    expect(
      String(uploadStep.with.path)
        .trim()
        .split('\n')
        .map((entry) => entry.trim()),
    ).toEqual([
      '${{ runner.temp }}/code-scan-action-export/dist',
      '${{ runner.temp }}/code-scan-action-export/action.yml',
      '${{ runner.temp }}/code-scan-action-export/README.md',
      '${{ runner.temp }}/code-scan-action-export/CHANGELOG.md',
      '${{ runner.temp }}/code-scan-action-export/.release-source.json',
    ]);

    expect(attestJob.needs).toEqual(['build-code-scan-action-release']);
    expect(attestJob.if).toBe(
      "${{ always() && !cancelled() && needs.build-code-scan-action-release.result == 'success' }}",
    );
    expect(attestJob.permissions).toEqual({
      contents: 'read',
      'id-token': 'write',
      attestations: 'write',
    });
    const attestDownload = attestJob.steps?.find(
      (step) => step.name === 'Download release payload',
    );
    const attestStep = attestJob.steps?.find(
      (step) => step.name === 'Attest build provenance for mirrored artifacts',
    );
    expect(attestDownload?.uses).toMatch(/^actions\/download-artifact@[0-9a-f]{40}$/);
    expect(attestDownload?.with?.['artifact-ids']).toBe(
      "${{ needs.build-code-scan-action-release.outputs.artifact-id || 'missing' }}",
    );
    expect(attestJob.outputs?.['artifact-id']).toBe(
      '${{ needs.build-code-scan-action-release.outputs.artifact-id }}',
    );
    expect(attestStep?.uses).toMatch(/^actions\/attest-build-provenance@[0-9a-f]{40}$/);
    expect(
      String(attestStep?.with?.['subject-path'])
        .trim()
        .split('\n')
        .map((entry) => entry.trim()),
    ).toEqual([
      '${{ runner.temp }}/code-scan-action-attest/dist/*',
      '${{ runner.temp }}/code-scan-action-attest/action.yml',
    ]);

    expect(publishJob.needs).toEqual(['release-please', 'attest-code-scan-action']);
    expect(publishJob.if).toBe(
      "${{ always() && !cancelled() && needs.attest-code-scan-action.result == 'success' }}",
    );
    expect(publishJob.permissions).toEqual({ contents: 'read' });
    const publishDownloadIndex = publishJob.steps?.findIndex(
      (step) => step.name === 'Download attested release payload',
    );
    const tokenStepIndex = publishJob.steps?.findIndex(
      (step) => step.name === 'Create app token for code-scan-action mirror',
    );
    assert(publishDownloadIndex !== undefined && publishDownloadIndex >= 0);
    assert(tokenStepIndex !== undefined && tokenStepIndex > publishDownloadIndex);
    expect(publishJob.steps?.[publishDownloadIndex]?.uses).toMatch(
      /^actions\/download-artifact@[0-9a-f]{40}$/,
    );
    expect(publishJob.steps?.[publishDownloadIndex]?.with?.['artifact-ids']).toBe(
      "${{ needs.attest-code-scan-action.outputs.artifact-id || 'missing' }}",
    );
  });

  it('prepares the mirror branch with checkout hooks disabled', () => {
    const publishScript = workflow.jobs?.['publish-code-scan-action']?.steps?.find(
      (step) => step.name === 'Open mirror release PR',
    )?.run;
    const switchCommand = publishScript?.split('\n').find((line) => /\bswitch -C\b/.test(line));
    assert(switchCommand, 'the release branch must be prepared');
    const cwd = createTempDir();
    onTestFinished(() => removeTempDir(cwd));
    const marker = path.join(cwd, 'hook-ran');
    for (const args of [
      ['init', '--initial-branch=main'],
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'initial',
      ],
      ['branch', 'origin/main'],
      ['config', 'core.hooksPath', path.join(cwd, '.git/hooks')],
    ]) {
      expect(spawnSync('git', args, { cwd, encoding: 'utf8' }).status).toBe(0);
    }
    fs.writeFileSync(
      path.join(cwd, '.git/hooks/post-checkout'),
      '#!/bin/sh\nprintf hook-ran > "$HOOK_MARKER"\n',
      { mode: 0o755 },
    );
    const [command, ...args] = switchCommand.trim().split(/\s+/);
    expect(command).toBe('git');
    const checkout = spawnSync(
      command,
      args.map((arg) => (arg === '"$branch"' ? 'release/test' : arg)),
      {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, HOOK_MARKER: marker },
      },
    );
    expect(checkout.status, checkout.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const controlCheckout = spawnSync('git', ['switch', 'main'], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOOK_MARKER: marker },
    });
    expect(controlCheckout.status, controlCheckout.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
  });
});
