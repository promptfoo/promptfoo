import { stripVTControlCharacters } from 'node:util';

import { expect, it, vi } from 'vitest';
import { generateTable, wrapTable } from '../src/table';
import { ResultFailureReason } from '../src/types/index';
import { convertResultsToTable } from '../src/util/convertEvalResultsToTable';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from './factories/eval';

const terminal = vi.hoisted(() => ({ columns: 130 }));

vi.mock(import('../src/constants'), async (importOriginal) => ({
  ...(await importOriginal()),
  get TERMINAL_MAX_WIDTH() {
    return terminal.columns - 10;
  },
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

it.each([67, 70, 75, 78, 80, 100, 130])(
  'keeps a copyable eval ID within %i terminal columns',
  (columns) => {
    terminal.columns = columns;
    try {
      const id = 'eval-abcdef-2026-01-01T00:00:00';
      const row = {
        'Eval ID': id,
        'Prompt ID': 'abc123',
        'Raw score': '1.00',
        'Pass rate': '100.00%',
        'Pass count': '7',
        'Fail count': '0',
      };
      const text = stripVTControlCharacters(
        wrapTable([row], { 'Eval ID': 33 }, { 'Prompt ID': 9, 'Pass rate': 9, 'Raw score': 6 }),
      );
      const line = text.split('\n').find((value) => value.includes(id));
      expect(line).toContain(row['Prompt ID']);
      expect(line).toContain(row['Pass rate']);
      if (columns >= 70) {
        expect(line).toContain(row['Raw score']);
      }
      for (const line of text.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(columns);
      }
    } finally {
      terminal.columns = 130;
    }
  },
);
