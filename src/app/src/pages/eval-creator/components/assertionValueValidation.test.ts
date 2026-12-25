import { describe, expect, it } from 'vitest';
import {
  getAssertionValueError,
  getFirstRunnableAssertionValueError,
  getRunnableAssertionValueError,
} from './assertionValueValidation';
import type { Assertion } from '@promptfoo/types';

// Imported YAML values have yet to be validated.
const error = (type: Assertion['type'], value?: unknown, threshold?: number) =>
  getRunnableAssertionValueError({ type, value, threshold } as Assertion);

it('reports the missing value when saving a contains assertion', () => {
  expect(getAssertionValueError({ type: 'contains', value: '' })).toMatch(/expected value/);
});

it('accepts numeric zero as expected text, but rejects blank text', () => {
  expect(error('contains', 0)).toBeUndefined();
  expect(error('icontains', 0)).toBeUndefined();
  expect(error('icontains', '  ')).toMatch(/expected value/);
  expect(error('contains', 'x')).toBeUndefined();
  expect(error('equals', 42)).toBeUndefined();
});

it('allows lists in array or comma-separated form and rejects blank members', () => {
  expect(error('contains-any', [])).toMatch(/comma-separated/);
  expect(error('contains-all', ['a', ' '])).toMatch(/comma-separated/);
  expect(error('contains-any', ['a', 'b'])).toBeUndefined();
  expect(error('contains-any', 'a, b')).toBeUndefined();
  expect(error('not-icontains-all', 'a, b')).toBeUndefined();
});

it('supports exact word counts and ordered nonnegative bounds', () => {
  expect(error('word-count')).toMatch(/exact word count/);
  expect(error('word-count', 0)).toBeUndefined();
  expect(error('word-count', { min: -1 })).toMatch(/whole numbers/);
  expect(error('word-count', { min: 5, max: 4 })).toMatch(/exceed/);
  expect(error('word-count', { min: 5, max: 5 })).toBeUndefined();
  expect(error('word-count', { min: 1, max: 10 })).toBeUndefined();
  expect(error('word-count', { max: 120 })).toBeUndefined();
});

it('requires a threshold field for cost and latency', () => {
  expect(error('cost', 0.01)).toMatch(/maximum cost/);
  expect(error('cost', undefined, -1)).toMatch(/maximum cost/);
  expect(error('cost', undefined, 0)).toBeUndefined();
  expect(error('latency')).toMatch(/maximum latency/);
  expect(error('latency', undefined, 500)).toBeUndefined();
});

it('validates text, RAG, rubric and perplexity thresholds on the normalized scale', () => {
  expect(error('similar', 'expected', -0.1)).toMatch(/0 to 1/);
  expect(error('similar', 'expected', 1.1)).toMatch(/0 to 1/);
  expect(error('similar', 'expected', 0)).toBeUndefined();
  expect(error('rouge-n', 'expected', 1.1)).toMatch(/0 to 1/);
  expect(error('bleu', 'expected', 1)).toBeUndefined();
  expect(error('answer-relevance', undefined, 1.1)).toMatch(/0 to 1/);
  expect(error('answer-relevance', undefined, 0.8)).toBeUndefined();
  expect(error('llm-rubric', undefined, 1.1)).toMatch(/0 to 1/);
  expect(error('perplexity-score', undefined, 1.1)).toMatch(/normalized score threshold/);
  expect(error('perplexity-score', undefined, 1)).toBeUndefined();
});

it.each(['rouge-l', 'rouge-s', 'not-rouge-l', 'not-rouge-s'] as const)(
  'requires a text reference and applies normalized thresholds to %s',
  (type) => {
    expect(error(type, '   ')).toMatch(/expected value/);
    expect(error(type, 'expected', 1.1)).toMatch(/0 to 1/);
    expect(error(type, 'expected')).toBeUndefined();
  },
);

