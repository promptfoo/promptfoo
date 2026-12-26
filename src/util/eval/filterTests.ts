import logger from '../../logger';
import { ResultFailureReason } from '../../types/index';
import { deduplicateTestCases } from '../../util/comparison';
import { filterByRange } from '../../util/filterRange';
import { warnEmptyFilterRange } from '../../util/filterRangeWarn';
import { filterTestsByResults } from './filterTestsUtil';

import type { EvaluateResult, TestCase, TestSuite } from '../../types/index';

/**
 * Logs a warning when a filter returns no tests.
 * @param filterType - The CLI flag name (e.g., 'filter-failing')
 * @param pathOrId - The path or eval ID that was filtered
 * @param reason - Description of what the filter was looking for (e.g., 'no failures/errors')
 */
function logNoTestsWarning(filterType: string, pathOrId: string, reason: string): void {
  logger.warn(
    `--${filterType} returned no tests. The evaluation "${pathOrId}" may have ${reason}, ` +
      'or the test suite may have changed since the evaluation was run.',
  );
}

/**
 * Options for filtering test cases in a test suite.
 */
export interface FilterOptions {
  /** Path or ID to filter tests that resulted in errors */
  errorsOnly?: string;
  /** Path or ID to filter tests that did not pass (failed from assert or errors) */
  failing?: string;
  /** Path or ID to filter tests that failed assertions only (excludes errors) */
  failingOnly?: string;
  /** Number of tests to take from the beginning */
  firstN?: number | string;
  /** Metadata filters: comma-separated values use OR; separate filters use AND, even for the same key. */
  metadata?: string | string[];
  /** Regular expression pattern to filter tests by description */
  pattern?: string;
  /** Zero-based test index range in start:end format. End is exclusive. */
  range?: string;
  /** Number of random tests to sample */
  sample?: number | string;
  /** Seed used to make random sampling repeatable */
  sampleSeed?: number;
}

type Tests = NonNullable<TestSuite['tests']>;

/**
 * Splits a metadata filter value into its alternatives. Commas separate alternatives, and
 * `\,` stands for a comma inside one.
 *
 * Backslashes are only special in a run directly before a comma, where each pair stands for
 * one backslash: `a\\,b` is the alternatives `a\` and `b`, and `a\\\,b` is the single value
 * `a\,b`. Anywhere else they are literal, so paths such as `C:\dir` need no escaping.
 */
function splitMetadataFilterValue(value: string): string[] {
  const alternatives = [''];
  let index = 0;
  while (index < value.length) {
    let end = index;
    while (value[end] === '\\') {
      end++;
    }
    const backslashes = end - index;
    if (value[end] === ',') {
      alternatives[alternatives.length - 1] += '\\'.repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 === 1) {
        alternatives[alternatives.length - 1] += ',';
      } else {
        alternatives.push('');
      }
    } else {
      // Not before a comma: the backslashes and the character after them are literal.
      alternatives[alternatives.length - 1] += value.slice(index, end + 1);
    }
    index = end + 1;
  }
  return alternatives;
}

function createMetadataFilter(metadata: FilterOptions['metadata']) {
  if (!metadata) {
    return undefined;
  }
  const metadataFilters = Array.isArray(metadata) ? metadata : [metadata];

  // Validate all filters first
  const parsedFilters: Array<{ key: string; values: string[] }> = [];
  for (const filter of metadataFilters) {
    const [key, ...valueParts] = filter.split('=');
    const value = valueParts.join('='); // Rejoin in case value contains '='
    if (!key || value === '') {
      throw new Error('--filter-metadata must be specified in key=value format');
    }
    // Values within each filter use OR; separate filters use AND below.
    const values = splitMetadataFilterValue(value);
    if (values.includes('')) {
      throw new Error(`--filter-metadata has an empty value in "${filter}"`);
    }
    parsedFilters.push({ key, values });
  }

  logger.debug(
    `Filtering for metadata conditions (AND across filters, OR within each filter): ${metadataFilters.join('; ')}`,
  );

  return (test: TestCase) => {
    if (!test.metadata) {
      logger.debug(`Test has no metadata: ${test.description || 'unnamed test'}`);
      return false;
    }

    // Every filter must match, including separate filters for the same key.
    for (const { key, values } of parsedFilters) {
      if (!Object.prototype.hasOwnProperty.call(test.metadata, key)) {
        return false;
      }
      const testValue = test.metadata[key];
      const metadataValues = Array.isArray(testValue) ? testValue : [testValue];
      const matches = values.some((value) =>
        metadataValues.some((entry) => entry?.toString().includes(value)),
      );

      if (!matches) {
        logger.debug(
          `Test "${test.description || 'unnamed test'}" metadata doesn't match. Expected ${key} to include one of [${values.join(', ')}], got ${JSON.stringify(test.metadata)}`,
        );
        return false;
      }
    }

    return true;
  };
}

function parseCount(name: 'firstN' | 'sample', value: number | string) {
  const count = typeof value === 'number' ? value : Number.parseInt(value);
  if (Number.isNaN(count)) {
    throw new Error(`${name} must be a number, got: ${value}`);
  }
  return count;
}

