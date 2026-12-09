import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { formatVarsForDisplay, generateVarCombinations } from '../../src/evaluator';
import { removeTempDir } from '../util/utils';

it('expands string alternatives while preserving nested arrays as one variable', () => {
  const options = [
    ['a', 'b'],
    ['c', 'd'],
  ];
  expect(generateVarCombinations({ name: ['Ada', 'Bo'], options })).toEqual([
    { name: 'Ada', options },
    { name: 'Bo', options },
  ]);
  expect(generateVarCombinations({})).toEqual([{}]);
});

it('expands relative file globs under the config directory and reports unmatched patterns', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'promptfoo-glob-'));
  const base = cliState.basePath;
  try {
    cliState.basePath = dir;
    await Promise.all(
      ['a.txt', 'b.txt', 'other.md'].map((name) => writeFile(path.join(dir, name), name)),
    );
    const inputs = generateVarCombinations({ topic: 'books', report: 'file://*.txt' });
    expect(inputs).toHaveLength(2);
    expect(inputs).toEqual(
      expect.arrayContaining([
        { topic: 'books', report: 'file://a.txt' },
        { topic: 'books', report: 'file://b.txt' },
      ]),
    );
    expect(() => generateVarCombinations({ report: 'file://*.missing' })).toThrow(
      'No files found for variable report at path *.missing',
    );
  } finally {
    cliState.basePath = base;
    removeTempDir(dir);
  }
});

it('formats a single-line variable preview with per-value and total limits', () => {
  const vars = {
    topic: 'red\nblue',
    n: 4,
    flag: false,
    values: [1, 2],
    text: 'x'.repeat(101),
    last: 'visible',
  };
  expect(formatVarsForDisplay(vars, 200)).toBe(
    `topic=red blue n=4 flag=false values=1,2 text=${'x'.repeat(100)} last=visible`,
  );
  expect(formatVarsForDisplay(vars, 17)).toBe('topic=red blue n=');
});

it('handles absent and unprintable variables while formatting progress', () => {
  expect(formatVarsForDisplay(undefined, 50)).toBe('');
  expect(formatVarsForDisplay({ bad: Object.create(null) }, 50)).toBe('[vars unavailable]');
});

it('keeps a literal file-prefixed prompt while expanding ordinary variables', () => {
  expect(
    generateVarCombinations({ prompt: 'file://missing', version: ['a', 'b'] }, ['prompt']),
  ).toEqual([
    { prompt: 'file://missing', version: 'a' },
    { prompt: 'file://missing', version: 'b' },
  ]);
});