it('rejects numbers and lists as ROUGE references but allows boundary scores', () => {
  expect(error('rouge-l', 42)).toMatch(/expected value/);
  expect(error('rouge-l', ['expected'])).toMatch(/expected value/);
  expect(error('rouge-l', 'expected', 0)).toBeUndefined();
  expect(error('rouge-l', 'expected', 1)).toBeUndefined();
});

it('requires a nonnegative passing threshold for Pi', () => {
  expect(error('pi', 'Be concise', -0.1)).toMatch(/passing score/);
  expect(error('pi', 'Be concise', 0.8)).toBeUndefined();
});

it('names the field to complete for specialized checks', () => {
  expect(error('select-best', '')).toMatch(/criteria for selecting/);
  expect(error('webhook')).toMatch(/webhook URL/);
  expect(error('webhook', 'https://example.com/check')).toBeUndefined();
  expect(error('finish-reason', '')).toMatch(/finish reason/);
  expect(error('factuality')).toMatch(/factual reference/);
  expect(error('context-recall', '')).toMatch(/ground truth/);
  expect(error('model-graded-closedqa', '')).toMatch(/criterion the response/);
  expect(error('pi', '')).toMatch(/criteria for Pi Labs/);
  expect(error('g-eval', '')).toMatch(/grading criterion/);
  expect(error('g-eval', 'Be clear', 0.8)).toBeUndefined();
  expect(error('g-eval', ['Be concise', 'Be accurate'])).toBeUndefined();
});

it('requires values for scripts, patterns and reference-based graders', () => {
  for (const type of [
    'javascript',
    'model-graded-factuality',
    'search-rubric',
    'levenshtein',
    'not-levenshtein',
    'regex',
  ] as const) {
    expect(error(type, ''), type).toMatch(/expected value/);
  }
  expect(error('regex', '^hi$')).toBeUndefined();
  for (const type of ['tool-call-f1', 'gleu', 'meteor'] as const) {
    expect(error(type, ''), type).toMatch(/reference answer/);
  }
});

it('accepts assertions with runtime defaults', () => {
  expect(error('is-json', '')).toBeUndefined();
  expect(error('is-json')).toBeUndefined();
  expect(error('llm-rubric')).toBeUndefined();
});

it('allows omitted SQL settings or an options object', () => {
  expect(error('is-sql')).toBeUndefined();
  expect(error('is-sql', { dialect: 'pg' })).toBeUndefined();
  expect(error('is-sql', 'pg')).toMatch(/JSON object/);
});

it('requires a tool name, arguments and a supported matching mode', () => {
  const type = 'trajectory:tool-args-match';
  const value = { name: 'find', args: { q: 'x' } };
  expect(error(type, 'find')).toMatch(/tool name or pattern/);
  expect(error(type, { args: {} })).toMatch(/tool name or pattern/);
  expect(error(type, { name: 'find' })).toMatch(/expected args/);
  expect(error(type, value)).toBeUndefined();
  expect(error(type, { ...value, mode: 'contains' })).toMatch(/partial.*exact/);
});

it('requires a step bound or a nonempty sequence of named steps', () => {
  expect(error('trajectory:step-count', {})).toMatch(/minimum or maximum/);
  expect(error('trajectory:step-count', { min: 1 })).toBeUndefined();
  expect(error('trajectory:tool-sequence', [])).toMatch(/non-empty/);
  expect(error('trajectory:tool-sequence', ['toolA'])).toBeUndefined();
  expect(error('trajectory:tool-sequence', ['toolA', { args: {} }])).toMatch(/name or pattern/);
  expect(error('trajectory:tool-sequence', { steps: [{ pattern: 'find.*' }] })).toBeUndefined();
});

it('requires a trajectory goal and a normalized score', () => {
  expect(error('trajectory:goal-success', undefined, 0.8)).toMatch(/goal/);
  expect(error('trajectory:goal-success', 'Finish', 1.1)).toMatch(/0 to 1/);
  expect(error('trajectory:goal-success', { goal: 'Finish' }, 0.8)).toBeUndefined();
});

