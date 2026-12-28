import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  buildEvalOutputPromptHash,
  buildEvalResultsLocation,
  getHumanRating,
  getNamedMetricTotal,
  getNamedMetricTotals,
  hasHumanRating,
  hashVarSchema,
  parseEvalOutputPromptHash,
  setEvalDetailsHash,
  useEvalDetailsHash,
} from './utils';
import type { EvaluateTableOutput, GradingResult } from '@promptfoo/types';

afterEach(() => window.history.replaceState({}, '', '/'));

it('writes and reads one-based row and prompt links', () => {
  expect(buildEvalOutputPromptHash(0, 1)).toBe('#details-row-1-prompt-2');
  expect(parseEvalOutputPromptHash('#details-row-17-prompt-2')).toEqual({
    rowIndex: 16,
    promptIndex: 1,
  });
  expect(parseEvalOutputPromptHash('#details-row-9007199254740993-prompt-1')).toBeNull();
  expect(parseEvalOutputPromptHash('#details-row-0-prompt-1')).toBeNull();
  expect(parseEvalOutputPromptHash('#details-row-1-prompt-0')).toBeNull();
  expect(parseEvalOutputPromptHash('#details-row-1-prompt-2-extra')).toBeNull();
});

it('drops stale row hints without reordering or losing unrelated query parameters', () => {
  window.history.replaceState({}, '', '/eval/id?rowId=2#details-row-9-prompt-1');
  const search = '?rowId=7&keep=1&search=old&rowId=8&keep=2&search=older';
  expect(buildEvalResultsLocation('/eval/next', search)).toEqual({
    pathname: '/eval/next',
    search: '?keep=1&search=old&keep=2&search=older',
    hash: '',
  });
  expect(buildEvalResultsLocation('/eval/id', search, { key: 'search', value: 'a & b' })).toEqual({
    pathname: '/eval/id',
    search: '?keep=1&search=a+%26+b&keep=2',
    hash: '',
  });
  expect(
    buildEvalResultsLocation('/eval/id', '?view=report&rowId=1', { key: 'view', value: null })
      .search,
  ).toBe('');
  expect(window.location.href).toContain('/eval/id?rowId=2#details-row-9-prompt-1');
});

it('keeps cells synchronized while adding and removing the stable row hint', () => {
  const state = { from: 'router' };
  window.history.replaceState(state, '', '/eval/id?mode=failures#details-row-9-prompt-1');
  const a = renderHook(useEvalDetailsHash).result;
  const b = renderHook(useEvalDetailsHash).result;
  expect(a.current).toBe('#details-row-9-prompt-1');

  act(() => setEvalDetailsHash('details-row-2-prompt-3', 50));
  expect(window.location.search).toBe('?mode=failures&rowId=51');
  expect(window.location.hash).toBe('#details-row-2-prompt-3');
  expect(window.history.state).toEqual(state);
  expect(a.current).toBe('#details-row-2-prompt-3');
  expect(b.current).toBe('#details-row-2-prompt-3');

  act(() => setEvalDetailsHash(''));
  expect(window.location.search).toBe('?mode=failures');
  expect(window.location.hash).toBe('');
  expect(a.current).toBe('');
  expect(b.current).toBe('');
});

it('responds to native hash changes', () => {
  const { result } = renderHook(useEvalDetailsHash);
  act(() => {
    window.history.replaceState({}, '', '/eval/id#details-row-3-prompt-1');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(result.current).toBe('#details-row-3-prompt-1');
});

const automated: GradingResult = {
  pass: true,
  score: 1,
  reason: 'Automated',
  assertion: { type: 'javascript' },
};
const manual: GradingResult = {
  pass: false,
  score: 0,
  reason: 'Downvote',
  assertion: { type: 'human' },
};
const output = (componentResults?: GradingResult[]): EvaluateTableOutput => ({
  id: 'output',
  text: 'answer',
  prompt: 'prompt',
  pass: true,
  score: 1,
  cost: 0,
  failureReason: 0,
  latencyMs: 0,
  namedScores: {},
  testCase: {},
  gradingResult: { pass: true, score: 1, reason: 'Overall', componentResults },
});

it('finds the first manual verdict among automated grades and incomplete components', () => {
  const rated = output([
    null as unknown as GradingResult,
    { pass: true, score: 1, reason: 'No assertion' },
    automated,
    manual,
    { ...manual, pass: true, score: 1 },
  ]);
  expect(hasHumanRating(rated)).toBe(true);
  expect(getHumanRating(rated)).toEqual(manual);
});

it.each([
  ['missing output', null],
  ['ungraded output', { ...output(), gradingResult: undefined }],
  ['aggregate only', output()],
  ['automated only', output([automated])],
] as const)('leaves %s unrated', (_name, value) => {
  expect(hasHumanRating(value)).toBe(false);
  expect(getHumanRating(value)).toBeUndefined();
});

it('uses named metric weights, including zero, with per-metric fallback to counts', () => {
  const metrics = {
    namedScoresCount: { accuracy: 2, safety: 1, ignored: 3 },
    namedScoreWeights: { accuracy: 4, ignored: 0 },
  };
  expect(getNamedMetricTotal(metrics, 'accuracy')).toBe(4);
  expect(getNamedMetricTotal(metrics, 'safety')).toBe(1);
  expect(getNamedMetricTotal(metrics, 'ignored')).toBe(0);
  expect(getNamedMetricTotal(metrics, 'missing')).toBe(0);
  expect(getNamedMetricTotals(metrics)).toEqual({ accuracy: 4, safety: 1, ignored: 0 });
});

it('reads older counts-only metrics and distinguishes absent totals', () => {
  expect(getNamedMetricTotals({ namedScoresCount: { relevance: 3 } })).toEqual({ relevance: 3 });
  expect(getNamedMetricTotals(null)).toBeUndefined();
});

it('preserves saved schema keys without changing column order or conflating variable names', () => {
  const vars = ['变量', 'a,b'];
  expect(hashVarSchema(vars)).toBe('["a,b","变量"]');
  expect(hashVarSchema(['a,b', '变量'])).toBe('["a,b","变量"]');
  expect(vars).toEqual(['变量', 'a,b']);
  expect(hashVarSchema(['a', 'b', '变量'])).not.toBe('["a,b","变量"]');
});
