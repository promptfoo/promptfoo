import { execFileSync, execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { packPackageArtifact } from '../../scripts/packPackageArtifact';
import { expectEach } from '../util/matchers';
import { processIsRunning } from '../util/processIsRunning';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

const scripts = path.resolve(__dirname, '../../scripts');
let root: string;

beforeEach(() => {
  root = createTempDir('package artifact ');
  return () => removeTempDir(root);
});

function write(relative: string, contents: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

function writeJson(relative: string, value: unknown) {
  write(relative, JSON.stringify(value));
}

function rejectionFromArtifactCheck(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(scripts, 'testPackageArtifact.ts'), ...args],
    {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, npm_config_pack_destination: root, npm_config_offline: 'true' },
    },
  );
  if (result.error) {
    throw result.error;
  }
  expect(result.status).toBe(1);
  expect(result.stdout).not.toContain('Installing packed consumer');
  return result.stderr;
}

it('rejects browser installation in the omit-optional profile', () =>
  expect(rejectionFromArtifactCheck('--browser', '--profile', 'omit-optional')).toContain(
    '--browser requires the default profile',
  ));

describe('package artifact packing', () => {
  // Command mode avoids package resolution and finds node.exe on Windows.
  const command = 'npm exec --offline --call "node -p process.env.npm_execpath"';
  const npmExecPath = execSync(command, { cwd: os.tmpdir(), encoding: 'utf8' }).trim();
  beforeEach(() => mockProcessEnv({ npm_execpath: npmExecPath }));

  function build(files: string[]) {
    write('drizzle/0000.sql', 'migration');
    write('dist/drizzle/0000.sql', 'migration');
    write('dist/src/app/index.html', 'app');
    write('dist/src/app/assets/lazy.js', 'chunk');
    write('dist/src/app/tsconfig.app.tsbuildinfo', 'compiler cache');
    const name = 'promptfoo';
    const prepack = 'node -e "process.exit(99)"';
    const prepare = 'node -e "process.exit(99)"';
    writeJson('package.json', { name, version: '1.2.3', files, scripts: { prepack, prepare } });
  }

  it('packs without running hooks and inspects a renamed archive without repacking it', () => {
    build(['dist', '!dist/**/*.tsbuildinfo']);
    write('dist/src/index.js', 'export default "prebuilt"');
    const destination = path.join(root, 'packed');
    const packed = packPackageArtifact(root, destination);
    expect(fs.realpathSync(path.dirname(packed))).toBe(fs.realpathSync(destination));
    const archive = path.join(destination, 'renamed archive.tgz');
    fs.renameSync(packed, archive);
    const before = fs.readFileSync(archive);
    // Stop at our runtime inventory check, before npm install. A pack without --dry-run
    // would also write promptfoo-1.2.3.tgz into npm_config_pack_destination.
    const diagnostic = rejectionFromArtifactCheck('--tarball', archive);
    expect(diagnostic).toContain('Missing packaged runtime assets:');
    expect(diagnostic).toContain('dist/drizzle/meta/_journal.json');
    expect(diagnostic).not.toContain('dist/src/index.js');
    expect(fs.existsSync(path.join(root, 'promptfoo-1.2.3.tgz'))).toBe(false);
    expect(fs.readFileSync(archive)).toEqual(before);
  });

  it('rejects a source migration missing from the build', () => {
    build(['dist', '!dist/**/*.tsbuildinfo']);
    write('drizzle/0001.sql', 'new migration');
    const expectedError = 'Missing packaged build assets: dist/drizzle/0001.sql';
    expect(() => packPackageArtifact(root, path.join(root, 'packed'))).toThrow(expectedError);
  });

  it.each([
    { missing: 'dist/drizzle/0000.sql', files: ['dist/src/app'] },
    { missing: 'dist/src/app/assets/lazy.js', files: ['dist/drizzle', 'dist/src/app/index.html'] },
  ])('rejects an archive that excludes built $missing', ({ missing, files }) => {
    build(files);
    const action = () => packPackageArtifact(root, path.join(root, 'packed'));
    expect(action).toThrow(`Missing packaged build assets: ${missing}`);
  });

  it('rejects a different package before emitting an artifact', () => {
    writeJson('package.json', { name: 'other', version: '1.2.3' });
    const destination = path.join(root, 'output');
    expect(() => packPackageArtifact(root, destination)).toThrow('Expected the promptfoo package');
    expect(fs.existsSync(destination)).toBe(false);
  });
});