it('requires a pattern for span counts and a maximum for durations', () => {
  expect(error('trace-span-count', { max: 2 })).toMatch(/span name pattern/);
  expect(error('trace-span-count', { pattern: 'fetch*', min: 1 })).toBeUndefined();
  expect(error('trace-span-duration', { pattern: 'fetch*' })).toMatch(
    /maximum trace span duration/,
  );
  expect(error('trace-error-spans')).toBeUndefined();
  expect(error('trace-error-spans', 0)).toBeUndefined();
  expect(error('trace-error-spans', 2)).toBeUndefined();
});

it.each([
  'trace-span-count',
  'not-trace-span-count',
  'trace-span-duration',
  'not-trace-span-duration',
  'trace-error-spans',
  'not-trace-error-spans',
] as const)('checks attribute filters for %s', (type) => {
  const value = { pattern: '*', max: 250 };
  expect(error(type, { ...value, attributes: [] })).toMatch(/attribute filters/);
  expect(
    error(type, {
      ...value,
      attributes: { 'gen_ai.tool.name': 'search', cached: false, count: 0 },
    }),
  ).toBeUndefined();
});

it('requires an attribute dictionary of JSON scalars with finite numbers', () => {
  for (const attributes of [
    null,
    'search',
    new Date(),
    { tool: [] },
    { tool: {} },
    { tool: undefined },
    { count: Infinity },
    { count: NaN },
  ]) {
    expect(error('trace-error-spans', { attributes })).toMatch(/attribute filters/);
  }
  expect(error('trace-error-spans', { attributes: {} })).toBeUndefined();
  expect(error('trace-error-spans', { attributes: Object.create(null) })).toBeUndefined();
});

it('accepts named tool matchers and distinguishes missing skill and tool names', () => {
  expect(error('trajectory:tool-used', '')).toMatch(/traced tool name/);
  expect(error('not-trajectory:tool-used', '')).toMatch(/traced tool name/);
  expect(error('trajectory:tool-used', 'find')).toBeUndefined();
  expect(error('trajectory:tool-used', ['find'])).toBeUndefined();
  expect(error('trajectory:tool-used', { name: 'find' })).toBeUndefined();
  expect(error('skill-used', '')).toMatch(/skill name/);
});

it('requires ordered integer skill counts and only allows a maximum of zero for forbidden skills', () => {
  expect(error('skill-used', { name: 'find', min: '2' })).toMatch(/whole numbers/);
  expect(error('skill-used', { name: 'find', min: 3, max: 2 })).toMatch(/Maximum skill count/);
  expect(error('skill-used', { name: 'find', min: 1, max: 2 })).toBeUndefined();
  expect(error('not-skill-used', { pattern: 'web.*', min: 0 })).toMatch(/Forbidden skill/);
  expect(error('not-skill-used', { pattern: 'web.*', max: 1 })).toMatch(/Forbidden skill/);
  expect(error('not-skill-used', { pattern: 'web.*', max: 0 })).toBeUndefined();
});

it('accepts default moderation categories or a nonempty category list', () => {
  expect(error('moderation')).toBeUndefined();
  expect(error('moderation', '')).toBeUndefined();
  expect(error('not-moderation', '  ')).toBeUndefined();
  expect(error('moderation', ['harassment'])).toBeUndefined();
  expect(error('moderation', [1])).toMatch(/comma-separated list/);
  expect(error('moderation', [])).toMatch(/comma-separated list/);
  expect(error('not-moderation', [])).toMatch(/comma-separated list/);
});

it('distinguishes malformed entries and sets from unsupported types', () => {
  expect(getFirstRunnableAssertionValueError([null])).toMatch(/valid assertion type/);
  expect(getFirstRunnableAssertionValueError([{}])).toMatch(/valid assertion type/);
  expect(getFirstRunnableAssertionValueError([{ type: 'assert-set' }])).toMatch(
    /valid assertion type/,
  );
  expect(getFirstRunnableAssertionValueError([{ type: 'containz' }])).toMatch(
    /supported assertion type/,
  );
  expect(error('human' as Assertion['type'])).toMatch(/supported assertion type/);
});

