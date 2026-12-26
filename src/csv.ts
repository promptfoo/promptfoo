// Helpers for parsing CSV eval files, shared by frontend and backend. Cannot import native modules.
import logger from './logger';
import { BaseAssertionTypesSchema } from './types/index';
import { isJavascriptFile } from './util/fileExtensions';
import invariant from './util/invariant';
import { parseCommaSeparatedValues } from './validation/parseCommaSeparatedValues';

import type { Assertion, AssertionType, BaseAssertionTypes, CsvRow, TestCase } from './types/index';

function defaultThreshold(type: BaseAssertionTypes): number | undefined {
  switch (type) {
    case 'similar':
      return 0.8;
    case 'answer-relevance':
    case 'classifier':
    case 'context-faithfulness':
    case 'context-recall':
    case 'context-relevance':
    case 'cost':
    case 'latency':
    case 'perplexity-score':
    case 'perplexity':
    case 'rouge-l':
    case 'rouge-n':
    case 'rouge-s':
    case 'starts-with':
      return 0.75;
    default:
      // Leave other defaults to the assertion handler.
      return undefined;
  }
}

let _assertionRegex: RegExp | null = null;
function getAssertionRegex(): RegExp {
  if (!_assertionRegex) {
    // Longer names must be tried first. `similar` is a prefix of `similar:cosine`,
    // `similar:dot`, and `similar:euclidean`, and the value is also introduced by `:`.
    // Left-to-right alternation would accept the shorter type and swallow the metric.
    const assertionTypesRegex = [...BaseAssertionTypesSchema.options]
      .sort((a, b) => b.length - a.length)
      .join('|');
    _assertionRegex = new RegExp(
      `^(not-)?(${assertionTypesRegex})(?:\\((\\d+(?:\\.\\d+)?)\\))?(?::([\\s\\S]*))?$`,
    );
  }
  return _assertionRegex;
}

/**
 * Parse a CSV cell into a finite number, returning `undefined` when the cell is empty
 * or not a complete numeric literal. Used for threshold fields so that a meaningful `0`
 * is preserved while a blank/garbage cell is treated as "unset" rather than leaking
 * `NaN` into the TestCase.
 */
