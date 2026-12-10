import { stripVTControlCharacters } from 'node:util';

import { expect, it, vi } from 'vitest';
import { generateTable, wrapTable } from '../src/table';
import { type GradingResult, ResultFailureReason } from '../src/types/index';
import { convertResultsToTable } from '../src/util/convertEvalResultsToTable';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
  createEvaluateTable,
  createEvaluateTableOutput,
  createEvaluateTableRow,
} from './factories/eval';
import { createGradingResult } from './factories/gradingResult';

vi.mock(import('../src/constants'), async (importOriginal) => ({
  ...(await importOriginal()),
  TERMINAL_MAX_WIDTH: 120,
}));

const { NONE, ASSERT, ERROR } = ResultFailureReason;
const question = 'I want my user to sign NDA. How can I do that?';

function report() {
  const results = [
    { conversation: 'request', output: 'approved', failureReason: NONE },
    { conversation: [{ user: question }], output: 'reason---answer', failureReason: ASSERT },
    { conversation: 'retry', output: 'timeout', failureReason: ERROR },
  ].map(({ conversation, output, failureReason }, testIdx) =>
    createEvaluateResult({
      vars: { conversation },
      response: { output },
      testIdx,
      success: failureReason === NONE,
      failureReason,
    }),
  );
  return convertResultsToTable({
    version: 4,
    createdAt: '2025-01-01',
    config: {},
    author: null,
    prompts: [createCompletedPrompt('raw', { label: 'Greeting', provider: 'Echo' })],
    results: createEvaluateSummaryV2({ results }),
  });
}

it('prints each result status and structured conversation under the prompt label (#5886)', () => {
  const text = stripVTControlCharacters(generateTable(report()));
  expect(text).toMatch(/conversation.*\[Echo\] Greeting/);
  expect(text).toMatch(/request.*\[PASS\] approved/);
  expect(text).toMatch(/\[FAIL\] reason---answer/);
  expect(text).toContain('"user": "I want my user');
  expect(text).toMatch(/retry.*\[ERROR\] timeout/);
});

it('bounds headers, variables, outputs and the number of displayed rows', () => {
  const text = stripVTControlCharacters(generateTable(report(), 6, 1));
  expect(text).toContain('con...');
  expect(text).toContain('[Ec...');
  expect(text).toContain('req...');
  expect(text).toContain('[PASS] app...');
  expect(text).not.toContain('[FAIL]');
});

it('wraps a narrow column at word boundaries while using the default width for its neighbor', () => {
  const rows = [
    { title: 'alpha bravo', other: 'unbroken phrase' },
    { title: 'later', other: 42 },
  ];
  const text = stripVTControlCharacters(wrapTable(rows, { title: 10 }));
  expect(text).toMatch(/title.*other/);
  expect(text).toMatch(/alpha.*unbroken phrase.*\n.*bravo/);
  expect(text).toMatch(/later.*42/);
  expect(wrapTable([])).toBe('No data to display');
});

function renderGroup(
  gradingResult: GradingResult,
  {
    text = 'Hello',
    limit = 500,
    vars = {},
  }: {
    text?: string;
    limit?: number;
    vars?: Record<string, string>;
  } = {},
) {
  const output = createEvaluateTableOutput({
    text,
    gradingResult,
    pass: gradingResult.pass,
    failureReason: gradingResult.pass ? NONE : ASSERT,
    namedScores: gradingResult.namedScores ?? {},
  });
  const table = createEvaluateTable({
    head: { prompts: [createCompletedPrompt('hello')], vars: Object.keys(vars) },
    body: [createEvaluateTableRow({ outputs: [output], vars: Object.values(vars) })],
  });
  return stripVTControlCharacters(generateTable(table, limit));
}

it('shows a passing group and its failing child once, before the response', () => {
  const children = [
    createGradingResult({ assertion: { type: 'contains', metric: 'Greeting' } }),
    createGradingResult({
      pass: false,
      score: 0,
      assertion: { type: 'contains', metric: 'Location' },
    }),
  ];
  const group = createGradingResult({
    score: 0.5,
    metadata: {
      assertionSet: { type: 'assert-set', metric: 'Response', threshold: 0.5, assertionCount: 2 },
    },
    componentResults: children,
  });
  const cell = renderGroup(
    createGradingResult({
      score: 0.5,
      componentResults: [group, ...children.map((child) => ({ ...child }))],
    }),
  );
  expect(cell).toContain('[PASS] Response (score 0.50 >= 0.5)');
  expect(cell).toContain('  [PASS] Greeting (score 1.00)');
  expect(cell).toContain('  [FAIL] Location (score 0.00)');
  expect(cell.match(/Greeting/g)).toHaveLength(1);
  expect(cell.match(/Location/g)).toHaveLength(1);
  expect(cell).toMatch(/Location[\s\S]*---[\s\S]*Hello/);
});

it('uses recorded group and child metric names for resolved variables', () => {
  const group = createGradingResult({
    metadata: { assertionSet: { type: 'assert-set', metric: 'set_{{name}}', threshold: 1 } },
    componentResults: [
      createGradingResult({ assertion: { type: 'contains', metric: '{{ name }}' } }),
    ],
  });
  const result = createGradingResult({
    namedScores: { set_resolved: 1, resolved: 1 },
    componentResults: [group],
  });
  const cell = renderGroup(result, { vars: { name: 'resolved' } });
  expect(cell).toContain('[PASS] set_resolved (score 1.00 >= 1)');
  expect(cell).toContain('  [PASS] resolved (score 1.00)');
  expect(cell).not.toContain('{{');
  expect(renderGroup(result, { vars: { name: 'other' } })).not.toContain('set_other');
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  'renders persisted non-finite child score %s without changing pass/fail',
  (score) => {
    const child = createGradingResult({ pass: false, score, assertion: { type: 'search-rubric' } });
    const group = createGradingResult({
      pass: false,
      score: 0,
      metadata: { assertionSet: { type: 'assert-set', threshold: 1 } },
      componentResults: [child],
    });
    const result = createGradingResult({ pass: false, score: 0, componentResults: [group] });
    const cell = renderGroup(JSON.parse(JSON.stringify(result)));
    expect(cell).toContain('[FAIL] search-rubric (score unavailable)');
    expect(cell).toContain('[FAIL] assert-set (score 0.00 < 1)');
  },
);

it.each([undefined, 0, 1])(
  'shows group requirements for threshold %s within the existing cell bound',
  (threshold) => {
    const group = createGradingResult({
      pass: threshold !== 1,
      score: 0,
      metadata: { assertionSet: { type: 'assert-set', threshold } },
      componentResults: [],
    });
    const cell = renderGroup(createGradingResult({ score: 0, componentResults: [group] }), {
      text: 'long response '.repeat(100),
      limit: 100,
    });
    expect(cell).toContain(
      threshold === undefined ? 'all assertions must pass' : threshold === 0 ? '>= 0' : '< 1',
    );
    // Strip table borders and padding; the overall status is outside the cell limit.
    const lines = cell.split('\n').filter((line) => line.startsWith('│'));
    const body = lines
      .slice(1)
      .map((line) => line.slice(2, -2).trimEnd())
      .join('\n');
    expect(body).toHaveLength('[PASS]'.length + 100);
    expect(body.endsWith('...')).toBe(true);
  },
);
