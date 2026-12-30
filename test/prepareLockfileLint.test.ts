import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from './util/utils';

const repository = path.resolve(__dirname, '..');
const script = path.join(repository, 'scripts/prepareLockfileLint.mjs');
const integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
const remote = {
  version: '1.0.0',
  resolved: 'https://registry.npmjs.org/example/-/example-1.0.0.tgz',
  integrity,
};

function fixture() {
  const root = createTempDir('lockfile-lint-');
  onTestFinished(() => removeTempDir(root));
  fs.mkdirSync(path.join(root, 'vendor'), { recursive: true });
  fs.cpSync(
    path.join(repository, 'vendor/rimraf-compat'),
    path.join(root, 'vendor/rimraf-compat'),
    {
      recursive: true,
    },
  );
  const manifest = JSON.parse(fs.readFileSync(path.join(repository, 'package.json'), 'utf8'));
  const actual = JSON.parse(fs.readFileSync(path.join(repository, 'package-lock.json'), 'utf8'));
  const lock = {
    name: 'fixture',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture', workspaces: manifest.workspaces },
      'src/app': { version: '0.0.0' },
      site: { version: '0.0.1' },
      'packages/contracts': { version: '0.0.0' },
      'node_modules/@promptfoo-internal/contracts': { resolved: 'packages/contracts', link: true },
      'node_modules/app': { resolved: 'src/app', link: true },
      'node_modules/promptfoo-docs': { resolved: 'site', link: true },
      'node_modules/rimraf': actual.packages['node_modules/rimraf'],
      'node_modules/example': { ...remote },
      // These existing npm forms are deliberately not silently rewritten.
      'node_modules/implicit': { version: '1.0.0', integrity },
      'node_modules/example/node_modules/bundled': { version: '1.0.0', inBundle: true },
    } as Record<string, Record<string, unknown>>,
  };
  const action = {
    lockfileVersion: 3,
    packages: { '': {}, 'node_modules/example': { ...remote } },
  };
  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), `${JSON.stringify(value, null, 2)}\n`);
  };
  const run = () => {
    write('package.json', manifest);
    write('package-lock.json', lock);
    write('code-scan-action/package-lock.json', action);
    return spawnSync(process.execPath, [script, root, root], { encoding: 'utf8' });
  };
  return { root, manifest, lock, action, run, write };
}

