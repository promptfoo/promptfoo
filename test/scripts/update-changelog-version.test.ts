import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

const packageJson = '{"version":"2.1.0"}';
const unreleased = '# Changelog\n\n## [Unreleased]';
const previous = '## [2.0.0] - 2026-01-01\n\n### Fixed\n\n- Previous fix\n';
const entries = '### Deprecated\n\n- Retire v1\n\n### Security\n\n- Limit access';
const pending = `${unreleased}\n\n\n${entries}\n\n\n${previous}`;
const emptySection = `${unreleased}

### Added

### Changed

### Deprecated

### Removed

### Fixed

### Security

### Dependencies

### Documentation

### Tests`;

function release(pkg: string | null, text: string | null) {
  const root = createTempDir();
  onTestFinished(() => removeTempDir(root));
  const script = 'scripts/update-changelog-version.cjs';
  const changelog = path.join(root, 'CHANGELOG.md');
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.resolve(__dirname, '../..', script), path.join(root, script));
  if (pkg !== null) {
    fs.writeFileSync(path.join(root, 'package.json'), pkg);
  }
  if (text !== null) {
    fs.writeFileSync(changelog, text);
  }
  const { status, stderr } = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  return {
    status,
    stderr,
    text: fs.existsSync(changelog) ? fs.readFileSync(changelog, 'utf8') : null,
  };
}

it('rolls pending entries into the package version and leaves a fresh template above the history', () => {
  const result = release(packageJson, pending);
  expect(result.status, result.stderr).toBe(0);
  expect(result.text?.replace(/2\.1\.0\] - \d{4}-\d{2}-\d{2}/, '2.1.0] - DATE')).toBe(
    `${emptySection}\n\n## [2.1.0] - DATE\n\n${entries}\n\n${previous}`,
  );
});

it.each([
  ['missing manifest', null, pending, 'Failed to read package.json'],
  ['invalid manifest', '{', pending, 'Failed to read package.json'],
  ['missing version', '{}', pending, 'No version found'],
  ['missing changelog', packageJson, null, 'Failed to read CHANGELOG.md'],
  ['missing Unreleased heading', packageJson, previous, 'Could not find Unreleased section'],
  [
    'missing history boundary',
    packageJson,
    `${unreleased}\n\n${entries}`,
    'Could not find Unreleased section',
  ],
  [
    'empty template',
    packageJson,
    `${emptySection}\n\n${previous}`,
    'No entries in Unreleased section',
  ],
] as const)('rejects %s without writing a release', (_reason, pkg, changelog, diagnostic) => {
  const result = release(pkg, changelog);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
  expect(result.text).toBe(changelog);
});
