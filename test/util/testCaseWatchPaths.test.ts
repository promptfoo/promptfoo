import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTests, resolveTestsWatchPaths } from '../../src/util/testCaseReader';
import { createTempDir, removeTempDir } from './utils';

import type { TestSuiteConfig } from '../../src/types/index';

describe('resolveTestsWatchPaths', () => {
  let base: string;
  beforeEach(() => {
    base = createTempDir();
  });
  afterEach(() => removeTempDir(base));

  const resolve = (tests: TestSuiteConfig['tests']) => resolveTestsWatchPaths(tests, base);

  it.each(['json', 'jsonl'])('watches references inside a BOM-prefixed %s file', (ext) => {
    const file = path.join(base, 'cases.' + ext);
    const row = { vars: { data: 'file://vars.csv' } };
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify(ext === 'json' ? [row] : row));
    expect(resolve(file)).toContain(path.join(base, 'vars.csv'));
  });

  it('reads and watches the same workbook when its directory and filename contain a hash', async () => {
    const directory = path.join(base, 'C# fixtures');
    fs.mkdirSync(directory);
    const workbook = path.join(directory, 'cases#2.XLSX');
    fs.copyFileSync(path.join(__dirname, '../fixtures/xlsx-xml-entities.xlsx'), workbook);

    const reference = 'file://C# fixtures/cases#2.XLSX#Sheet1';
    expect(await readTests([reference], base)).toMatchObject([
      { vars: { 'q&a': 'Does AT&T <b> work?' } },
    ]);
    expect(resolve(reference)).toEqual([workbook]);
    await expect(readTests([reference + '#missing'], base)).rejects.toThrow(
      'Sheet "Sheet1#missing" not found',
    );
  });

  it('watches the literal test source when a second filename matches its bracket pattern', async () => {
    const literal = path.join(base, 'suite[12].yaml');
    fs.writeFileSync(literal, '- vars: { input: literal }');
    fs.writeFileSync(path.join(base, 'suite1.yaml'), '- vars: { input: other }');
    const reference = 'file://suite[12].yaml';

    expect(await readTests(reference, base)).toMatchObject([{ vars: { input: 'literal' } }]);
    expect(resolve(reference)).toEqual([literal]);
    expect(resolve([reference])).toEqual([literal]);
    expect(resolve({ path: reference })).toEqual([literal]);
  });

  it('watches a singleton class match when the literal YAML file is missing', async () => {
    const match = path.join(base, 'suite1.yaml');
    fs.writeFileSync(match, '- vars: { input: matched }');
    const reference = 'file://suite[1].yaml';

    expect(await readTests(reference, base)).toMatchObject([{ vars: { input: 'matched' } }]);
    expect(resolve(reference)).toEqual([match]);
    expect(resolve([reference])).toEqual([match]);
  });

  it('watches the glob match until a literal workbook takes precedence over a YAML selector', async () => {
    const reference = 'file://book[12].xlsx#Sheet1.yaml';
    const literal = path.join(base, 'book[12].xlsx');
    const match = path.join(base, 'book1.xlsx');
    const fixture = path.join(__dirname, '../fixtures/xlsx-xml-entities.xlsx');
    fs.copyFileSync(fixture, match);
    fs.writeFileSync(match + '#Sheet1.yaml', '');

    await expect(readTests(reference, base)).rejects.toThrow('Sheet "Sheet1.yaml" not found');
    expect(resolve(reference)).toEqual([match]);

    fs.copyFileSync(fixture, literal);
    for (const source of [reference, [reference], { path: reference }]) {
      await expect(readTests(source, base)).rejects.toThrow('Sheet "Sheet1.yaml" not found');
      expect(resolve(source)).toEqual([literal]);
    }
  });

  it('watches the glob match that a raw vars reference actually loads', async () => {
    const dir = path.join(base, 'suite[blue]');
    fs.mkdirSync(dir);
    const matched = path.join(dir, 'vars1.yaml');
    fs.writeFileSync(matched, 'input: matched');
    fs.writeFileSync(path.join(dir, 'vars[1].yaml'), 'input: literal');
    const source = path.join(dir, 'vars-source.yaml');
    fs.writeFileSync(source, '- vars: vars[1].yaml');

    expect(await readTests(source, dir)).toMatchObject([{ vars: { input: 'matched' } }]);
    expect(resolveTestsWatchPaths(source, dir)).toEqual([source, matched]);
  });

  it('watches the files matched by POSIX punctuation and printable classes', () => {
    fs.mkdirSync(path.join(base, 'fixtures'));
    const symbol = path.join(base, 'fixtures/case-€.yaml');
    const letter = path.join(base, 'fixtures/case-a.yaml');
    fs.writeFileSync(symbol, '[]');
    fs.writeFileSync(letter, '[]');

    expect(resolve('file://fixtures/case-[[:punct:]].yaml')).toEqual([symbol]);
    expect(resolve('file://fixtures/case-[[:print:]].yaml').sort()).toEqual([letter, symbol]);
  });

  it('watches concrete glob matches under a bracketed root, excluding parent directories and output files', () => {
    const suite = path.join(base, 'suite[blue]');
    fs.mkdirSync(path.join(suite, 'tests'), { recursive: true });
    const first = path.join(suite, 'a.yaml');
    const second = path.join(suite, 'tests/b.yaml');
    fs.writeFileSync(first, '');
    fs.writeFileSync(second, '');
    fs.writeFileSync(path.join(suite, 'output.csv'), '');
    expect(resolveTestsWatchPaths('file://**/*.yaml', suite).sort()).toEqual([first, second]);
    expect(resolveTestsWatchPaths('file://*.yaml', suite)).toEqual([first]);
    expect(resolveTestsWatchPaths('file://tests/*.yaml', suite)).toEqual([second]);
  });

  it('watches literal names when paths are missing or glob syntax matches nothing', () => {
    fs.writeFileSync(path.join(base, 'report[ab].csv'), '');
    expect(resolve('file://report[ab].csv')).toEqual([path.join(base, 'report[ab].csv')]);
    expect(resolve('file://missing.yaml')).toEqual([path.join(base, 'missing.yaml')]);
  });

  it('strips selectors from scripts and spreadsheets only', () => {
    expect(
      resolve([
        'file://gen.py:make',
        'book.xlsx#Sheet',
        'cases.yaml#frag',
        { vars: { body: 'file://fixtures/a:b.txt' } },
      ]).sort(),
    ).toEqual([
      path.join(base, 'book.xlsx'),
      path.join(base, 'cases.yaml#frag'),
      path.join(base, 'fixtures/a:b.txt'),
      path.join(base, 'gen.py'),
    ]);
  });

  it('collects dependencies of a generator even with a cyclic config', () => {
    const config: Record<string, unknown> = { nested: ['file://dataset.yaml'] };
    config.self = config;
    expect(resolve({ path: 'file://gen.py:make', config }).sort()).toEqual([
      path.join(base, 'dataset.yaml'),
      path.join(base, 'gen.py'),
    ]);
  });

  it('combines and deduplicates files from mixed entries, ignoring literal vars and remote sources', () => {
    const inputs = [
      'file://cases.yaml',
      { path: 'file://gen.py:make', config: { data: 'file://cases.yaml' } },
      { vars: { data: 'file://vars.csv', inline: 'literal' } },
      'https://docs.google.com/spreadsheets/d/abc',
      'az://container/tests.csv',
    ];
    expect(resolve(inputs).sort()).toEqual([
      path.join(base, 'cases.yaml'),
      path.join(base, 'gen.py'),
      path.join(base, 'vars.csv'),
    ]);
    expect(resolve(undefined)).toEqual([]);
  });

  it('expands bare vars globs and includes each file in a vars list', () => {
    fs.writeFileSync(path.join(base, 'matched.yaml'), '');
    const rows = [{ vars: '*.yaml' }, { vars: ['one.json', 'two.json'] }];
    expect(resolve(rows as unknown as TestSuiteConfig['tests']).sort()).toEqual([
      path.join(base, 'matched.yaml'),
      path.join(base, 'one.json'),
      path.join(base, 'two.json'),
    ]);
  });

  it('still watches a malformed file so edits can fix it', () => {
    const broken = path.join(base, 'broken.yaml');
    fs.writeFileSync(broken, 'this: [unclosed\n');
    expect(resolve('file://broken.yaml')).toEqual([broken]);
  });
});
