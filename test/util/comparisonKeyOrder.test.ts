import { afterEach, describe, expect, it, vi } from 'vitest';
import Eval from '../../src/models/eval';
import { deduplicateTestCases, getTestCaseDeduplicationKey } from '../../src/util/comparison';
import { filterTestsByResults } from '../../src/util/eval/filterTestsUtil';
import { createEvaluateResult } from '../factories/eval';

import type { TestCase } from '../../src/types/index';

vi.mock('../../src/models/eval', () => ({ default: { findById: vi.fn() } }));
vi.mock('../../src/util/index', () => import('../../src/util/comparison'));

afterEach(() => vi.resetAllMocks());

describe('test deduplication with reordered variables', () => {
  it('keeps the first case when stored variable keys have a different order', () => {
    const first: TestCase = {
      description: 'original',
      vars: { prompt: 'hello', language: 'en' },
      metadata: { strategyId: 'basic' },
    };
    const stored: TestCase = {
      vars: { language: 'en', prompt: 'hello', sessionId: 'previous-run' },
      metadata: { strategyId: 'basic' },
    };

    expect(deduplicateTestCases([first, stored])).toEqual([first]);
    expect(deduplicateTestCases([first, stored])[0]).toBe(first);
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

  it('extracts a stored failed test only once when result variable order differs', async () => {
    const original = { vars: { prompt: 'hello', language: 'en' } };
    const reordered = { vars: { language: 'en', prompt: 'hello' } };
    const results = [original, reordered].map((testCase) =>
      createEvaluateResult({ testCase, vars: testCase.vars, success: false }),
    );
    vi.mocked(Eval.findById).mockResolvedValue({
      toEvaluateSummary: vi.fn().mockResolvedValue({ results }),
    } as unknown as Eval);

    const tests = await filterTestsByResults(
      { tests: [], providers: [], prompts: [] },
      'saved-eval',
      (result) => !result.success,
    );

    expect(tests).toHaveLength(1);
    expect(tests[0].vars).toEqual(original.vars);
  });
});
