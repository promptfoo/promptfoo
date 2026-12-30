import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  assertSbomCoverage,
  installedComponents,
  verifyPackedBrowserInventory,
  writePackedConsumerSbom,
} from '../../scripts/packedConsumerSbom';
import { createTempDir, removeTempDir } from '../util/utils';

function fixture(): string {
  const directory = createTempDir('packed-sbom-');
  onTestFinished(() => removeTempDir(directory));
  return directory;
}
function writePackage(directory: string, manifest: object): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
}
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('packed consumer SBOM', () => {
  it('reports the installed graph and rejects a missing dependency', () => {
    const directory = fixture();
    const source = path.join(directory, 'source');
    const consumer = path.join(directory, 'consumer');
    const app = path.join(source, 'dist/src/app');
    const dependency = '@fixture/dep';
    writePackage(source, {
      name: 'promptfoo',
      version: '1.0.0',
      dependencies: { [dependency]: '1.0.0' },
      bundleDependencies: [dependency],
    });
    writePackage(path.join(source, 'node_modules', dependency), {
      name: dependency,
      version: '1.0.0',
    });
    writeBrowser(app);
    writePackage(consumer, { name: 'consumer', version: '1.0.0', private: true });
    // Discover npm outside the repository workspace.
    const npm = execSync('npm exec --offline --call "node -p process.env.npm_execpath"', {
      cwd: source,
      encoding: 'utf8',
    }).trim();
    vi.stubEnv('npm_execpath', npm);
    const runNpm = (cwd: string, ...args: string[]) =>
      execFileSync(process.execPath, [npm, ...args, '--offline', '--ignore-scripts'], {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    const archive = path.join(source, JSON.parse(runNpm(source, 'pack', '--json'))[0].filename);
    const bytes = fs.readFileSync(archive);
    runNpm(consumer, 'install', '--package-lock', '--no-audit', '--no-fund', archive);

    // Leave the install lock untouched. Both additional packages must come from disk,
    // including the dev-only alias and the version shadowed by Promptfoo's bundled copy.
    const read = (dir: string, file: string) =>
      JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const manifest = read(consumer, 'package.json');
    const alias = '@openai/codex-linux-x64';
    const codex = { name: '@openai/codex', version: '0.156.1-linux-x64' };
    writePackage(consumer, {
      ...manifest,
      dependencies: { ...manifest.dependencies, [dependency]: '2.0.0' },
      devDependencies: { [alias]: `npm:${codex.name}@${codex.version}` },
    });
    const rootDependency = path.join(consumer, 'node_modules', dependency);
    writePackage(rootDependency, { name: dependency, version: '2.0.0' });
    writePackage(path.join(consumer, 'node_modules', alias), codex);

    const sha = 'a'.repeat(40);
    vi.stubEnv('GITHUB_SHA', sha);
    const report = (output: string) =>
      writePackedConsumerSbom(consumer, archive, output, 'default', {
        npm_config_omit: 'dev',
        npm_config_loglevel: 'silent',
        npm_config_package_lock_only: 'true',
        npm_config_registry: 'https://registry.example/',
        npm_config_offline: 'true',
      });
    const output = path.join(directory, 'reports');
    report(output);
    const inventory = read(output, 'runtime-default.json');
    expect(inventory.sourceSha).toBe(sha);
    expect(inventory.components).toEqual([
      { name: '@fixture/dep', version: '1.0.0' },
      { name: '@fixture/dep', version: '2.0.0' },
      codex,
      { name: 'promptfoo', version: '1.0.0' },
    ]);
    expect(inventory.artifact).toMatchObject({
      size: bytes.length,
      sha512: createHash('sha512').update(bytes).digest('hex'),
    });
    expect(inventory.environment).toMatchObject({
      platform: process.platform,
      lifecycleScripts: false,
      registry: 'https://registry.example/',
    });
    expect(read(output, 'app-browser.json')).toEqual(read(app, 'browser-inventory.json'));
    const sbom = read(output, 'runtime-default.cdx.json');
    expect(
      sbom.dependencies.find((entry: { ref: string }) => entry.ref === 'promptfoo@1.0.0').dependsOn,
    ).toEqual(['@fixture/dep@1.0.0']);

    fs.rmSync(rootDependency, { recursive: true });
    const rejected = path.join(directory, 'rejected');
    fs.mkdirSync(rejected);
    expect(() => report(rejected)).toThrow();
    expect(fs.readdirSync(rejected)).toEqual([]);
  });

  it('rejects silently omitted or phantom components', () => {
    const installed = [{ name: 'promptfoo', version: '1.0.0' }];
    expect(() => assertSbomCoverage(installed, { bomFormat: 'CycloneDX', components: [] })).toThrow(
      'actually installed',
    );
    expect(() =>
      assertSbomCoverage(installed, {
        bomFormat: 'CycloneDX',
        components: [
          ...installed.map((component) => ({ ...component, purl: 'pkg:npm/promptfoo@1.0.0' })),
          { name: 'dev-only', version: '1.0.0', purl: 'pkg:npm/dev-only@1.0.0' },
        ],
      }),
    ).toThrow('actually installed');
  });

  it('rejects a component whose version contradicts its installed PURL', () => {
    expect(() =>
      assertSbomCoverage([{ name: 'real', version: '2.0.0' }], {
        bomFormat: 'CycloneDX',
        components: [{ name: 'alias', version: '1.0.0', purl: 'pkg:npm/real@2.0.0' }],
      }),
    ).toThrow('PURL version');
  });

  it('does not count duplicate installations twice', () => {
    const directory = fixture();
    writePackage(path.join(directory, 'node_modules/a'), { name: 'a', version: '1.0.0' });
    writePackage(path.join(directory, 'node_modules/a/node_modules/a'), {
      name: 'a',
      version: '1.0.0',
    });
    expect(installedComponents(directory)).toEqual([{ name: 'a', version: '1.0.0' }]);
  });

  it('verifies browser hashes against installed bytes and rejects unreported assets', () => {
    const appDir = fixture();
    writeBrowser(appDir);
    fs.writeFileSync(path.join(appDir, 'index.js'), 'changed');
    expect(() => verifyPackedBrowserInventory(appDir)).toThrow('Packaged asset');
    writeBrowser(appDir);
    fs.writeFileSync(path.join(appDir, 'unreported.js'), 'extra');
    expect(() => verifyPackedBrowserInventory(appDir)).toThrow('cover all packaged assets');
  });
});

function writeBrowser(appDir: string) {
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'index.js'), 'browser');
  fs.writeFileSync(
    path.join(appDir, 'browser-inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      surface: 'app',
      assets: [
        { path: 'index.js', size: 7, sha256: createHash('sha256').update('browser').digest('hex') },
      ],
    }),
  );
}
