import { describe, expect, it } from 'vitest';
import { filterTraceSpans, matchesPattern } from '../../src/assertions/traceUtils';

describe('trace span wildcard patterns', () => {
  it.each([
    ['call-😀', 'call-?', true],
    ['call-😀', 'call-??', false],
    ['call-😀😎', 'call-??', true],
    ['call-😀😎', 'call-?', false],
    ['call-😀x', 'call-??', true],
    ['call-😀', 'call-*', true],
    ['مرحله-ک', 'مرحله-?', true],
    ['CALL-a', 'call-?', true],
    ['call-\n', 'call-?', true],
    ['call-xx', 'call-?', false],
    ['a\u0301', '?', false],
    ['a\u0301', '??', true],
    ['span.1+2[3]{4}(5)^$|\\', 'span.1+2[3]{4}(5)^$|\\', true],
    ['K', 'k', true],
    ['ſ', 's', true],
  ] as const)('matches %s against %s', (spanName, pattern, expected) => {
    expect(matchesPattern(spanName, pattern)).toBe(expected);
  });

  it('filters trace spans by a single Unicode code point and attributes', () => {
    const spans = [
      { name: 'call-😀', attributes: { kind: 'test' } },
      { name: 'call-ab', attributes: { kind: 'test' } },
      { name: 'call-a', attributes: { kind: 'other' } },
    ];

    expect(filterTraceSpans(spans, 'call-?', { kind: 'test' })).toEqual([spans[0]]);
  });
});
