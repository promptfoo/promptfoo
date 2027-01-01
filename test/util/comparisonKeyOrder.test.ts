import { describe, expect, it } from 'vitest';
import { deduplicateTestCases, getTestCaseDeduplicationKey } from '../../src/util/comparison';

import type { TestCase } from '../../src/types/index';

describe('test deduplication with reordered variables', () => {
  it('keeps the first case when stored variable keys have a different order', () => {
    const first: TestCase = {
      description: 'original',
      vars: { prompt: 'hello', language: 'en' },
      metadata: { strategyId: 'basic' },
    };
    const stored: TestCase = {
      description: 'original',
      vars: { language: 'en', prompt: 'hello', sessionId: 'previous-run' },
      metadata: { strategyId: 'basic' },
    };

    const tests = deduplicateTestCases([first, stored]);
    expect(tests).toHaveLength(1);
    expect(tests[0]).toBe(first);
  });

  it('compares nested object keys independently of insertion order', () => {
    const first: TestCase = { vars: { input: { city: 'Paris', country: 'France' } } };
    const second: TestCase = { vars: { input: { country: 'France', city: 'Paris' } } };

    expect(getTestCaseDeduplicationKey(first)).toBe(getTestCaseDeduplicationKey(second));
  });

  it('sorts object keys inside arrays while preserving array element order', () => {
    const first: TestCase = { vars: { turns: [{ role: 'user', content: 'hello' }, 'end'] } };
    const reordered: TestCase = { vars: { turns: [{ content: 'hello', role: 'user' }, 'end'] } };
    const different: TestCase = { vars: { turns: ['end', { content: 'hello', role: 'user' }] } };

    expect(deduplicateTestCases([first, reordered, different])).toEqual([first, different]);
  });

  it('retains different strategies and variable values', () => {
    const tests: TestCase[] = [
      { vars: { prompt: 'hello', language: 'en' }, metadata: { strategyId: 'one' } },
      { vars: { language: 'en', prompt: 'hello' }, metadata: { strategyId: 'two' } },
      { vars: { language: 'fr', prompt: 'hello' }, metadata: { strategyId: 'one' } },
    ];
    expect(deduplicateTestCases(tests)).toEqual(tests);
  });

  it('does not mutate frozen input objects or arrays', () => {
    const turns = Object.freeze([Object.freeze({ role: 'user', content: 'hello' })]);
    const vars = Object.freeze({ language: 'en', turns });
    const original = JSON.stringify(vars);

    getTestCaseDeduplicationKey({ vars });

    expect(JSON.stringify(vars)).toBe(original);
    expect(Object.keys(turns[0])).toEqual(['role', 'content']);
  });

  it('preserves JSON serialization of dates, nulls, and absent values', () => {
    const key = getTestCaseDeduplicationKey({
      vars: {
        payload: { date: new Date('2026-01-02T00:00:00Z'), missing: undefined, empty: null },
      },
    });

    expect(JSON.parse(key)).toEqual({
      vars: { payload: { date: '2026-01-02T00:00:00.000Z', empty: null } },
      strategyId: 'none',
    });
  });
});
