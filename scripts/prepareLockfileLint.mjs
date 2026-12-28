// lockfile-lint requires HTTPS even for reviewed first-party file dependencies.
// Validate that one exception before projecting it out; never rewrite registry rows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const [rootArg, temporaryArg, ...extra] = process.argv.slice(2);
assert(rootArg && temporaryArg && extra.length === 0, 'Usage: prepareLockfileLint.mjs ROOT TEMP');
const root = path.resolve(rootArg);
const shimPath = 'vendor/rimraf-compat';
const shimKey = 'node_modules/rimraf';
const shimFiles = ['LICENSE', 'README.md', 'index.cjs', 'package.json', 'setup.cjs'];
const workspaceLinks = new Map([
  ['node_modules/app', 'src/app'],
  ['node_modules/promptfoo-docs', 'site'],
  ['node_modules/@promptfoo-internal/contracts', 'packages/contracts'],
]);

function regularFile(filename) {
  assert(fs.lstatSync(filename).isFile(), `Expected a regular file: ${filename}`);
  return fs.readFileSync(filename);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

for (const directory of [root, path.join(root, 'vendor'), path.join(root, shimPath)]) {
  assert(fs.lstatSync(directory).isDirectory(), `Expected a real directory: ${directory}`);
}
assert.deepEqual(fs.readdirSync(path.join(root, shimPath)).sort(), shimFiles);
for (const file of shimFiles) {
  regularFile(path.join(root, shimPath, file));
}
const shimManifest = JSON.parse(regularFile(path.join(root, shimPath, 'package.json')));
assert.deepEqual(shimManifest, {
  name: '@promptfoo/rimraf-compat',
  version: '1.0.0',
  private: true,
  description: 'Literal-path callback cleanup for puppeteer-extra-plugin-user-data-dir',
  main: 'index.cjs',
  license: 'MIT',
  engines: { node: '>=22.22.0' },
  files: ['index.cjs', 'setup.cjs', 'LICENSE', 'README.md'],
});
const manifest = JSON.parse(regularFile(path.join(root, 'package.json')));
assert.deepEqual(manifest.workspaces, [...workspaceLinks.values()]);
assert.deepEqual(manifest.overrides?.['puppeteer-extra-plugin-user-preferences@2.4.1'], {
  'puppeteer-extra-plugin-user-data-dir': { '.': '2.4.1', rimraf: `file:./${shimPath}` },
});
assert(manifest.files.includes(shimPath), 'The reviewed local dependency must ship');

function readLock(filename, isRoot) {
  const bytes = regularFile(filename);
  const lock = JSON.parse(bytes);
  assert(lock.lockfileVersion === 3 && object(lock.packages), 'Expected an npm v3 packages lock');
  assert(object(lock.packages['']) && Object.keys(lock.packages).length > 1, 'Empty packages lock');
  const metadataKeys = new Set(isRoot ? ['', ...workspaceLinks.values()] : ['']);
  for (const [location, row] of Object.entries(lock.packages)) {
    assert(object(row), `Invalid package row: ${location}`);
    if (metadataKeys.has(location)) {
      assert(
        !('resolved' in row || 'link' in row || 'integrity' in row),
        `Invalid metadata: ${location}`,
      );
      continue;
    }
    // Inspect full paths before the upstream parser groups equal package identities.
    assert(
      /^(?:[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/.test(
        location,
      ) && !location.split('/').some((part) => part === '.' || part === '..'),
      `Invalid package location: ${location}`,
    );
    if (isRoot && workspaceLinks.has(location)) {
      assert.deepEqual(row, { resolved: workspaceLinks.get(location), link: true });
      continue;
    }
    if (isRoot && location === shimKey) {
      assert.deepEqual(row, {
        name: shimManifest.name,
        version: shimManifest.version,
        resolved: `file:${shimPath}`,
        dev: true,
        license: shimManifest.license,
        engines: shimManifest.engines,
      });
      continue;
    }
    assert(!('link' in row), `Unexpected link: ${location}`);
    assert(
      typeof row.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(row.version),
      `Invalid version: ${location}`,
    );
    if ('resolved' in row) {
      assert(typeof row.resolved === 'string', `Invalid origin: ${location}`);
      assert('integrity' in row, `Missing integrity for supplied origin: ${location}`);
      const url = new URL(row.resolved);
      assert(
        url.protocol === 'https:' &&
          url.host === 'registry.npmjs.org' &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.href === row.resolved,
        `Unexpected origin: ${location}`,
      );
    }
    if ('integrity' in row) {
      assert(
        typeof row.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(row.integrity),
        `Invalid integrity: ${location}`,
      );
      const digest = row.integrity.slice(7);
      assert(
        Buffer.from(digest, 'base64').toString('base64') === digest,
        `Noncanonical integrity: ${location}`,
      );
    }
    // npm permits implicit registry origins and bundled metadata. Preserve those
    // existing semantics; this projection does not claim to tighten missing fields.
  }
  if (isRoot) {
    assert.deepEqual(lock.packages[''].workspaces, manifest.workspaces);
    for (const [location, target] of workspaceLinks) {
      assert.deepEqual(lock.packages[location], { resolved: target, link: true });
      assert(object(lock.packages[target]), `Missing workspace metadata: ${target}`);
    }
    assert(object(lock.packages[shimKey]), 'Missing reviewed local dependency');
  }
  return { bytes, lock };
}

const originalPath = path.join(root, 'package-lock.json');
const original = readLock(originalPath, true);
const actionPath = path.join(root, 'code-scan-action/package-lock.json');
const action = readLock(actionPath, false);
const projected = structuredClone(original.lock);
delete projected.packages[shimKey];
assert.equal(
  Object.keys(projected.packages).length,
  Object.keys(original.lock.packages).length - 1,
);
assert.deepEqual(
  { ...projected, packages: { ...projected.packages, [shimKey]: original.lock.packages[shimKey] } },
  original.lock,
);
const directory = fs.mkdtempSync(path.join(path.resolve(temporaryArg), 'promptfoo-lockfile-lint-'));
const output = path.join(directory, 'package-lock.json');
fs.writeFileSync(output, `${JSON.stringify(projected, null, 2)}\n`, { flag: 'wx' });
assert.deepEqual(JSON.parse(regularFile(output)), projected);
assert.deepEqual(regularFile(originalPath), original.bytes);
assert.deepEqual(regularFile(actionPath), action.bytes);
// Stop cosmiconfig at this generated, non-permissive data-only configuration.
fs.writeFileSync(path.join(directory, '.lockfile-lintrc.json'), '{"format":"plain"}\n', {
  flag: 'wx',
});
console.log(output);