function createSeededRandom(seed: number): () => number {
  const stringSeed = String(seed);
  let state = 2166136261;
  for (let i = 0; i < stringSeed.length; i++) {
    state = Math.imul(state ^ stringSeed.charCodeAt(i), 16777619);
  }

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function isError(result: EvaluateResult): boolean {
  return result.failureReason === ResultFailureReason.ERROR;
}

function isAssertionFailure(result: EvaluateResult): boolean {
  return !result.success && !isError(result);
}

/**
 * Applies multiple filters to a test suite based on the provided options.
 * Filters are applied in the following order:
 * 1. Metadata filter
 * 2. Failing tests filter
 * 3. Error tests filter
 * 4. Pattern filter
 * 5. Range filter
 * 6. First N filter
 * 7. Random sample filter
 *
 * @param testSuite - The test suite containing all tests
 * @param options - Configuration options for filtering
 * @returns A filtered array of tests that match all the specified criteria
 * @throws {Error} If metadata filter format is invalid or if numeric filters contain non-numeric values
 */
export async function filterTests(testSuite: TestSuite, options: FilterOptions): Promise<Tests> {
  let tests = testSuite.tests || [];

  logger.debug(`Starting filterTests with options: ${JSON.stringify(options)}`);
  logger.debug(`Initial test count: ${tests.length}`);

  if (Object.keys(options).length === 0) {
    logger.debug('No filter options provided, returning all tests');
    return tests;
  }

  const metadataFilter = createMetadataFilter(options.metadata);
  if (metadataFilter) {
    logger.debug(`Before metadata filter: ${tests.length} tests`);
    tests = tests.filter(metadataFilter);
    logger.debug(`After metadata filter: ${tests.length} tests remain`);
  }

  const resultFilterTestSuite = metadataFilter ? { ...testSuite, tests } : testSuite;
  const byResult = async (pathOrId: string, matches: (result: EvaluateResult) => boolean) =>
    filterTestsByResults(resultFilterTestSuite, pathOrId, matches, metadataFilter);

  // The two sources may differ. Keep failures first when deduplicating their union.
  if (options.failingOnly && options.errorsOnly) {
    logger.debug(
      'Using both --filter-failing-only and --filter-errors-only together (equivalent to --filter-failing)',
    );
    const failingOnlyTests = await byResult(options.failingOnly, isAssertionFailure);
    const errorTests = await byResult(options.errorsOnly, isError);
    tests = deduplicateTestCases([...failingOnlyTests, ...errorTests]);

    logger.debug(
      `Combined failingOnly (${failingOnlyTests.length}) and errors (${errorTests.length}) filters: ${tests.length} unique tests`,
    );
    if (tests.length === 0) {
      logger.warn(
        'Combined --filter-failing-only and --filter-errors-only returned no tests. ' +
          'The specified evaluations may have no failures or errors, or the test suite may have changed.',
      );
    }
  } else if (options.failing) {
    tests = await byResult(options.failing, (result) => !result.success);
    if (tests.length === 0) {
      logNoTestsWarning('filter-failing', options.failing, 'no failures/errors');
    }
  } else if (options.failingOnly) {
    tests = await byResult(options.failingOnly, isAssertionFailure);
    if (tests.length === 0) {
      logNoTestsWarning(
        'filter-failing-only',
        options.failingOnly,
        'no assertion failures (only errors)',
      );
    }
  } else if (options.errorsOnly) {
    tests = await byResult(options.errorsOnly, isError);
    if (tests.length === 0) {
      logNoTestsWarning('filter-errors-only', options.errorsOnly, 'no errors');
    }
  }

  if (options.pattern) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(options.pattern);
    } catch (e) {
      throw new Error(
        `Invalid regex pattern "${options.pattern}": ${e instanceof Error ? e.message : 'Unknown error'}`,
      );
    }
    tests = tests.filter((test) => test.description && pattern.test(test.description));
  }

  if (options.range !== undefined) {
    tests = filterByRange(tests, options.range, warnEmptyFilterRange);
  }

  if (options.firstN !== undefined) {
    tests = tests.slice(0, parseCount('firstN', options.firstN));
  }

  if (options.sample !== undefined) {
    const count = parseCount('sample', options.sample);

    // Fisher-Yates shuffle and take first n elements
    const random =
      options.sampleSeed === undefined ? Math.random : createSeededRandom(options.sampleSeed);
    const shuffled = [...tests];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    tests = shuffled.slice(0, count);
  }

  return tests;
}

// Scenario tests are already filtered in the saved config or when loading retry -c.
// Restore plain test selection before the evaluator assigns indices to both groups.
export async function restoreTestPattern(testSuite: TestSuite, pattern?: string) {
  if (pattern === undefined) {
    return;
  }
  if (typeof pattern !== 'string' || !pattern) {
    throw new Error('Invalid stored --filter-pattern');
  }
  testSuite.tests = await filterTests(testSuite, { pattern });
  if (!testSuite.tests.length) {
    // An implicit test could otherwise take the place of a missing error row.
    testSuite.scenarios ??= [];
  }
}
