import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readTestConfigs,
  readTestFiles,
  readTests,
  resolveTestsWatchPaths,
} from '../../src/util/testCaseReader';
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

  it('preserves directory patterns in relative test references', async () => {
    for (const name of ['a', 'b', '[ab]']) {
      const directory = path.join(base, 'sets', name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'cases-1.yaml'),
        `- vars:\n    doc: ${JSON.stringify(name)}\n`,
      );
    }
    const reference = 'sets/[ab]/cases-*.yaml';

    const loaded = await readTestConfigs(reference, base, {});
    expect(loaded.map((row) => row.vars?.doc).sort()).toEqual(['a', 'b']);
    expect(resolve(reference).sort()).toEqual([
      path.join(base, 'sets', 'a', 'cases-1.yaml'),
      path.join(base, 'sets', 'b', 'cases-1.yaml'),
    ]);
  });

  it('expands a --tests glob from a bracketed directory when the config is elsewhere', () => {
    // --tests uses its working directory for lookup, separately from the config directory
    // used for dependencies inside rows.
    const root = path.join(base, 'work [acme]');
    fs.mkdirSync(path.join(root, 'set-1'), { recursive: true });
    fs.mkdirSync(path.join(root, 'set-2'));
    fs.writeFileSync(path.join(root, 'set-1', 'cases.yaml'), '- description: case');
    fs.writeFileSync(path.join(root, 'set-2', 'cases.yaml'), '- description: case');
    // What the pattern matches when the brackets are taken for a set of characters.
    fs.mkdirSync(path.join(base, 'work a', 'set-1'), { recursive: true });
    fs.writeFileSync(path.join(base, 'work a', 'set-1', 'cases.yaml'), '- description: other');

    const watched = resolveTestsWatchPaths(
      path.join(root, 'set-*', 'cases.yaml') as TestSuiteConfig['tests'],
      root,
      path.join(base, 'nested'),
    );

    expect([...watched].sort()).toEqual([
      path.join(root, 'set-1', 'cases.yaml'),
      path.join(root, 'set-2', 'cases.yaml'),
    ]);
  });

  it('watches an existing literal var file instead of matching sibling filenames', () => {
    const literalPath = path.join(base, 'doc[12].txt');
    const matchedPath = path.join(base, 'doc1.txt');
    fs.writeFileSync(literalPath, 'literal');
    fs.writeFileSync(matchedPath, 'glob match');

    expect(resolve([{ vars: { doc: 'file://doc[12].txt' } }])).toEqual([literalPath]);
  });

  it('resolves inline file vars of a --tests file from the config directory', () => {
    // --tests is located from the working directory, but the vars in its rows are read
    // from the config directory, so that is the copy to watch.
    const configDirectory = path.join(base, 'nested');
    fs.writeFileSync(path.join(base, 'cli-tests.yaml'), '- vars:\n    doc: file://doc.txt\n');

    expect(
      resolveTestsWatchPaths('cli-tests.yaml' as TestSuiteConfig['tests'], base, configDirectory),
    ).toEqual([path.join(base, 'cli-tests.yaml'), path.join(configDirectory, 'doc.txt')]);
    expect(resolve('cli-tests.yaml' as TestSuiteConfig['tests'])).toEqual([
      path.join(base, 'cli-tests.yaml'),
      path.join(base, 'doc.txt'),
    ]);
  });

  it.each(['json', 'jsonl'])(
    'watches standalone --tests %s dependencies from the directory the loader uses',
    async (extension) => {
      const configDirectory = path.join(base, 'nested');
      const source = `cli-dependencies.${extension}`;
      const row = { vars: 'cli-vars.yaml', provider: 'file://cli-provider.js' };
      fs.writeFileSync(path.join(base, source), JSON.stringify(extension === 'json' ? [row] : row));
      fs.writeFileSync(path.join(base, 'cli-vars.yaml'), 'doc: wrong working-directory copy\n');
      fs.mkdirSync(configDirectory);
      fs.writeFileSync(path.join(configDirectory, 'cli-vars.yaml'), 'doc: config-directory copy\n');

      const [loaded] = await readTestConfigs(path.join(base, source), configDirectory, {});
      expect(loaded.vars).toEqual({ doc: 'config-directory copy' });
      expect(loaded.provider).toBe(`file://${path.join(configDirectory, 'cli-provider.js')}`);
      const watched = resolveTestsWatchPaths(source, base, configDirectory);
      expect(watched).toEqual(
        expect.arrayContaining([
          path.join(base, source),
          path.join(configDirectory, 'cli-vars.yaml'),
          path.join(configDirectory, 'cli-provider.js'),
        ]),
      );
      expect(watched).not.toContain(path.join(base, 'cli-vars.yaml'));
      expect(watched).not.toContain(path.join(base, 'cli-provider.js'));
    },
  );

  it('matches the bare-vars loader glob precedence when a literal sibling exists', async () => {
    fs.writeFileSync(path.join(base, 'vars[12].yaml'), 'doc: literal\n');
    fs.writeFileSync(path.join(base, 'vars1.yaml'), 'doc: glob match\n');

    expect(await readTestFiles('vars[12].yaml', base)).toEqual({ doc: 'glob match' });
    expect(resolve([{ vars: 'vars[12].yaml' }] as unknown as TestSuiteConfig['tests'])).toEqual([
      path.join(base, 'vars1.yaml'),
    ]);
  });

  it('looks up --tests workbook selectors in the working directory, not the config directory', async () => {
    const configDirectory = path.join(base, 'nested');
    fs.mkdirSync(configDirectory);
    const workbook = path.join(base, 'cases.xlsx');
    fs.copyFileSync(path.join(__dirname, '../fixtures/xlsx-xml-entities.xlsx'), workbook);

    // A sheet ending in .yaml must not fall through to the YAML glob loader.
    const reference = 'file://cases.xlsx#checks.yaml';
    for (const tests of [reference, [reference]]) {
      await expect(
        readTestConfigs(tests, configDirectory, {}, configDirectory, base),
      ).rejects.toThrow('Sheet "checks.yaml" not found');
      expect(resolveTestsWatchPaths(tests, base, configDirectory)).toEqual([workbook]);
    }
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
