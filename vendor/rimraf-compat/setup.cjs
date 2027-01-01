'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const files = ['package.json', 'index.cjs', 'setup.cjs', 'LICENSE', 'README.md'];

function assertDirectoryChain(directory) {
  const parent = path.dirname(directory);
  if (parent !== directory) {
    assertDirectoryChain(parent);
  }
  const stat = fs.lstatSync(directory);
  assert(stat.isDirectory() && !stat.isSymbolicLink(), `Expected a real directory: ${directory}`);
}

function copyToProject(project) {
  const root = path.resolve(project);
  assertDirectoryChain(root);
  const manifest = path.join(root, 'package.json');
  assert(fs.lstatSync(manifest).isFile(), 'Project package.json must be a regular file');
  const projectPackage = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert(projectPackage && typeof projectPackage === 'object' && !Array.isArray(projectPackage));
  const payload = new Map(
    files.map((file) => {
      const source = path.join(__dirname, file);
      assert(fs.lstatSync(source).isFile(), `Shipped source must be a regular file: ${file}`);
      return [file, fs.readFileSync(source)];
    }),
  );
  const vendor = path.join(root, 'vendor');
  if (!fs.existsSync(vendor)) {
    fs.mkdirSync(vendor);
  }
  assertDirectoryChain(vendor);
  const destination = path.join(vendor, 'rimraf-compat');
  let copied = false;
  if (fs.existsSync(destination) || fs.lstatSync(destination, { throwIfNoEntry: false })) {
    assertDirectoryChain(destination);
    assert.deepEqual(
      fs.readdirSync(destination).sort(),
      [...files].sort(),
      'Existing compatibility directory has missing or extra files; review it before updating',
    );
    for (const [file, bytes] of payload) {
      const target = path.join(destination, file);
      assert(fs.lstatSync(target).isFile(), `Existing file must not be a symlink: ${file}`);
      assert(
        fs.readFileSync(target).equals(bytes),
        `Existing compatibility file differs: ${file}; review it before updating`,
      );
    }
  } else {
    fs.mkdirSync(destination);
    for (const [file, bytes] of payload) {
      assertDirectoryChain(destination);
      fs.writeFileSync(path.join(destination, file), bytes, { flag: 'wx' });
    }
    copied = true;
  }
  return {
    directory: destination,
    version: JSON.parse(payload.get('package.json').toString()).version,
    copied,
    sha256: Object.fromEntries(
      [...payload].map(([file, bytes]) => [
        file,
        crypto.createHash('sha256').update(bytes).digest('hex'),
      ]),
    ),
  };
}

module.exports = copyToProject;

if (require.main === module) {
  try {
    const [flag, project, ...extra] = process.argv.slice(2);
    assert(
      flag === '--project' && project && extra.length === 0,
      'Usage: node setup.cjs --project <existing project directory>',
    );
    console.log(JSON.stringify(copyToProject(project), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