describe('standalone artifact tooling', () => {
  const script = 'preparePackageArtifactTest.mjs';
  const model = 'test/fixtures/transformers/tiny-bert/onnx/model.onnx';
  const dependencies = { tsx: '1.2.3', typescript: '4.5.6' };
  const registry = (name: string, version = '1.0.0') => ({
    version,
    resolved: `https://registry.example/${name}-${version}.tgz`,
    integrity: `sha512-${name}`,
  });
  const installed = {
    'node_modules/tsx': {
      ...registry('tsx', dependencies.tsx),
      dependencies: { shared: '^1.0.0' },
      optionalDependencies: { native: '^1.0.0' },
    },
    'node_modules/typescript': {
      ...registry('typescript', dependencies.typescript),
      dependencies: { shared: '^1.0.0' },
    },
    'node_modules/shared': registry('shared'),
    'node_modules/tsx/node_modules/native': {
      ...registry('native'),
      optional: true,
      os: ['darwin'],
      cpu: ['arm64'],
    },
  };

  function prepare(directory: string) {
    const result = spawnSync(
      process.execPath,
      [path.join(directory, script), '--artifact-directory', root, '--temp-root', root],
      {
        encoding: 'utf8',
        timeout: 5_000,
        env: { ...process.env, GITHUB_OUTPUT: path.join(root, 'github-output') },
      },
    );
    expect(result.error).toBeUndefined();
    return result;
  }

  function prepareWithLock(packages: Record<string, unknown>) {
    const scriptDir = path.join(root, 'scripts');
    fs.mkdirSync(scriptDir);
    for (const filename of [script, 'testPackageArtifact.ts', 'packedConsumerSbom.ts']) {
      fs.copyFileSync(path.join(scripts, filename), path.join(scriptDir, filename));
    }
    writeJson('package-lock.json', { lockfileVersion: 3, packages });
    return prepare(scriptDir);
  }

  it.each([0, 2])('rejects %i archives before creating a tooling directory', (count) => {
    for (let index = 0; index < count; index++) {
      write(`${index}.tgz`, 'fixture');
    }
    const result = prepare(scripts);
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('Expected exactly one downloaded package archive');
    expect(fs.readdirSync(root)).toHaveLength(count);
  });

  it('preserves the locked tooling graph including nested optional platform packages', () => {
    const tarball = write('selected archive.tgz', 'selected bytes');
    write('test/fixtures/package-artifact/migrations.mjs', 'fixture');
    write(model, 'offline model fixture');
    const excluded = ['src', 'dist', 'drizzle', 'node_modules'];
    for (const name of excluded) {
      write(`${name}/sentinel`, 'repository dependency');
    }
    writeJson('package.json', { workspaces: ['src/app'], devDependencies: dependencies });
    const result = prepareWithLock({
      ...Object.fromEntries(
        Object.entries(installed).map(([key, value]) => [key, { ...value, dev: true }]),
      ),
      'node_modules/shared': { ...installed['node_modules/shared'], dev: true, devOptional: true },
      'node_modules/native': registry('native', '2.0.0'),
      'node_modules/unrelated': registry('unrelated'),
    });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.tarball).toBe(tarball);
    const github = fs.readFileSync(path.join(root, 'github-output'), 'utf8').split(/\r?\n/);
    expect(github).toContain(`tarball=${tarball}`);
    expect(github).toContain(`tooling=${output.tooling}`);
    expect(fs.readFileSync(tarball, 'utf8')).toBe('selected bytes');
    const read = (file: string) => fs.readFileSync(path.join(output.tooling, file), 'utf8');
    expect(read(model)).toBe('offline model fixture');
    expect(read('test/fixtures/package-artifact/migrations.mjs')).toBe('fixture');
    const manifest = JSON.parse(read('package.json'));
    expect(manifest.private).toBe(true);
    expect(manifest.dependencies).toEqual(dependencies);
    expect(manifest).not.toHaveProperty('devDependencies');
    expect(manifest).not.toHaveProperty('workspaces');
    const { '': lockRoot, ...packages } = JSON.parse(read('package-lock.json')).packages;
    expect(lockRoot.dependencies).toEqual(dependencies);
    expect(packages).toEqual(installed);
    excluded.forEach((name) => expect(fs.existsSync(path.join(output.tooling, name))).toBe(false));
  });

  it('rejects a missing transitive dependency before creating tooling', () => {
    const { 'node_modules/shared': _missing, ...packages } = installed;
    const tarball = write('selected archive.tgz', 'selected bytes');
    const result = prepareWithLock(packages);
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('Missing locked artifact tool dependency: shared');
    const expected = ['package-lock.json', 'scripts', 'selected archive.tgz'];
    expect(fs.readdirSync(root).sort()).toEqual(expected);
    expect(fs.readFileSync(tarball, 'utf8')).toBe('selected bytes');
  });
});