function parseFiniteNumber(value: string | undefined): number | undefined {
  const trimmed = value?.trim() ?? '';
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function assertionFromString(expected: string): Assertion {
  // Legacy aliases. Rubrics preserve whitespace after the colon.
  if (expected.startsWith('fn:') || expected.startsWith('eval:')) {
    return { type: 'javascript', value: expected.slice(expected.indexOf(':') + 1).trim() };
  }
  if (expected.startsWith('grade:') || expected.startsWith('llm-rubric:')) {
    return { type: 'llm-rubric', value: expected.slice(expected.indexOf(':') + 1) };
  }
  if (expected.startsWith('file://')) {
    const path = expected.slice('file://'.length);
    if (isJavascriptFile(path)) {
      return { type: 'javascript', value: expected };
    }
    if (path.endsWith('.py') || path.includes('.py:')) {
      return { type: 'python', value: path.trim() };
    }
  }

  const match = expected.match(getAssertionRegex());
  if (!match) {
    return { type: 'equals', value: expected };
  }
  const [, notPrefix, base, thresholdStr, value] = match;
  const baseType = base as BaseAssertionTypes;
  const type: AssertionType = notPrefix ? `not-${baseType}` : baseType;

  if (
    baseType === 'contains-all' ||
    baseType === 'contains-any' ||
    baseType === 'icontains-all' ||
    baseType === 'icontains-any'
  ) {
    return { type, value: value ? parseCommaSeparatedValues(value) : value };
  }
  if (baseType === 'contains-json' || baseType === 'is-json') {
    return { type, value };
  }

  const threshold = parseFiniteNumber(thresholdStr) ?? defaultThreshold(baseType);
  return {
    type,
    value: value?.trim(),
    ...(threshold === undefined ? {} : { threshold }),
  };
}

const uniqueErrorMessages = new Set<string>();

export function testCaseFromCsvRow(row: CsvRow): TestCase {
  const vars: Record<string, string> = {};
  const asserts: Assertion[] = [];
  const options: TestCase['options'] = {};
  const metadata: Record<string, unknown> = {};
  const assertionThresholds = new Map<number, number>();
  let providerOutput: string | Record<string, unknown> | undefined;
  let description: string | undefined;
  let metric: string | undefined;
  let threshold: number | undefined;

  const specialKeys = [
    'expected',
    'prefix',
    'suffix',
    'description',
    'providerOutput',
    'metric',
    'threshold',
    'metadata',
    'config',
  ].map((k) => `_${k}`);

  // Remove leading and trailing whitespace from keys, as leading/trailing whitespace interferes with
  // meta key parsing.
  const sanitizedRows = Object.entries(row).map(([key, value]) => [key.trim(), value]);

  for (const [key, value] of sanitizedRows) {
    // Check for single underscore usage with reserved keys
    if (
      !key.startsWith('__') &&
      specialKeys.some((k) => key.startsWith(k)) &&
      !uniqueErrorMessages.has(key)
    ) {
      const error = `You used a single underscore for the key "${key}". Did you mean to use "${key.replace('_', '__')}" instead?`;
      uniqueErrorMessages.add(key);
      logger.warn(error);
    }
    if (key.startsWith('__expected')) {
      if (value.trim() !== '') {
        asserts.push(assertionFromString(value.trim()));
      }
    } else if (key === '__prefix') {
      options.prefix = value;
    } else if (key === '__suffix') {
      options.suffix = value;
    } else if (key === '__description') {
      description = value;
    } else if (key === '__providerOutput') {
      providerOutput = value;
    } else if (key === '__metric') {
      metric = value;
    } else if (key === '__threshold') {
      threshold = parseFiniteNumber(value);
    } else if (key.startsWith('__metadata:')) {
      const metadataKey = key.slice('__metadata:'.length);
      if (metadataKey.endsWith('[]')) {
        // Handle array metadata with comma splitting and escape support
        const arrayKey = metadataKey.slice(0, -2);
        if (value.trim() !== '') {
          // Split by commas, but respect escaped commas (\,)
          const values = value
            .split(/(?<!\\),/)
            .map((v) => v.trim())
            .map((v) => v.replace(/\\,/g, ','));
          metadata[arrayKey] = values;
        }
      } else {
        // Handle single value metadata
        if (value.trim() !== '') {
          metadata[metadataKey] = value;
        }
      }
    } else if (key === '__metadata' && !uniqueErrorMessages.has(key)) {
      uniqueErrorMessages.add(key);
      logger.warn(
        'The "__metadata" column requires a key, e.g. "__metadata:category". This column will be ignored.',
      );
    } else if (key.startsWith('__config:')) {
      const parts = key.slice('__config:'.length).split(':');
      if (parts.length !== 2) {
        logger.warn(
          `Invalid __config column format: "${key}". Expected format: __config:__expected:threshold or __config:__expected<N>:threshold`,
        );
        continue;
      }
      const [expectedKey, configKey] = parts;
      // __expected and __expected1 both target the first nonempty assertion.
      const match = /^__expected(\d+)?$/.exec(expectedKey);
      const position = Number.parseInt(match?.[1] ?? '1', 10);
      if (!match || position < 1) {
        logger.error(
          `Invalid expected key "${expectedKey}" in __config column "${key}". ` +
            `Must be __expected or __expected<N> where N is a positive integer.`,
        );
        throw new Error(`Invalid expected key "${expectedKey}" in __config column`);
      }
      if (configKey !== 'threshold') {
        logger.error(
          `Invalid config key "${configKey}" in __config column "${key}". ` +
            `Valid config keys include: threshold`,
        );
        throw new Error(`Invalid config key "${configKey}" in __config column`);
      }
      const parsedValue = parseFiniteNumber(value);
      if (parsedValue === undefined) {
        logger.error(
          `Invalid numeric value "${value}" for config key "${configKey}" in column "${key}"`,
        );
        throw new Error(`Invalid numeric value for ${configKey}`);
      }
      assertionThresholds.set(position - 1, parsedValue);
    } else {
      Object.defineProperty(vars, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  // Apply in assertion order so metadata retains the last applicable override.
  for (const [index, assert] of asserts.entries()) {
    assert.metric = metric;
    const override = assertionThresholds.get(index);
    if (override !== undefined) {
      assert.threshold = override;
      metadata.threshold = override;
    }
  }

  return {
    vars,
    assert: asserts,
    options,
    ...(description ? { description } : {}),
    ...(providerOutput ? { providerOutput } : {}),
    // Gate on `=== undefined`, not a truthy check: a threshold of 0 is meaningful
    // ("collect assertion scores without letting failures fail the test") and must
    // be preserved. parseFiniteNumber already normalizes blank/invalid cells to undefined.
    ...(threshold === undefined ? {} : { threshold }),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/**
 * Serialize a list of VarMapping objects as a CSV string.
 * @param vars - The list of VarMapping objects to serialize.
 * @returns A CSV string.
 */
export function serializeObjectArrayAsCSV(vars: object[]): string {
  invariant(vars.length > 0, 'No variables to serialize');
  const columnNames = Object.keys(vars[0])
    .map((name) => (/^\uFEFF|[",\r\n]/.test(name) ? `"${name.replace(/"/g, '""')}"` : name))
    .join(',');
  // This generated test-case dataset is intentionally not formula-escaped because
  // prefixing a cell would corrupt vars on round-trip. Formula escaping is applied
  // only by the eval result export path.
  const rows = vars
    .map(
      (result) =>
        `"${Object.values(result)
          .map((value) => value.toString().replace(/"/g, '""'))
          .join('","')}"`,
    )
    .join('\n');
  return [columnNames, rows].join('\n') + '\n';
}
