import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { loadOptionalPackage, OptionalPackageError } from '../../src/util/optionalPackage';

afterEach(() => vi.unstubAllGlobals());

it('validates the deployed peer before execution and preserves internal dependency errors', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'promptfoo-peer-'));
  try {
    vi.stubGlobal('__non_webpack_require__', createRequire(path.join(root, 'bundle.cjs')));
    const name = 'fixture-parser';
    const dir = path.join(root, 'node_modules', name);
    expect(() => loadOptionalPackage(name, '^1')).toThrow(OptionalPackageError);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '2.0.0' }));
    writeFileSync(path.join(dir, 'index.js'), "require('./missing-internal-file')");
    expect(() => loadOptionalPackage(name, '^1')).toThrow(/is not supported/);
    expect(() => loadOptionalPackage(name, '^2')).toThrow(/missing-internal-file/);
    writeFileSync(path.join(dir, 'sub.js'), 'module.exports = 42');
    expect(loadOptionalPackage(name, '^2', './sub.js')).toBe(42);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