describe('installed fixture lifetime', () => {
  const fixtureDir = path.resolve(__dirname, '../fixtures/package-artifact');
  const stall = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);';
  let state: string;
  let leader: string;
  let descendant: string;

  beforeEach(() => {
    state = path.join(root, 'state');
    fs.mkdirSync(state);
    fs.copyFileSync(path.join(fixtureDir, 'isolated.mjs'), path.join(root, 'isolated.mjs'));
    leader = path.join(root, 'leader-pid');
    descendant = path.join(root, 'descendant-pid');
  });

  function spawnDescendant(mode: 'inherited' | 'detached') {
    const child = write(
      'descendant.cjs',
      `
const fs = require('node:fs');
const pid = ${JSON.stringify(descendant)};
fs.writeFileSync(pid + '.tmp', String(process.pid));
fs.renameSync(pid + '.tmp', pid);
setInterval(() => {}, 1000);
`,
    );
    if (mode === 'inherited') {
      return `spawnSync(process.execPath, [${JSON.stringify(child)}], { stdio: 'inherit' });`;
    }
    return `spawn(process.execPath, [${JSON.stringify(child)}], { stdio: 'ignore', detached: true }).unref();`;
  }

  // Keep a PID outside the owned directory for teardown, and inside it to verify retained state.
  const recordLeader = () => `fs.writeFileSync(${JSON.stringify(leader)}, String(process.pid));
fs.writeFileSync(process.argv[3] + '/owner', String(process.pid));`;

  function migration(nativeSource: string) {
    const pkg = 'node_modules/promptfoo';
    writeJson(`${pkg}/package.json`, { name: 'promptfoo', exports: './dist/src/index.cjs' });
    write(`${pkg}/dist/src/index.cjs`, 'module.exports = {};');
    const opts = { recursive: true };
    fs.cpSync(path.resolve(__dirname, '../../drizzle'), path.join(root, pkg, 'dist/drizzle'), opts);
    write(
      'node_modules/@libsql/client/index.js',
      `
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
${recordLeader()}
${nativeSource}
`,
    );
    fs.copyFileSync(
      path.join(fixtureDir, 'migrationDiagnostics.mjs'),
      path.join(root, 'migrationDiagnostics.mjs'),
    );
    const file = path.join(root, 'migrations.mjs');
    fs.copyFileSync(path.join(fixtureDir, 'migrations.mjs'), file);
    return file;
  }

  // File descriptors keep orphaned descendants holding inherited pipes from hanging the watchdog.
  function supervise(args: string[], env: NodeJS.ProcessEnv = {}) {
    const out = path.join(root, 'stdout');
    const err = path.join(root, 'stderr');
    const stdout = fs.openSync(out, 'w');
    const stderr = fs.openSync(err, 'w');
    try {
      const { status, signal, pid, error } = spawnSync(process.execPath, args, {
        stdio: ['ignore', stdout, stderr],
        timeout: 8_000,
        killSignal: 'SIGKILL',
        env: { ...process.env, TMPDIR: state, TMP: state, TEMP: state, ...env },
      });
      expect(error).toBeUndefined();
      return {
        status,
        signal,
        pid,
        stdout: fs.readFileSync(out, 'utf8'),
        stderr: fs.readFileSync(err, 'utf8'),
      };
    } finally {
      fs.closeSync(stdout);
      fs.closeSync(stderr);
    }
  }

  const runScript = (source: string) => supervise([write('fixture.mjs', source)]);

  afterEach(async () => {
    for (const file of [leader, descendant]) {
      if (!fs.existsSync(file)) {
        continue;
      }
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processIsRunning(pid)) {
        try {
          if (process.platform === 'win32') {
            execFileSync(
              path.join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
              ['/pid', String(pid), '/t', '/f'],
              { stdio: 'pipe', windowsHide: true, timeout: 5_000 },
            );
          } else {
            process.kill(pid, 'SIGKILL');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            throw error;
          }
        }
        const options = { timeout: 1_000, interval: 20 };
        await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), options);
      }
    }
  });

  function recordedPids(supervisor: number, files: string[]) {
    const pids = files.map((file) => Number(fs.readFileSync(file, 'utf8')));
    expectEach(pids, (pid) => expect(Number.isInteger(pid) && pid > 0).toBe(true));
    expect(new Set([process.pid, supervisor, ...pids]).size).toBe(2 + pids.length);
    return pids;
  }

  async function expectStopped(supervisor: number, files: string[]) {
    const pids = recordedPids(supervisor, files);
    const options = { timeout: 1_000, interval: 20 };
    await vi.waitFor(() => expect(pids.filter(processIsRunning)).toEqual([]), options);
  }

  function expectRetained(diagnostic: string) {
    const retained = fs.readdirSync(state);
    expect(retained).toHaveLength(1);
    expect(diagnostic).toContain(retained[0]);
    const actual = fs.readFileSync(path.join(state, retained[0], 'owner'));
    expect(actual).toEqual(fs.readFileSync(leader));
  }

  it.each([
    ['--max-old-space-size=128 --max_old_space_size 64', 64],
    ['--max-old-space-size 96', 96],
    ['--max-old-space-size=128', 128],
  ])('forwards only the last caller heap limit to isolated children (%s)', (options, limit) => {
    const size = 'require("node:v8").getHeapStatistics().heap_size_limit';
    const expected = execFileSync(process.execPath, [`--max-old-space-size=${limit}`, '-p', size], {
      encoding: 'utf8',
    }).trim();
    const result = runScript(`
import { execFileSync } from 'node:child_process';
import { getHeapStatistics } from 'node:v8';
if (process.argv[2] === '--child') {
  const nested = execFileSync(process.execPath, ['-p', '${size}'], { encoding: 'utf8' });
  console.log('heap', getHeapStatistics().heap_size_limit, nested.trim());
} else {
  process.env.NODE_OPTIONS = '${options} --require ./must-not-load.cjs';
  const { runIsolated } = await import('./isolated.mjs');
  await runIsolated(import.meta.url, { label: 'heap-limit' });
}
`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split(/\r?\n/)).toContain(`heap ${expected} ${expected}`);
    expect(fs.readdirSync(state)).toEqual([]);
  });

  it('preserves loader paths, isolates credentials, and cleans state when a native child fails', async () => {
    const loader = process.env.LD_LIBRARY_PATH || 'artifact-loader-path';
    const fixture = migration(`
require('node:assert/strict').equal(process.env.LD_LIBRARY_PATH, ${JSON.stringify(loader)});
require('node:assert/strict').equal(process.env.OPENAI_API_KEY, undefined);
throw new Error('artifact-native-binding-sentinel');
`);
    const result = supervise([fixture], { LD_LIBRARY_PATH: loader, OPENAI_API_KEY: 'fixture-key' });
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('artifact-native-binding-sentinel');
    expect(result.stderr).toContain('"phase":"seed-start"');
    expect(result.stderr).not.toContain('fixture-key');
    expect(result.stderr).not.toContain('"phase":"supervisor-complete"');
    await expectStopped(result.pid, [leader]);
    expect(fs.readdirSync(state)).toEqual([]);
    expect(
      fs.readdirSync(root).filter((name) => name.startsWith('.migration-diagnostics-')),
    ).toEqual([]);
  });

  it.each(['seed', 'evaluate'] as const)(
    'continues to the original %s failure when journal setup is unavailable',
    async (stage) => {
      const sentinel = `artifact-${stage}-without-journal-sentinel`;
      const fixture = migration(
        stage === 'seed'
          ? `throw new Error(${JSON.stringify(sentinel)});`
          : `module.exports.createClient = () => ({
  execute: async () => ({ rows: [{ count: 1 }] }),
  close() {},
});`,
      );
      const argvFile = path.join(root, 'evaluation-argv.json');
      if (stage === 'evaluate') {
        // Reach the first real evaluation subprocess without simulating the later
        // migration/readback assertions. Its original error must still escape.
        write('node_modules/drizzle-orm/libsql.js', 'exports.drizzle = (client) => client;');
        write('node_modules/drizzle-orm/libsql/migrator.js', 'exports.migrate = async () => {};');
        write(
          'node_modules/promptfoo/dist/src/index.cjs',
          `exports.evaluate = async () => {
  const fs = require('node:fs');
  fs.writeFileSync(${JSON.stringify(descendant)}, String(process.pid));
  fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
  require('node:assert/strict').equal(process.argv.length, 5);
  throw new Error(${JSON.stringify(sentinel)});
};`,
        );
      }
      const sibling = write('preserve.txt', 'preserve');
      const result = runScript(`
import fs from 'node:fs';
import path from 'node:path';
const open = fs.openSync;
fs.openSync = (...args) => {
  if (path.basename(String(args[0])) === 'events.jsonl' && args[1] === 'wx') {
    throw Object.assign(new Error('private journal setup failure'), { code: 'EACCES' });
  }
  return open(...args);
};
await import(${JSON.stringify(pathToFileURL(fixture).href)});
`);
      expect(result.status).toBeGreaterThan(0);
      expect(result.stderr).toContain(sentinel);
      expect(result.stderr).toContain('journal setup unavailable (EACCES)');
      expect(result.stderr).not.toContain('private journal setup failure');
      expect(result.stderr).not.toContain('replay unavailable');
      expect(result.stderr).not.toContain('"phase":');
      if (stage === 'evaluate') {
        expect(JSON.parse(fs.readFileSync(argvFile, 'utf8'))).toEqual([
          '--evaluate',
          expect.any(String),
          expect.any(String),
        ]);
      }
      await expectStopped(result.pid, stage === 'evaluate' ? [leader, descendant] : [leader]);
      expect(fs.readdirSync(state)).toEqual([]);
      expect(fs.readFileSync(sibling, 'utf8')).toBe('preserve');
      expect(
        fs.readdirSync(root).filter((name) => name.startsWith('.migration-diagnostics-')),
      ).toEqual([]);
    },
  );

  it('restores existing signal handlers and removes state after completion and startup failures', () => {
    const result = runScript(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { runIsolated } from './isolated.mjs';
if (process.argv[2] !== '--child') {
  const signals = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) process.on(signal, () => {});
  const listeners = () => signals.map(signal => process.listeners(signal));
  const before = listeners();
  const assertClean = () => {
    assert.deepEqual(listeners(), before);
    assert.deepEqual(fs.readdirSync(os.tmpdir()), []);
  };
  const run = options => runIsolated(import.meta.url, { label: 'listeners', ...options });
  await run();
  assertClean();
  const failure = new Error('environment failed');
  await assert.rejects(run({ env() { throw failure; } }), error => error === failure);
  assertClean();
  // A NUL in argv makes the real Node spawn throw synchronously.
  await assert.rejects(run({ args: [String.fromCharCode(0)] }), { code: 'ERR_INVALID_ARG_VALUE' });
  assertClean();
}
`);
    expect(result.status, result.stderr).toBe(0);
  });

  const timeoutMessage = 'Installed completion check timed out after 1500ms';
  it.each([
    ['success', '', ''],
    ['throw', "throw new Error('completion-error-sentinel')", 'completion-error-sentinel'],
    ['exit-code', 'process.exitCode = 7', 'Installed completion check failed (7)'],
    ['abrupt', 'process.exit(9)', 'Retained completion state after termination failure'],
    ['lingering', 'setInterval(() => {}, 1000)', timeoutMessage],
  ])('supervises detached descendants through fixture completion (%s)', async (...row) => {
    const [mode, action, diagnostic] = row;
    const result = runScript(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { runIsolated } from './isolated.mjs';
if (process.argv[2] === '--child') {
  assert.deepEqual(process.argv.slice(4), ['argument with spaces']);
  ${recordLeader()}
  ${spawnDescendant('detached')}
  while (!fs.existsSync(${JSON.stringify(descendant)})) await delay(10);
  ${action}
} else {
  await runIsolated(import.meta.url, {
    label: 'completion', args: ['argument with spaces'], timeoutMs: 1500,
  });
}
`);
    if (mode === 'success') {
      expect(result.status, result.stderr).toBe(0);
    } else {
      expect(result.status).toBeGreaterThan(0);
      expect(result.stderr).toContain(diagnostic);
    }
    if (mode === 'abrupt') {
      recordedPids(result.pid, [leader, descendant]);
      expectRetained(result.stderr);
    } else {
      await expectStopped(result.pid, [leader, descendant]);
      expect(fs.readdirSync(state)).toEqual([]);
    }
  });

  const modes = ['inherited', 'detached'] as const;
  it.each(modes)('terminates a stalled migration and its %s descendant', async (mode) => {
    const native = `${spawnDescendant(mode)}\n${stall}`;
    const result = supervise([migration(native), '--timeout-ms', '1500']);
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('Installed migration check timed out after 1500ms');
    await expectStopped(result.pid, [leader, descendant]);
    expect(fs.readdirSync(state)).toEqual([]);
  });

  it.runIf(process.platform !== 'win32').each([
    ['SIGINT', 'during spawn'],
    ['SIGTERM', 'during spawn'],
    ['SIGINT', 'after spawn'],
    ['SIGTERM', 'after spawn'],
  ])('cleans up detached children and exits on %s %s', async (signal, timing) => {
    const fixture = migration(`${spawnDescendant('detached')}\n${stall}`);
    const preload = write(
      'cancel.mjs',
      `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const ready = () => fs.existsSync(${JSON.stringify(descendant)});
const kill = process.kill.bind(process);
const cancel = () => kill(process.pid, '${signal}');
// Delay redelivery to catch a supervisor exiting on its pending promise before the signal.
process.kill = (pid, signal) => {
  if (pid === process.pid && ['SIGINT', 'SIGTERM'].includes(signal)) {
    setTimeout(() => kill(pid, signal), 50).unref();
    return true;
  }
  return kill(pid, signal);
};
if ('${timing}' === 'during spawn') {
  const spawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    // Deliver cancellation after the children start, before spawn returns to the supervisor.
    while (!ready()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    cancel();
    return child;
  };
  // Discovery succeeds, then the first post-kill process scan times out.
  const execFileSync = childProcess.execFileSync;
  let scans = 0;
  childProcess.execFileSync = (file, ...args) => {
    if (file === 'ps' && ++scans === 2) {
      throw Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT' });
    }
    return execFileSync(file, ...args);
  };
  syncBuiltinESMExports();
} else {
  const timer = setInterval(() => {
    if (ready()) {
      clearInterval(timer);
      cancel();
    }
  }, 20);
  timer.unref();
}
`,
    );
    const result = supervise(['--import', pathToFileURL(preload).href, fixture]);
    expect(result.signal, result.stderr).toBe(signal);
    await expectStopped(result.pid, [leader, descendant]);
    expect(fs.readdirSync(state)).toEqual([]);
  });

  it('retains owned state when best-effort kill emits a synchronous error after tree termination fails', async () => {
    const preload = write(
      'kill-failure.mjs',
      `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const denied = Object.assign(new Error('injected-tree-kill-failure'), { code: 'EPERM' });
const kill = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (pid < 0) throw denied;
  return kill(pid, signal);
};
const exec = childProcess.execFileSync;
childProcess.execFileSync = (command, ...args) => {
  if (command === 'ps') return exec(command, ...args);
  throw denied;
};
syncBuiltinESMExports();
const originalChildKill = childProcess.ChildProcess.prototype.kill;
childProcess.ChildProcess.prototype.kill = function (signal) {
  const result = originalChildKill.call(this, signal);
  console.error('injected-synchronous-child-kill-error');
  this.emit('error', Object.assign(new Error('injected-child-kill-EPERM'), { code: 'EPERM' }));
  return result;
};`,
    );
    const result = supervise([
      '--import',
      pathToFileURL(preload).href,
      migration(stall),
      '--timeout-ms',
      '1500',
    ]);
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('injected-synchronous-child-kill-error');
    expect(result.stderr).toContain('Could not confirm termination of fixture process tree');
    expect(result.stderr).toContain('Retained migration state after termination failure');
    await expectStopped(result.pid, [leader]);
    expectRetained(result.stderr);
  });
});