it('returns the first failing check in authored order, descending into sets', () => {
  const valid = { type: 'contains', value: 'hi' };
  const nested = { type: 'assert-set', assert: [valid, { type: 'webhook' }] };
  expect(getFirstRunnableAssertionValueError([valid, nested, { type: 'cost' }])).toMatch(
    /webhook URL/,
  );
  expect(
    getFirstRunnableAssertionValueError([{ type: 'assert-set', assert: [valid] }]),
  ).toBeUndefined();
  expect(getFirstRunnableAssertionValueError(undefined)).toBeUndefined();
});
const make = (value: { type: Assertion['type']; value: unknown }) => value as Assertion;
describe('trajectory:step-status', () => {
  it.each(['toool', 123, null, [], ['tool', 123], ['tool', 'toool']].map((type) => ({ type })))(
    'rejects invalid step type $type for positive and inverse assertions',
    ({ type }) => {
      for (const assertionType of [
        'trajectory:step-status',
        'not-trajectory:step-status',
      ] as const) {
        expect(
          getRunnableAssertionValueError(
            make({ type: assertionType, value: { name: 'search', status: 'error', type } }),
          ),
        ).toMatch(/step type/);
      }
    },
  );

  it('accepts supported step types and nonempty type lists', () => {
    for (const type of [
      'command',
      'message',
      'reasoning',
      'search',
      'span',
      'tool',
      ['tool', 'span'],
    ]) {
      expect(
        getRunnableAssertionValueError(
          make({
            type: 'trajectory:step-status',
            value: { name: 'search', status: 'success', type },
          }),
        ),
      ).toBeUndefined();
    }
  });

  it('defers templated status and type validation until test variables are resolved', () => {
    expect(
      getRunnableAssertionValueError(
        make({
          type: 'trajectory:step-status',
          value: { name: '{{ tool }}', type: ['{{ step_type }}'], status: '{{ expected_status }}' },
        }),
      ),
    ).toBeUndefined();
  });

  it.each(['trajectory:step-status', 'not-trajectory:step-status'] as const)(
    'accepts valid %s matchers',
    (type) => {
      for (const status of ['success', 'error', 0, 429]) {
        expect(
          getRunnableAssertionValueError(make({ type, value: { name: 'search', status } })),
        ).toBeUndefined();
      }
      expect(
        getRunnableAssertionValueError(
          make({ type, value: { pattern: 'search_*', status: 'error', message: '' } }),
        ),
      ).toBeUndefined();
    },
  );

  it.each(['name', 'pattern', 'message'])('rejects a non-string %s', (field) => {
    expect(
      getRunnableAssertionValueError(
        make({
          type: 'trajectory:step-status',
          value: { name: 'search', pattern: '*', status: 'error', [field]: 123 },
        }),
      ),
    ).toMatch(/strings/);
  });

  it.each([undefined, 'failed', NaN, Infinity])('rejects invalid status %s', (status) => {
    expect(
      getRunnableAssertionValueError(
        make({ type: 'trajectory:step-status', value: { name: 'search', status } }),
      ),
    ).toMatch(/status/);
  });

  it.each(['trajectory:step-status', 'not-trajectory:step-status'] as const)(
    'validates serialized %s matchers imported from CSV',
    (type) => {
      const value = JSON.stringify({ name: 'search', status: '{{ code }}' });
      expect(getRunnableAssertionValueError(make({ type, value }))).toBeUndefined();
      expect(getRunnableAssertionValueError(make({ type, value: '{' }))).toMatch(/JSON/);
    },
  );

  it('rejects unfinished template delimiters in imported matchers', () => {
    const value = { name: 'search', status: '{{{%'.repeat(50_000) };
    expect(getRunnableAssertionValueError(make({ type: 'trajectory:step-status', value }))).toMatch(
      /status/,
    );
  });

  it('requires a name or pattern', () => {
    expect(
      getRunnableAssertionValueError(
        make({ type: 'trajectory:step-status', value: { status: 'success' } }),
      ),
    ).toMatch(/name or pattern/);
  });
});
