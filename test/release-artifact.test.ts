import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as yaml from 'js-yaml';
import { describe, expect, it, onTestFinished } from 'vitest';
import { scripts } from '../package.json';
import { runInstallProfileCommand } from '../scripts/installProfileProcess';
import { packPackageArtifact } from '../scripts/packPackageArtifact';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  name?: string;
  strategy?: { matrix: { node: string[] } };
  needs?: string | string[];
  if?: string;
  permissions: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
};
const workflow = yaml.load(
  fs.readFileSync(path.resolve(__dirname, '../.github/workflows/release-please.yml'), 'utf8'),
) as {
  concurrency: { 'cancel-in-progress': boolean };
  jobs: Record<string, Job>;
};
const ci = yaml.load(
  fs.readFileSync(path.resolve(__dirname, '../.github/workflows/main.yml'), 'utf8'),
) as { jobs: Record<string, Job> };

function tempDir(prefix = 'release-artifact-') {
  const root = createTempDir(prefix);
  onTestFinished(() => removeTempDir(root));
  return root;
}

function runBash(input: string, env: Record<string, string> = {}, cwd?: string) {
  return spawnSync(bash, ['-e', '-o', 'pipefail'], {
    input,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    cwd,
  });
}

function action(job: Job, name: string) {
  return job.steps.find((step) => step.uses?.startsWith(`actions/${name}@`));
}

function shellStep(job: Job, name: string) {
  const step = job.steps.find((step) => step.name === name);
  if (!step?.run) {
    throw new Error(`Missing command ${name} in ${job.name}`);
  }
  return step as Step & { run: string };
}

const validator = workflow.jobs['validate-npm'];
const publisher = workflow.jobs['publish-npm'];
const validate = shellStep(validator, 'Validate npm package');
const publish = shellStep(publisher, 'Publish verified npm package');
// npm and npx expose sibling entrypoints; other runners can still use npm from PATH.
const npmCli = process.env.npm_execpath
  ? path.join(path.dirname(process.env.npm_execpath), 'npm-cli.js')
  : undefined;
const directNpm = npmCli && fs.existsSync(npmCli);
const bash =
  process.platform === 'win32'
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git/bin/bash.exe')
    : 'bash';

const shellPath = (file: string) => file.replaceAll('\\', '/');
const sha512 = (file: string) => createHash('sha512').update(fs.readFileSync(file)).digest('hex');
const realNpm = directNpm ? 'npm() { "$NODE_BINARY" "$NPM_CLI" "$@"; }' : '';

function npmEnv(root: string) {
  return {
    NODE_BINARY: shellPath(process.execPath),
    NPM_CLI: shellPath(npmCli ?? ''),
    npm_config_offline: 'true',
    npm_config_ignore_scripts: 'false',
    npm_config_userconfig: path.join(root, '.npmrc'),
    npm_config_globalconfig: path.join(root, 'fixtures.npmrc'),
    npm_config_cache: path.join(root, 'npm-cache'),
  };
}

// Record the archive bytes at the two npm boundaries. Keep each argv element separate.
const capture = `npm() {
  node -e '
    const args = process.argv.slice(1);
    const command = args.splice(0, args[0] === "run" ? 3 : 1);
    const options = {
      tarball: {type: "string"}, profile: {type: "string"},
      access: {type: "string"}, registry: {type: "string"},
    };
    const { values, positionals } = require("node:util").parseArgs({ args, options, strict: false });
    const file = values.tarball ?? positionals[0];
    const fs = require("node:fs");
    const digest = fs.existsSync(file)
      ? require("node:crypto").createHash("sha512").update(fs.readFileSync(file)).digest("hex")
      : null;
    console.log(JSON.stringify({command, values, positionals, digest}));
  ' -- "$@"
}`;

function writeManifest(dir: string, contents: object) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(contents));
}

function archive(root: string, source: string, destination: string) {
  execFileSync('tar', ['-czf', destination, '-C', source, 'package'], {
    cwd: root,
    timeout: 15_000,
  });
}