describe('pre-install lockfile origin validation', () => {
  it('exempts only the reviewed local row and preserves both original locks and all other rows', () => {
    const { root, lock, action, run } = fixture();
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const projectedPath = result.stdout.trim();
    expect(path.basename(projectedPath)).toBe('package-lock.json');
    expect(fs.lstatSync(projectedPath).isFile()).toBe(true);
    const projected = JSON.parse(fs.readFileSync(projectedPath, 'utf8'));
    expect(projected.packages['node_modules/rimraf']).toBeUndefined();
    expect(Object.keys(projected.packages)).toHaveLength(Object.keys(lock.packages).length - 1);
    projected.packages['node_modules/rimraf'] = lock.packages['node_modules/rimraf'];
    expect(projected).toEqual(lock);
    expect(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).toBe(
      `${JSON.stringify(lock, null, 2)}\n`,
    );
    expect(fs.readFileSync(path.join(root, 'code-scan-action/package-lock.json'), 'utf8')).toBe(
      `${JSON.stringify(action, null, 2)}\n`,
    );
    expect(
      JSON.parse(
        fs.readFileSync(path.join(path.dirname(projectedPath), '.lockfile-lintrc.json'), 'utf8'),
      ),
    ).toEqual({ format: 'plain' });
    const second = run();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout.trim()).not.toBe(projectedPath);
  });

  it.each([
    ['local file', 'file:vendor/other'],
    ['relative path', '../elsewhere'],
    ['git', 'git+https://github.com/example/package.git'],
    ['HTTP', 'http://registry.npmjs.org/example.tgz'],
    ['other host', 'https://registry.npmjs.org.evil.test/example.tgz'],
    ['credentials', 'https://user:password@registry.npmjs.org/example.tgz'],
    ['query', 'https://registry.npmjs.org/example.tgz?token=fixture'],
    ['fragment', 'https://registry.npmjs.org/example.tgz#fragment'],
    ['malformed URL', 'not a URL'],
    ['nonstring URL', null],
  ])('rejects %s on a full nested registry path before upstream grouping', (_name, resolved) => {
    const { lock, run } = fixture();
    lock.packages['node_modules/example/node_modules/example'] = { ...remote, resolved };
    const result = run();
    expect(result.status).not.toBe(0);
  });

  it.each(['sha1-example', 'sha512-short', `sha512-${'A'.repeat(85)}B==`, '', null])(
    'rejects supplied malformed integrity %s',
    (invalid) => {
      const { lock, run } = fixture();
      lock.packages['node_modules/example'].integrity = invalid;
      expect(run().status).not.toBe(0);
    },
  );

  it('rejects a supplied registry origin whose integrity was removed', () => {
    const { lock, run } = fixture();
    delete lock.packages['node_modules/example'].integrity;
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Missing integrity for supplied origin');
  });

  it.each([
    [
      'new local alias',
      'node_modules/another',
      { ...remote, resolved: 'file:vendor/rimraf-compat' },
    ],
    ['new link', 'node_modules/another', { resolved: 'src/app', link: true }],
    ['false link marker', 'node_modules/example', { ...remote, link: false }],
    ['traversal key', 'node_modules/../example', remote],
    ['unknown metadata', 'other-workspace', { version: '1.0.0' }],
    ['local version', 'node_modules/example', { version: 'file:vendor/other' }],
  ])('rejects %s', (_name, location, row) => {
    const { lock, run } = fixture();
    lock.packages[location as string] = row as Record<string, unknown>;
    expect(run().status).not.toBe(0);
  });

  it.each(['name', 'version', 'resolved', 'link', 'hasInstallScript', 'dependencies', 'integrity'])(
    'rejects altered local alias %s',
    (field) => {
      const { lock, run } = fixture();
      lock.packages['node_modules/rimraf'][field] = 'unexpected';
      expect(run().status).not.toBe(0);
    },
  );

  it.each(['scripts', 'dependencies', 'optionalDependencies', 'peerDependencies', 'bin'])(
    'rejects local package %s',
    (field) => {
      const { root, write, run } = fixture();
      const local = JSON.parse(
        fs.readFileSync(path.join(root, 'vendor/rimraf-compat/package.json'), 'utf8'),
      );
      local[field] = { unexpected: 'node other.js' };
      write('vendor/rimraf-compat/package.json', local);
      expect(run().status).not.toBe(0);
    },
  );

  it.each(['extra', 'missing', 'file symlink', 'directory symlink'])(
    'rejects a %s vendor tree',
    (kind) => {
      const { root, run } = fixture();
      const directory = path.join(root, 'vendor/rimraf-compat');
      const file = path.join(directory, 'README.md');
      if (kind === 'extra') {
        fs.writeFileSync(path.join(directory, 'unreviewed.cjs'), '');
      } else if (kind === 'missing') {
        fs.unlinkSync(file);
      } else if (kind === 'file symlink') {
        fs.renameSync(file, path.join(root, 'README.md'));
        fs.symlinkSync(path.join(root, 'README.md'), file);
      } else {
        fs.renameSync(directory, path.join(root, 'elsewhere'));
        fs.symlinkSync(path.join(root, 'elsewhere'), directory, 'junction');
      }
      expect(run().status).not.toBe(0);
    },
  );

  it('rejects a widened override and altered workspace link', () => {
    const first = fixture();
    first.manifest.overrides['puppeteer-extra-plugin-user-preferences@2.4.1'][
      'puppeteer-extra-plugin-user-data-dir'
    ].rimraf = 'file:../other';
    expect(first.run().status).not.toBe(0);
    const second = fixture();
    second.lock.packages['node_modules/app'].resolved = '../outside';
    expect(second.run().status).not.toBe(0);
  });

  it('validates the unchanged action lock too', () => {
    const { action, run } = fixture();
    action.packages['node_modules/example'].resolved = 'file:vendor/rimraf-compat';
    expect(run().status).not.toBe(0);
  });

  it.each(['v2', 'empty', 'array'])('refuses unsupported %s lock schemas', (schema) => {
    const { lock, run } = fixture();
    if (schema === 'v2') {
      lock.lockfileVersion = 2;
    } else {
      lock.packages = (schema === 'array' ? [] : {}) as unknown as typeof lock.packages;
    }
    expect(run().status).not.toBe(0);
  });
});
