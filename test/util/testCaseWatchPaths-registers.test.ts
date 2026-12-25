import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestsWatchPaths } from '../../src/util/testCaseReader';

import type { TestSuiteConfig } from '../../src/types/index';

/**
 * These cover the paths watch mode needs to observe. The watcher previously duplicated
 * the loader's resolution rules and drifted from them, so each case here pins one rule
 * that the loader already applies in readTests()/loadTestsFromGlob().
 */
describe('resolveTestsWatchPaths', () => {
  let base: string;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-watch-'));
    fs.mkdirSync(path.join(base, 'tests'));
    fs.mkdirSync(path.join(base, 'nested'));
    fs.mkdirSync(path.join(base, 'fixtures'));
    for (const rel of [
      'cases.yaml',
      'tests/a.yaml',
      'tests/b.yaml',
      'gen.py',
      'dataset.yaml',
      'vars.csv',
      'book.xlsx',
      'fixtures/a:b.txt',
    ]) {
      fs.writeFileSync(path.join(base, rel), '');
    }
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  const resolve = (tests: TestSuiteConfig['tests']) => resolveTestsWatchPaths(tests, base);

  it('uses the declaring directory for nested vars and the config directory for top-level vars', () => {
    const source = 'nested/source.json';
    fs.writeFileSync(
      path.join(base, source),
      JSON.stringify([
        {
          vars: {
            report: { path: 'file://report.txt' },
            legacy: 'file://vars.csv',
            choices: ['file://gen.py'],
          },
        },
      ]),
    );
    expect(resolve(source as TestSuiteConfig['tests'])).toEqual(
      expect.arrayContaining([
        path.join(base, 'nested/report.txt'),
        path.join(base, 'vars.csv'),
        path.join(base, 'gen.py'),
      ]),
    );
  });

  it('watches references in inline object and array vars', () => {
    expect(resolve([{ vars: { payload: [{ file: 'file://vars.csv' }] } }])).toContain(
      path.join(base, 'vars.csv'),
    );
  });
});
