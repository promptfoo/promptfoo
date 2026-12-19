import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import * as yaml from 'js-yaml';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from './util/utils';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_PLEASE_ACTION = 'googleapis/release-please-action';

type WorkflowStep = {
  id?: string;
  if?: unknown;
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
  concurrency?: { group?: unknown };
  env?: Record<string, unknown>;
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

describe('Docker image publication', () => {
  const workflow = yaml.load(readRepoFile('.github/workflows/docker.yml')) as ReleasePleaseWorkflow;
  const metadata = workflow.jobs?.['merge-docker-digests']?.steps?.find(
    (step) => typeof step.uses === 'string' && step.uses.startsWith('docker/metadata-action@'),
  )?.with;
  const validate = workflow.jobs?.test?.steps?.find((step) => step.name === 'Validate release tag');

  it('lets only the reusable caller authorize aliases and builds the tested commit', () => {
    const caller = yaml.load(readRepoFile('.github/workflows/release-please.yml'));
    expect(caller).toHaveProperty('jobs.docker.with.publish_aliases', true);
    expect(workflow).toHaveProperty('on.workflow_call.inputs.publish_aliases.default', false);
    expect(workflow).not.toHaveProperty('on.workflow_dispatch.inputs.publish_aliases');
    expect(workflow.jobs?.test).toHaveProperty('outputs.sha', '${{ steps.source.outputs.sha }}');
    const build = workflow.jobs?.['build-docker-and-push-digests'];
    expect(build?.if).toBe("(github.event_name != 'pull_request')");
    const checkout = build?.steps?.find((step) => step.name === 'Checkout repository');
    expect(checkout?.with).toMatchObject({
      ref: '${{ needs.test.outputs.sha }}',
      'persist-credentials': false,
    });
    const labels = build?.steps?.find((step) => step.id === 'meta')?.with?.labels;
    expect(labels).toContain('org.opencontainers.image.revision=${{ needs.test.outputs.sha }}');
    expect(labels).toContain(
      'org.opencontainers.image.version=${{ env.RELEASE_TAG || github.ref_name }}',
    );
  });

  it('disables implicit latest and defines the complete set of tag rules', () => {
    expect(String(metadata?.flavor).trim()).toBe('latest=false');
    expect(
      String(metadata?.tags)
        .trim()
        .split('\n')
        .map((rule) => rule.split(',enable=')[0]),
    ).toEqual([
      'type=raw,value=main',
      'type=sha',
      'type=raw,value=${{ env.RELEASE_TAG }}',
      'type=semver,pattern={{major}}.{{minor}},value=${{ env.RELEASE_TAG }}',
      'type=raw,value=latest',
    ]);
  });

  it.each([
    ['workflow_dispatch', 'refs/tags/0.125.0', '', '0.125.0', 'version'],
    ['workflow_dispatch', 'refs/tags/not-a-version', '', 'not-a-version', 'version'],
    ['workflow_dispatch', 'refs/tags/0.125.0', '0.124.1', '0.124.1', 'version'],
    ['workflow_dispatch', 'refs/heads/main', '0.124.1', '0.124.1', 'version'],
    ['workflow_dispatch', 'refs/heads/main', '', '', 'main sha'],
    ['workflow_dispatch', 'refs/heads/latest', '', '', 'sha'],
    ['workflow_dispatch', 'refs/heads/0.125.0', '', '', 'sha'],
    ['manual-release-please', 'refs/heads/main', '0.125.0', '0.125.0', 'version minor latest'],
    ['push', 'refs/heads/main', '', '', 'main sha'],
    ['push', 'refs/heads/main', '0.125.0', '0.125.0', 'version minor latest'],
    ['push', 'refs/heads/main', '0.125.0-beta.1', '0.125.0-beta.1', 'version'],
    ['release', 'refs/tags/0.124.1', '', '0.124.1', 'version'],
  ])('routes %s on %s with input %s', (event, ref, inputTag, tag, expected) => {
    const refName = ref.replace(/^refs\/(heads|tags)\//, '');
    const context = {
      github: {
        event_name: event === 'manual-release-please' ? 'workflow_dispatch' : event,
        ref,
        ref_type: ref.startsWith('refs/tags/') ? 'tag' : 'branch',
        ref_name: refName,
        repository: 'org/repo',
        sha: 'trigger-commit',
        event: {
          release: { tag_name: event === 'release' ? refName : '' },
        },
      },
      inputs: {
        tag_name: inputTag,
        publish_aliases: inputTag !== '' && event !== 'workflow_dispatch',
      },
      env: {} as Record<string, string>,
      contains: (text: string, search: string) => text.includes(search),
      format: (template: string, value: string) => template.replace('{0}', value),
    };
    // These expressions use only operators shared with JavaScript.
    const evaluate = (expression: unknown) => {
      assert(typeof expression === 'string');
      const source = expression.startsWith('${{') ? expression.slice(3, -2) : expression;
      return runInNewContext(source, context);
    };
    context.env.RELEASE_TAG = String(evaluate(workflow.env?.RELEASE_TAG));
    context.env.IS_RELEASE_FALLBACK = String(evaluate(workflow.env?.IS_RELEASE_FALLBACK));
    expect(context.env.RELEASE_TAG).toBe(tag);
    expect(evaluate(validate?.if)).toBe(tag !== '');
    expect(evaluate(workflow.env?.SOURCE_REF)).toBe(
      inputTag ? `refs/tags/${inputTag}` : 'trigger-commit',
    );
    expect(evaluate(workflow.concurrency?.group)).toBe('docker-publish-org/repo');
    const rules = String(metadata?.tags).trim().split('\n');
    const enabled = ['main', 'sha', 'version', 'minor', 'latest'].filter((_, index) =>
      evaluate(rules[index].split(',enable=')[1]),
    );
    expect(enabled.join(' ')).toBe(expected);
  });
});