describe('exact artifact release', () => {
  it('runs source smoke examples after each build', () => {
    const smoke = 'npm run test:smoke -- test/smoke/agent-skill-examples.test.ts';
    for (const name of ['build', 'package-build']) {
      const commands = ci.jobs[name].steps.map((step) => step.run);
      expect(commands, name).toContain('npm run build');
      expect(commands.indexOf(smoke), name).toBeGreaterThan(commands.indexOf('npm run build'));
    }
    expect(ci.jobs['artifact-consumer'].steps.map((s) => s.run)).not.toContain(smoke);
  });

  it('ties both required jobs to the uploaded package and fails them closed on a skipped producer', () => {
    const producer = ci.jobs['package-build'];
    const acceptance = ci.jobs['package-acceptance'];
    expect(producer.name).toBe('Prepare package on Node ${{ matrix.node }}');
    expect(acceptance.name).toBe('Build on Node ${{ matrix.node }}');
    for (const job of [producer, acceptance]) {
      expect(job.strategy?.matrix.node).toEqual(['24.x']);
    }
    const upload = action(producer, 'upload-artifact')!;
    expect(upload.with?.['if-no-files-found']).toBe('error');
    expect(upload.with?.name).toBeTruthy();
    for (const consumer of [acceptance, ci.jobs['artifact-consumer']]) {
      expect(consumer.needs).toBe('package-build');
      // Branch protection accepts skipped required jobs. Run even if their producer failed.
      expect(consumer.if).toBe('${{ !cancelled() }}');
      expect(consumer.permissions).toEqual({ contents: 'read' });
      const guard = consumer.steps[0];
      expect(guard.env).toEqual({ PACKAGE_BUILD_RESULT: '${{ needs.package-build.result }}' });
      for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
        const checked = runBash(guard.run!, { PACKAGE_BUILD_RESULT: result });
        expect(checked.status, `producer ${result} for ${consumer.name}`).toBe(
          result === 'success' ? 0 : 1,
        );
      }
      const download = action(consumer, 'download-artifact')!;
      expect(download.with).toEqual({
        name: upload.with?.name,
        path: '${{ runner.temp }}/package-artifact',
      });
    }
    expect(ci.jobs['sbom-comparison'].needs).toContain('package-acceptance');
  });

  it.each([0, 1, 2])('accepts exactly one downloaded archive when given %i', (count) => {
    const locate = ci.jobs['package-acceptance'].steps.find(
      (step) => step.name === 'Locate downloaded package',
    )!;
    const root = tempDir();
    for (let index = 0; index < count; index++) {
      fs.writeFileSync(path.join(root, `package ${index}.tgz`), 'fixture archive');
    }
    const output = path.join(root, 'outputs');
    const checked = runBash(locate.run!, {
      ARTIFACT_DIRECTORY: shellPath(root),
      GITHUB_OUTPUT: shellPath(output),
    });
    expect(checked.status, checked.stderr).toBe(count === 1 ? 0 : 1);
    if (count === 1) {
      expect(fs.readFileSync(output, 'utf8').trim()).toBe(
        `tarball=${root.replaceAll('\\', '/')}/package 0.tgz`,
      );
    } else {
      expect(fs.existsSync(output)).toBe(false);
    }
  });

  it('isolates validation from immutable uploads and the OIDC-only publisher', () => {
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(validator.permissions).toEqual({ contents: 'read' });
    expect(validator.outputs).toBeUndefined();
    expect(action(validator, 'upload-artifact')).toBeUndefined();
    expect(action(validator, 'checkout')?.with).toEqual({
      ref: "${{ inputs.tag_name && format('refs/tags/{0}', inputs.tag_name) || github.sha }}",
      'persist-credentials': false,
    });
    expect(action(validator, 'setup-node')?.with?.['package-manager-cache']).toBe(false);
    expect(action(validator, 'setup-node')?.with?.cache).toBeUndefined();
    expect(validator.steps.some((s) => s.uses?.startsWith('actions/cache'))).toBe(false);
    expect(publisher.needs).toContain('validate-npm');
    for (const buildName of ['build-npm', 'build-npm-backfill']) {
      const build = workflow.jobs[buildName];
      expect(build.permissions).toEqual({ contents: 'read' });
      expect(action(build, 'checkout')?.with?.['persist-credentials']).toBe(false);
      const buildIndex = build.steps.findIndex((s) => s.run === 'npm run prepublishOnly');
      expect(build.steps.some((s) => s.run?.includes('test:package-artifact'))).toBe(false);
      const pack = shellStep(build, 'Pack npm package');
      const upload = action(build, 'upload-artifact')!;
      expect(buildIndex).toBeGreaterThan(-1);
      expect(build.steps.indexOf(pack)).toBeGreaterThan(buildIndex);
      expect(build.steps.indexOf(upload)).toBeGreaterThan(build.steps.indexOf(pack));
      expect(pack.id).toBeTruthy();
      expect(upload.id).toBeTruthy();
      expect(upload.with).toMatchObject({
        path: '${{ steps.' + pack.id + '.outputs.tarball }}',
        'if-no-files-found': 'error',
      });
      expect(build.outputs).toEqual({
        'artifact-id': '${{ steps.' + upload.id + '.outputs.artifact-id }}',
        sha512: '${{ steps.' + pack.id + '.outputs.sha512 }}',
      });
      expect(build.steps[buildIndex].env?.PROMPTFOO_POSTHOG_KEY).toBeDefined();
    }
    for (const [consumer, script] of [
      [validator, validate],
      [publisher, publish],
    ] as const) {
      const built =
        "(needs.build-npm.result == 'success' || needs.build-npm-backfill.result == 'success')";
      const checked = consumer === publisher ? "needs.validate-npm.result == 'success' && " : '';
      expect(consumer.if?.replace(/\s+/g, ' ')).toBe(
        '${{ always() && !cancelled() && ' + checked + built + ' }}',
      );
      expect(consumer.needs).toEqual(expect.arrayContaining(['build-npm', 'build-npm-backfill']));
      const download = action(consumer, 'download-artifact')!;
      expect(download.with?.name).toBeUndefined();
      expect(download.with?.['artifact-ids']).toBe(
        '${{ needs.build-npm.outputs.artifact-id || needs.build-npm-backfill.outputs.artifact-id }}',
      );
      expect(download.with?.path).toBeTruthy();
      expect(script.env).toMatchObject({
        PACKAGE_DIR: download.with?.path,
        EXPECTED_SHA512:
          '${{ needs.build-npm.outputs.sha512 || needs.build-npm-backfill.outputs.sha512 }}',
      });
    }
    expect(publisher.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(action(publisher, 'checkout')).toBeUndefined();
    expect(publisher.steps.map((s) => s.run ?? '').join('\n')).not.toMatch(
      /npm (?:ci|install|run|rebuild)/,
    );
    expect(validate.env?.TAG_NAME).toBe('${{ inputs.tag_name }}');
    expect(publish.env).toMatchObject({
      EXPECTED_VERSION: '${{ needs.release-please.outputs.tag_name || inputs.tag_name }}',
      NODE_AUTH_TOKEN: '',
      REGISTRY_URL: 'https://registry.npmjs.org/',
    });
  });

  it('keeps npm artifact acceptance separate from the shared code-scan test gate', () => {
    expect(workflow.jobs.build.steps.some((step) => step.run === 'npm test')).toBe(true);
    expect(workflow.jobs.build.steps.some((step) => step.run?.includes('package-artifact'))).toBe(
      false,
    );
    const mirror = workflow.jobs['build-code-scan-action-release'];
    expect(mirror.if).toContain("needs.build.result == 'success'");
    expect(mirror.if).not.toContain('needs.build-npm');
    expect(mirror.if).not.toContain('needs.publish-npm.result');
  });

  it('validates and publishes the same archive from release and backfill builders', () => {
    const root = tempDir('release candidate-');
    const destination = shellPath(root) + '/promptfoo-package';
    const manifest = { name: 'promptfoo', version: '1.2.3', files: ['dist'] };
    fs.mkdirSync(path.join(root, 'drizzle'));
    fs.mkdirSync(path.join(root, 'dist/src/app'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist/src/app/index.html'), 'prebuilt');
    writeManifest(root, manifest);
    const npm = directNpm
      ? npmCli
      : execSync('npm exec --offline --call "node -p process.env.npm_execpath"', {
          encoding: 'utf8',
        }).trim();
    onTestFinished(mockProcessEnv({ ...npmEnv(root), npm_execpath: npm }));
    // Prepare real bytes once. Both modern producers call the same packer.
    const built = shellPath(packPackageArtifact(root, destination));
    const digest = sha512(built);
    const env = {
      RUNNER_TEMP: shellPath(root),
      GITHUB_OUTPUT: shellPath(root) + '/outputs',
      PREBUILT: built,
      EXPECTED_VERSION: manifest.version,
      EXPECTED_SHA512: digest,
      REGISTRY_URL: 'https://registry.invalid/',
      PACKAGE_DIR: 'downloaded artifact',
    };
    // Record each producer's request and return the corresponding npm response.
    const produce = `npm() {
      printf '%s\\n' "$@" >>args
      if [[ "$1" == pack ]]; then
        printf '[{"name":"promptfoo","version":"1.2.3","filename":"%s"}]' "\${PREBUILT##*/}"
      else
        echo "$PREBUILT"
      fi
    }`;
    for (const [job, modern] of [
      ['build-npm', true],
      ['build-npm-backfill', true],
      ['build-npm-backfill', false],
    ] as const) {
      const fixtureScripts = modern
        ? scripts
        : Object.fromEntries(Object.entries(scripts).filter(([name]) => name !== 'package:pack'));
      writeManifest(root, { ...manifest, scripts: fixtureScripts });
      fs.writeFileSync(path.join(root, 'args'), '');
      fs.writeFileSync(env.GITHUB_OUTPUT, '');
      const pack = shellStep(workflow.jobs[job], 'Pack npm package');
      const result = runBash(
        produce + '\n' + pack.run,
        {
          ...env,
          TAG_NAME: job === 'build-npm' ? '' : manifest.version,
        },
        root,
      );
      expect(result.status, result.stderr).toBe(0);
      const args = fs.readFileSync(path.join(root, 'args'), 'utf8').trim().split('\n');
      const required = modern
        ? ['run', '--silent', 'package:pack', '--']
        : ['pack', '--ignore-scripts', '--json'];
      const option = modern ? '--destination' : '--pack-destination';
      expect(args).toEqual(expect.arrayContaining(required));
      expect(args[args.indexOf(option) + 1]).toBe(destination);
      const outputs = fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split(/\r?\n/);
      expect(Object.fromEntries(outputs.map((line) => line.split(/=(.*)/)))).toMatchObject({
        tarball: built,
        sha512: digest,
      });
    }

    fs.mkdirSync(path.join(root, 'scripts'));
    const consumerScript = 'scripts/testPackageArtifact.ts';
    fs.copyFileSync(consumerScript, path.join(root, consumerScript));
    const tarball = env.PACKAGE_DIR + '/release candidate.tgz';
    fs.mkdirSync(path.join(root, env.PACKAGE_DIR));
    fs.copyFileSync(built, path.join(root, tarball));
    function consume(script: string, tag = '') {
      const result = runBash(capture + '\n' + script, { ...env, TAG_NAME: tag }, root);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    }
    const normal = {
      command: ['run', 'test:package-artifact', '--'],
      values: { tarball },
      positionals: [],
      digest,
    };
    expect(consume(validate.run)).toEqual([
      normal,
      { ...normal, values: { tarball, profile: 'omit-optional' } },
    ]);
    expect(consume(validate.run, manifest.version)).toEqual([normal]);
    expect(consume(publish.run)).toEqual([
      {
        command: ['publish'],
        values: {
          access: 'public',
          'ignore-scripts': true,
          provenance: true,
          registry: env.REGISTRY_URL,
        },
        positionals: [tarball],
        digest,
      },
    ]);
  });

  it.each(['none', 'rebuild', 'result', 'version', 'blank-version'])(
    'runs legacy backfill acceptance with %s failure',
    async (failure) => {
      const root = tempDir();
      const needsNative = failure === 'none' || failure === 'rebuild';
      const fixture = path.join(root, 'fixture', 'package');
      const native = path.join(root, 'native', 'package');
      const packageDir = path.join(root, 'artifact');
      const tarball = path.join(packageDir, 'promptfoo-0.0.0.tgz').replaceAll('\\', '/');
      const nativeTarball = path.join(root, 'better-sqlite3-0.0.0.tgz').replaceAll('\\', '/');
      fs.mkdirSync(fixture, { recursive: true });
      fs.mkdirSync(native, { recursive: true });
      fs.mkdirSync(packageDir);
      // Newer npm requires explicit approval even for these local test lifecycle scripts.
      fs.writeFileSync(
        path.join(root, 'fixtures.npmrc'),
        `allow-scripts=file:${tarball},file:${nativeTarball}\n`,
      );
      writeManifest(fixture, {
        name: 'promptfoo',
        version: '0.0.0',
        bin: { promptfoo: 'cli.cjs' },
        [needsNative ? 'dependencies' : 'devDependencies']: {
          'better-sqlite3': `file:${nativeTarball}`,
        },
        scripts: { install: 'node -e "process.exit(99)"' },
      });
      writeManifest(native, {
        name: 'better-sqlite3',
        version: '0.0.0',
        main: 'binding.cjs',
        scripts: { install: 'node install.cjs' },
      });
      fs.writeFileSync(
        path.join(native, 'install.cjs'),
        `const fs = require('node:fs');
require('node:assert/strict').equal(fs.existsSync('binding.cjs'), false);
if (process.env.BACKFILL_FAILURE === 'rebuild') throw new Error('fixture native rebuild failed');
fs.writeFileSync('binding.cjs', 'module.exports = true;');
`,
      );
      fs.writeFileSync(
        path.join(fixture, 'cli.cjs'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
if (process.env.NEEDS_NATIVE === 'true') assert.equal(require('better-sqlite3'), true);
fs.appendFileSync(process.env.BACKFILL_EVIDENCE, process.argv[2] + '\\n');
if (process.argv[2] === '--version') {
  console.log(process.env.BACKFILL_FAILURE === 'version' ? '9.9.9' :
    process.env.BACKFILL_FAILURE === 'blank-version' ? '' : '  0.0.0  ');
}
else {
  assert.equal(process.argv[2], 'eval');
  const config = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--config') + 1]));
  assert.deepEqual(config.providers, ['echo']);
  assert(process.argv.includes('--no-cache'));
  assert(!process.argv.includes('--no-write'));
  const path = require('node:path');
  const root = path.dirname(process.argv[process.argv.indexOf('--config') + 1]);
  assert.equal(path.resolve(process.env.PROMPTFOO_CONFIG_DIR),path.resolve(root, 'config'));
  fs.writeFileSync(process.argv[process.argv.indexOf('--output') + 1], JSON.stringify({
    results: { results: [{ success: true, score: process.env.BACKFILL_FAILURE === 'result' ? 0 : 1,
      response: { output: config.prompts[0] } }] }
  }));
}
`,
      );
      // Keep archive creation and checksum setup outside the release workflow's deadline.
      archive(root, 'native', 'better-sqlite3-0.0.0.tgz');
      archive(root, 'fixture', 'artifact/promptfoo-0.0.0.tgz');
      const evidence = path.join(root, 'cli-calls');
      // Real npm covers install and native rebuild. For tags with a dev-only
      // native dependency, install the CLI fixture and reject any rebuild.
      const installCli = `npm() {
        [[ "$1" == install ]] || return 99
        while [[ "$1" != --prefix ]]; do shift || return 99; done
        local modules="$2/node_modules"
        mkdir -p "$modules/promptfoo" "$modules/.bin"
        cp "$BACKFILL_PACKAGE_SOURCE/package.json" "$modules/promptfoo/"
        cp "$BACKFILL_PACKAGE_SOURCE/cli.cjs" "$modules/.bin/promptfoo"
        chmod +x "$modules/.bin/promptfoo"
      }`;
      const script = path.join(root, 'acceptance.sh');
      fs.writeFileSync(script, (needsNative ? realNpm : installCli) + '\n' + validate.run);
      // The process-tree runner retains the same deadline and waits for close after
      // terminating descendants, before afterEach removes the fixture directory.
      const result = await runInstallProfileCommand(
        bash,
        ['-e', '-o', 'pipefail', path.relative(fixture, script).replaceAll('\\', '/')],
        fixture,
        {
          ...process.env,
          ...npmEnv(root),
          NEEDS_NATIVE: String(needsNative),
          BACKFILL_PACKAGE_SOURCE: fixture.replaceAll('\\', '/'),
          RUNNER_TEMP: root.replaceAll('\\', '/'),
          PACKAGE_TARBALL: tarball,
          PACKAGE_DIR: packageDir.replaceAll('\\', '/'),
          EXPECTED_SHA512: sha512(tarball),
          TAG_NAME: '0.0.0',
          BACKFILL_EVIDENCE: evidence,
          BACKFILL_FAILURE: failure,
        },
        path.join(root, 'acceptance'),
        15_000,
      );
      const stdout = fs.readFileSync(result.stdout, 'utf8');
      const stderr = fs.readFileSync(result.stderr, 'utf8');
      const output = `${stdout}\n${stderr}`;
      expect(result.timedOut, output).toBe(false);
      expect(result.signal, output).toBeNull();
      expect(result.code === 0, output).toBe(failure === 'none');
      expect(fs.existsSync(evidence)).toBe(failure !== 'rebuild');
      if (failure === 'rebuild') {
        expect(stderr).toContain('fixture native rebuild failed');
      } else if (failure.endsWith('version')) {
        expect(stderr).toContain('Installed CLI version does not match tag');
        expect(fs.readFileSync(evidence, 'utf8')).toBe('--version\n');
      } else {
        expect(fs.readFileSync(evidence, 'utf8')).toBe('--version\neval\n');
        if (failure === 'result') {
          expect(stderr).toContain('0 !== 1');
        }
      }
      expect(
        fs.readdirSync(root).some((name) => name.startsWith('promptfoo-backfill-consumer.')),
      ).toBe(false);
    },
  );

  it('refuses unexpected downloads before passing bytes to npm', () => {
    const root = tempDir();
    const tarball = path.join(root, 'promptfoo.tgz');
    const dir = path.join(root, 'package');
    fs.mkdirSync(dir);
    const original = { name: 'promptfoo', version: '1.2.3' };
    function pack(metadata: object) {
      writeManifest(dir, metadata);
      archive(root, '.', 'promptfoo.tgz');
      return sha512(tarball);
    }
    function reject(script: string, checksum: string, diagnostic: string) {
      const result = runBash(
        'npm() { echo INVOKED >&2; return 1; }\n' + script,
        {
          RUNNER_TEMP: shellPath(root),
          PACKAGE_DIR: '.',
          EXPECTED_SHA512: checksum,
          EXPECTED_VERSION: '1.2.3',
          REGISTRY_URL: 'https://registry.invalid/',
        },
        root,
      );
      expect(result.stderr).not.toContain('INVOKED');
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain(diagnostic);
    }
    for (const changed of [
      { name: 'other' },
      { version: '9.9.9' },
      { publishConfig: { registry: 'https://example.invalid' } },
    ]) {
      reject(publish.run, pack({ ...original, ...changed }), 'unexpected publish metadata');
    }
    const digest = pack(original);
    fs.writeFileSync(path.join(root, 'package/payload'), 'changed after packing');
    pack(original);
    for (const consumer of [validate.run, publish.run]) {
      reject(consumer, digest, 'checksum mismatch');
      reject(consumer, '', 'checksum mismatch');
    }
    fs.copyFileSync(tarball, path.join(root, 'extra.tgz'));
    for (const consumer of [validate.run, publish.run]) {
      reject(consumer, sha512(tarball), 'Expected exactly one');
    }
    fs.rmSync(path.join(root, 'extra.tgz'));
    fs.rmSync(tarball);
    for (const consumer of [validate.run, publish.run]) {
      reject(consumer, digest, 'Expected exactly one');
    }
  });
});
