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

  it('uses the declaring directory for nested values and the config directory for alternatives', async () => {
    fs.mkdirSync(path.join(base, 'nested'));
    const source = 'nested/source.json';
    const vars = {
      report: { path: 'file://report.txt' },
      legacy: 'file://vars.csv',
      choices: ['file://gen.py'],
    };
    fs.writeFileSync(path.join(base, source), JSON.stringify([{ vars }]));
    const dependencies = ['nested/report.txt', 'vars.csv', 'gen.py'].map((name) =>
      path.join(base, name),
    );
    const rows = await readTests(source, base);
    expect(resolve(source).sort()).toEqual([...dependencies, path.join(base, source)].sort());
    expect(resolve({ path: source }).sort()).toEqual(resolve(source).sort());
    expect(resolve(rows).sort()).toEqual(dependencies.sort());
  });

  it('watches authored nested dependencies and ignores loaded, generated, runtime and remote data', () => {
    const data = { path: 'file://output.json' };
    const row = {
      vars: {
        input: [{ file: 'file://vars.csv' }],
        generated: data,
        loaded: data,
        sessionId: data,
        history: { _conversation: [data] },
        exported: { inputVars: { doc: data }, __promptfoo: { varsFileKeys: ['doc'] } },
        dataset: { vars: { doc: data }, metadata: { __promptfoo: { remote: true } } },
      },
      metadata: { __promptfoo: { literalVars: ['generated'], varsFileKeys: ['loaded'] } },
    };
    const remote = { vars: { output: data }, metadata: { __promptfoo: { remote: true } } };
    expect(resolve([row, remote])).toEqual([path.join(base, 'vars.csv')]);
    fs.writeFileSync(path.join(base, 'rows.yaml'), JSON.stringify([row, remote]));
    expect(resolve('rows.yaml').sort()).toEqual([
      path.join(base, 'rows.yaml'),
      path.join(base, 'vars.csv'),
    ]);
  });

  it('watches a shared object even if the first occurrence was protected', () => {
    const shared = { doc: 'file://vars.csv' };
    const exported = { inputVars: shared, __promptfoo: { literalVars: ['doc'] } };
    expect(resolve([{ vars: { exported, shared } }])).toEqual([path.join(base, 'vars.csv')]);
  });

  it('watches imported inputs without following references in their contents', () => {
    fs.mkdirSync(path.join(base, 'inputs'));
    fs.writeFileSync(path.join(base, 'rows.yaml'), 'vars: inputs/vars.yaml');
    fs.writeFileSync(path.join(base, 'inputs/vars.yaml'), 'doc: { data: file://payload.json }');
    fs.writeFileSync(path.join(base, 'inputs/payload.json'), '{"file":"file://output.json"}');
    expect(resolve('rows.yaml').sort()).toEqual(
      ['inputs/payload.json', 'inputs/vars.yaml', 'rows.yaml'].map((name) => path.join(base, name)),
    );
  });

  it('does not enumerate binary data while watching nested variables', () => {
    const bytes = new Uint8Array(2);
    Object.defineProperty(bytes, 'source', { enumerable: true, value: 'file://ignored.txt' });
    expect(resolve([{ vars: { doc: { bytes } } }])).toEqual([]);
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
