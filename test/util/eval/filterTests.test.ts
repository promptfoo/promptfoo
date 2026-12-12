import { describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../../src/logger';
import { filterTests } from '../../../src/util/eval/filterTests';

const first = { description: 'one' };
const second = { description: 'two' };
const third = { description: 'three' };
const suite = { prompts: [], providers: [], tests: [first, second, third] };

it('keeps the configured order by default and handles an absent tests list', async () => {
  expect(await filterTests(suite, {})).toEqual([first, second, third]);
  expect(await filterTests({ prompts: [], providers: [] }, {})).toEqual([]);
});

describe('metadata filters', () => {
  it('matches only an own constructor key', async () => {
    const selected = { metadata: { constructor: 'ObjectWorks' } };
    const tests = [{ metadata: { team: 'qa' } }, selected, { metadata: { constructor: 'Acme' } }];
    expect(await filterTests({ ...suite, tests }, { metadataAny: 'constructor=Object' })).toEqual([
      selected,
    ]);
    expect(await filterTests({ ...suite, tests }, { metadata: 'constructor=Object' })).toEqual([
      selected,
    ]);
  });

  it('combines required conditions with alternatives across keys and respects default overrides', async () => {
    const both = { metadata: { env: 'prod', priority: 'high' } };
    const one = { metadata: { priority: 'high' } };
    const tests = [both, one, { metadata: { env: 'prod', kind: 'other' } }, first];
    const config = { ...suite, tests, defaultTest: { metadata: { kind: 'unit' } } };
    expect(
      await filterTests(config, {
        metadata: 'kind=unit',
        metadataAny: ['env=prod', 'priority=high'],
      }),
    ).toEqual([both, one]);
    await expect(filterTests(config, { metadataAny: 'env=' })).rejects.toThrow(
      '--filter-metadata-any',
    );
  });

  it('matches alternatives within each filter and requires every filter', async () => {
    const selected = { metadata: { env: 'prod', priority: 'low', type: 'unit' } };
    const other = { metadata: { env: 'dev', priority: 'high', type: 'unit' } };
    const tests = [
      selected,
      other,
      { metadata: { env: 'prod', priority: 'low', type: 'integration' } },
      { metadata: { env: 'staging', priority: 'low', type: 'unit' } },
      { metadata: { env: 'prod', priority: 'medium', type: 'unit' } },
      { metadata: { env: 'prod', type: 'unit' } },
      {},
    ];
    const metadata = ['type=unit', 'env=dev,prod', 'priority=high,low'];
    expect(await filterTests({ ...suite, tests }, { metadata })).toEqual([selected, other]);
  });

  it('intersects repeated filters for the same key', async () => {
    const prod = { metadata: { env: 'prod' } };
    const tests = [{ metadata: { env: 'dev' } }, prod, { metadata: { env: 'staging' } }];
    const metadata = ['env=dev,prod', 'env=prod,staging'];
    expect(await filterTests({ ...suite, tests }, { metadata })).toEqual([prod]);
  });

  it('matches substrings within individual array members', async () => {
    const beta = { metadata: { tags: ['alpha', 'beta-test'] } };
    const pair = { metadata: { tags: ['gamma,delta'] } };
    const tests = [
      beta,
      pair,
      { metadata: { tags: ['gamma', 'delta'] } },
      { metadata: { tags: [] } },
    ];
    expect(await filterTests({ ...suite, tests }, { metadata: 'tags=beta,gamma\\,delta' })).toEqual(
      [beta, pair],
    );
  });

  it.each(['missing-equals', 'key=', '=value'])(
    'identifies malformed metadata syntax %s after a valid flag',
    async (invalid) => {
      await expect(filterTests(suite, { metadata: ['type=unit', invalid] })).rejects.toThrow(
        '--filter-metadata must be specified in key=value format',
      );
    },
  );

  // Before a comma, backslash pairs represent literal backslashes and an odd final backslash
  // escapes the comma. Backslashes elsewhere are literal, including in UNC paths (#11397).
  it.each([
    { filter: 'id=0,3', values: [0, 3, 10, 2], expected: [0, 3, 10] },
    { filter: 'id=false,true', values: [false, true, 0], expected: [false, true] },
    { filter: 'id=a=1,b=2', values: ['a=1', 'b=2', 'a=2'], expected: ['a=1', 'b=2'] },
    {
      filter: 'id=dev, prod',
      values: ['dev', 'prod', ' prod', 'dev, prod'],
      expected: ['dev', ' prod', 'dev, prod'],
    },
    { filter: 'id=\\,', values: ['a,b', 'a', 'b'], expected: ['a,b'] },
    {
      filter: 'id=a\\,b,peace',
      values: ['b', 'a,b', 'world peace'],
      expected: ['a,b', 'world peace'],
    },
    {
      filter: 'id=C:\\dir,\\\\server',
      values: ['C:\\dir', '\\server', '\\\\server\\share'],
      expected: ['C:\\dir', '\\\\server\\share'],
    },
    { filter: 'id=D:\\\\,peace', values: ['D:', 'D:\\', 'peace'], expected: ['D:\\', 'peace'] },
    { filter: 'id=x\\\\\\,y', values: ['x\\,y', 'y', 'x,y'], expected: ['x\\,y'] },
  ])('preserves literal metadata values for $filter', async ({ filter, values, expected }) => {
    const tests = values.map((id) => ({ metadata: { id } }));
    const result = await filterTests({ ...suite, tests }, { metadata: filter });
    expect(result.map((test) => test.metadata?.id)).toEqual(expected);
  });

  it.each(['env=,dev', 'env=dev,', 'env=dev,,prod', 'env=,', 'env=D:\\\\,'])(
    'rejects an empty alternative in %s even without tests',
    async (metadata) => {
      await expect(filterTests({ ...suite, tests: [] }, { metadata })).rejects.toThrow(
        '--filter-metadata has an empty value in "' + metadata + '"',
      );
    },
  );
});

it('selects named matches, then applies the range before the count', async () => {
  const tests = [first, {}, second, third, { description: 'ten' }];
  const options = { pattern: '^t(w|h|e)|^undefined$', range: '1:3', firstN: '1' };
  expect(await filterTests({ ...suite, tests }, options)).toEqual([third]);
});

it('identifies an invalid description pattern', async () => {
  await expect(filterTests(suite, { pattern: '[invalid' })).rejects.toThrow(
    'Invalid regex pattern "[invalid"',
  );
});

describe('range filter', () => {
  it.each([
    ['\u00a0001 \t: 2\u2028', [second]],
    ['  : 0002  ', [first, second]],
    ['  01 : \t ', [second, third]],
    ['1:9007199254740991', [second, third]],
  ] as const)('selects the zero-based, end-exclusive range %s', async (range, expected) => {
    expect(await filterTests(suite, { range })).toEqual(expected);
  });

  it.each(['1', '1 0:2', '0:1e3', '0:\u0662', ': \t', '1:2:3', '-1:5', '0:-3'])(
    'rejects malformed bounds %s',
    async (range) => {
      await expect(filterTests(suite, { range })).rejects.toThrow(/--filter-range/);
    },
  );

  it('rejects a whitespace-heavy invalid range', async () => {
    const spaces = '\t'.repeat(10_000);
    await expect(filterTests(suite, { range: spaces + ':' + spaces + 'x' })).rejects.toThrow(
      /--filter-range must be specified in start:end format/,
    );
  });

  it('reports reversed bounds', async () => {
    await expect(filterTests(suite, { range: '3:1' })).rejects.toThrow(
      '--filter-range start must be less than or equal to end, got: 3:1',
    );
  });

  it('warns when a range excludes every configured test', async () => {
    const warn = vi.spyOn(logger, 'warn');
    onTestFinished(() => warn.mockRestore());
    expect(await filterTests(suite, { range: '100:200' })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('--filter-range 100:200 selected 0 tests'),
    );
  });
});

describe('count filters', () => {
  it.each(['sample', 'firstN'] as const)(
    'distinguishes omitted, zero and invalid %s',
    async (option) => {
      expect(await filterTests(suite, { [option]: undefined })).toEqual([first, second, third]);
      expect(await filterTests({ ...suite, tests: [...suite.tests] }, { [option]: 0 })).toEqual([]);
      for (const value of ['invalid', Number.NaN]) {
        await expect(filterTests(suite, { [option]: value })).rejects.toThrow(
          option + ' must be a number, got: ' + value,
        );
      }
    },
  );

  it('samples distinct cases without shuffling the original configuration', async () => {
    const tests = [first, second, third];
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    onTestFinished(() => random.mockRestore());
    const result = await filterTests({ ...suite, tests }, { sample: '2' });
    expect(result).toHaveLength(2);
    expect(result[0]).not.toEqual(result[1]);
    expect(tests).toEqual([first, second, third]);
    expect(tests).toEqual(expect.arrayContaining(result));
  });

  it('reproduces a sample with seed zero across changes to unseeded randomness', async () => {
    const tests = Array.from({ length: 10 }, (_, id) => ({ vars: { id } }));
    const sample = (sampleSeed: number) =>
      filterTests({ ...suite, tests }, { sample: 5, sampleSeed });
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    onTestFinished(() => random.mockRestore());
    const original = await sample(0);
    expect(original).toHaveLength(5);
    random.mockReturnValue(0.99);
    expect(await sample(0)).toEqual(original);
    expect(await sample(42)).not.toEqual(original);
  });
});

it('skips nulls while matching literal null and falsy metadata', async () => {
  const tests = [null, [null], 'null', 0, [null, 0], [null, false], true].map((id) => ({
    metadata: { id },
  }));
  expect(await filterTests({ ...suite, tests }, { metadata: ['id=null'] })).toEqual([tests[2]]);
  expect(await filterTests({ ...suite, tests }, { metadata: ['id=0,false'] })).toEqual(
    tests.slice(3, 6),
  );
});
