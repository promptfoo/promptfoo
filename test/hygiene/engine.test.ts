import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';
import { useTempDir } from '../util/utils';
import * as engine from './engine';

it('streams sorted tests past relative and absolute exclusions and disappearing paths', () => {
  const rootDir = useTempDir();
  const gone = path.join(rootDir, 'gone');
  const replaced = path.join(rootDir, 'replaced');
  mkdirSync(replaced);
  mkdirSync(gone);
  mkdirSync(path.join(rootDir, 'nested'));
  const files = ['nested/a.test.ts', 'nested/b.spec.ts', 'z.test.tsx'];
  const nestedFile = 'nested/skip.spec.ts';

  for (const file of [...files, 'missing.test.ts', 'omit.test.ts', nestedFile, 'helper.ts']) {
    writeFileSync(path.join(rootDir, file), 'badCall();');
  }
  const events: string[] = [];
  const summary = engine.scanHygieneFiles({
    rootDir,
    excludeFiles: [path.join(rootDir, 'omit.test.ts'), nestedFile],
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
      events.push(`read ${engine.toPosixRelativePath(rootDir, file)}`);
      return source;
    },
    scanFile({ file, sourceFile }) {
      events.push(`scan ${file}`);
      expect(sourceFile.body).toHaveLength(1);
    },
  });
  expect(events).toEqual(files.flatMap((file) => [`read ${file}`, `scan ${file}`]));
  const expected = { discoveredFiles: 6, excludedFiles: 2, missingFiles: 1, scannedFiles: 3 };
  expect(summary).toEqual(expected);
});

it('surfaces missing scan roots and permission failures inside the corpus', () => {
  const rootDir = useTempDir();
  const child = path.join(rootDir, 'child');
  expect(() => engine.discoverTestFiles(child)).toThrow('ENOENT');
  mkdirSync(child);
  writeFileSync(path.join(child, 'a.test.ts'), 'badCall();');
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  function unreadable(): never {
    throw denied;
  }
  expect(() =>
    engine.discoverTestFiles(rootDir, {
      readDirectory: (dir) =>
        dir === child ? unreadable() : readdirSync(dir, { withFileTypes: true }),
    }),
  ).toThrow(denied);
  expect(() =>
    engine.scanHygieneFiles({ rootDir, readFile: unreadable, scanFile: () => {} }),
  ).toThrow(denied);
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
  const files = engine.discoverTestFiles(root, { readDirectory });
  expect(files).toEqual([path.join(root, 'linked.test.ts')]);
});

it('formats a source location after a non-BMP character and CRLF with a concise snippet', () => {
  const source = '// 😀 café\r\n  badCall();';
  const file = engine.createHygieneFile({ file: 'nested\\fixture.test.ts', source });
  const diagnostic = (start: number, snippet?: string) =>
    engine.createDiagnostic(file, { start, snippet, ruleId: 'bad', message: 'avoid' });
  const actual = engine.formatDiagnostic(diagnostic(14));
  expect(actual).toBe('nested/fixture.test.ts:2:3 [bad] avoid: badCall();');
  expect(diagnostic(-1)).toMatchObject({ line: 1, column: 1, snippet: '// 😀 café' });
  const blank = engine.createHygieneFile({ file: 'a', source: '\nnext();' });
  const options = { start: 0, ruleId: 'x', message: 'msg' };
  expect(engine.formatDiagnostic(engine.createDiagnostic(blank, options))).toBe('a:1:1 [x] msg');
  expect(diagnostic(100)).toMatchObject({ line: 2, column: 13 });
  expect(diagnostic(14, ' badCall(\n   "x"\n ); ').snippet).toBe('badCall( "x" );');
  expect(diagnostic(14, 'x'.repeat(130)).snippet).toBe(`${'x'.repeat(117)}...`);
});

it('normalizes a Windows path relative to the scan root', () =>
  expect(engine.toPosixRelativePath('C:\\repo', 'C:\\repo\\tests\\x.spec.ts', path.win32)).toBe(
    'tests/x.spec.ts',
  ));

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
  expect(engine.sortDiagnostics(Object.freeze([...expected].reverse()))).toEqual(expected);
});
