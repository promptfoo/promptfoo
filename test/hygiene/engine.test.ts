import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';
import {
  createDiagnostic,
  createHygieneFile,
  discoverTestFiles,
  formatDiagnostic,
  scanHygieneFiles,
  sortDiagnostics,
  toPosixRelativePath,
} from './engine';

it('streams sorted tests past relative and absolute exclusions and disappearing paths', () => {
  const rootDir = createTempDir();
  onTestFinished(() => removeTempDir(rootDir));
  const gone = path.join(rootDir, 'gone');
  const replaced = path.join(rootDir, 'replaced');
  mkdirSync(replaced);
  mkdirSync(gone);
  mkdirSync(path.join(rootDir, 'nested'));
  const files = ['nested/a.test.ts', 'nested/b.spec.ts', 'z.test.tsx'];
  for (const file of [
    ...files,
    'missing.test.ts',
    'omit.test.ts',
    'nested/skip.spec.ts',
    'helper.ts',
  ]) {
    writeFileSync(path.join(rootDir, file), 'badCall();');
  }
  const events: string[] = [];
  const summary = scanHygieneFiles({
    rootDir,
    excludeFiles: [path.join(rootDir, 'omit.test.ts'), 'nested/skip.spec.ts'],
    readDirectory(dir) {
      const entries = readdirSync(dir, { withFileTypes: true });
      if (dir === rootDir) {
        rmSync(gone, { recursive: true });
        rmSync(replaced, { recursive: true });
        writeFileSync(replaced, '');
        rmSync(path.join(rootDir, 'missing.test.ts'));
      }
      return entries.sort((a, b) => b.name.localeCompare(a.name));
    },
    readFile(file) {
      const source = readFileSync(file, 'utf8');
      events.push(`read ${toPosixRelativePath(rootDir, file)}`);
      return source;
    },
    scanFile({ file, sourceFile }) {
      events.push(`scan ${file}`);
      expect(sourceFile.body).toHaveLength(1);
    },
  });
  expect(events).toEqual(files.flatMap((file) => [`read ${file}`, `scan ${file}`]));
  expect(summary).toEqual({
    discoveredFiles: 6,
    excludedFiles: 2,
    missingFiles: 1,
    scannedFiles: 3,
  });
});

it('surfaces missing scan roots and permission failures inside the corpus', () => {
  const rootDir = createTempDir();
  onTestFinished(() => removeTempDir(rootDir));
  const child = path.join(rootDir, 'child');
  expect(() => discoverTestFiles(child)).toThrow('ENOENT');
  mkdirSync(child);
  writeFileSync(path.join(child, 'a.test.ts'), 'badCall();');
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  function unreadable(): never {
    throw denied;
  }
  expect(() =>
    discoverTestFiles(rootDir, {
      readDirectory: (dir) =>
        dir === child ? unreadable() : readdirSync(dir, { withFileTypes: true }),
    }),
  ).toThrow(denied);
  expect(() => scanHygieneFiles({ rootDir, readFile: unreadable, scanFile: () => {} })).toThrow(
    denied,
  );
});

it('includes symlinked test files without following directory symlinks', () => {
  const root = path.resolve('fixture');
  const readDirectory = (dir: string) => {
    expect(dir).toBe(root);
    return ['linked.test.ts', 'linked-dir'].map((name) => ({
      name,
      isFile: () => false,
      isDirectory: () => false,
    }));
  };
  expect(discoverTestFiles(root, { readDirectory })).toEqual([path.join(root, 'linked.test.ts')]);
});

it('formats a source location after a non-BMP character and CRLF with a concise snippet', () => {
  const source = '// 😀 café\r\n  badCall();';
  const file = createHygieneFile({ file: 'nested\\fixture.test.ts', source });
  const diagnostic = (start: number, snippet?: string) =>
    createDiagnostic(file, { start, snippet, ruleId: 'bad', message: 'avoid' });
  expect(formatDiagnostic(diagnostic(14))).toBe(
    'nested/fixture.test.ts:2:3 [bad] avoid: badCall();',
  );
  expect(diagnostic(-1)).toMatchObject({ line: 1, column: 1, snippet: '// 😀 café' });
  const blank = createHygieneFile({ file: 'a', source: '\nnext();' });
  expect(formatDiagnostic(createDiagnostic(blank, { start: 0, ruleId: 'x', message: 'msg' }))).toBe(
    'a:1:1 [x] msg',
  );
  expect(diagnostic(100)).toMatchObject({ line: 2, column: 13 });
  expect(diagnostic(14, ' badCall(\n   "x"\n ); ').snippet).toBe('badCall( "x" );');
  expect(diagnostic(14, 'x'.repeat(130)).snippet).toBe(`${'x'.repeat(117)}...`);
});

it('normalizes a Windows path relative to the scan root', () => {
  expect(toPosixRelativePath('C:\\repo', 'C:\\repo\\tests\\x.spec.ts', path.win32)).toBe(
    'tests/x.spec.ts',
  );
});

it('orders diagnostics by source position then rule without mutating the scan', () => {
  const diagnostic = (file: string, line: number, column: number, ruleId = 'rule') => ({
    file,
    line,
    column,
    ruleId,
    message: '',
    snippet: '',
  });
  const expected = [
    diagnostic('a', 1, 8),
    diagnostic('a', 2, 4, 'a'),
    diagnostic('a', 2, 4, 'b'),
    diagnostic('a', 2, 5, 'a'),
    diagnostic('z', 1, 1),
  ];
  expect(sortDiagnostics(Object.freeze([...expected].reverse()))).toEqual(expected);
});
