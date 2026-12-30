import { expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { convertResultsToTable } from '../../src/presentation/evalResults';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';

import type { EvaluateResult } from '../../src/types/index';

const prompts = [createCompletedPrompt('A'), createCompletedPrompt('B')];

function convert(results: Partial<EvaluateResult>[], vars?: string[], headers = prompts) {
  return convertResultsToTable({
    version: 4,
    createdAt: '2025-01-01',
    config: {},
    author: null,
    vars,
    prompts: headers,
    results: createEvaluateSummaryV2({ results: results.map(createEvaluateResult) }),
  });
}

it('keeps the deduplicated persisted prefix and aligns runtime and display variables across sparse rows', () => {
  const transformDisplayVars = { beta: 'added', zeta: 'new', alpha: 'new', gamma: 'new' };
  const debug = vi.spyOn(logger, 'debug');
  onTestFinished(() => debug.mockRestore());
  const table = convert(
    [
      { testIdx: 1, vars: { zeta: 'Z', gamma: { x: true } } },
      {
        vars: { alpha: false, zeta: 0, gamma: '', runtime: [1, 2] },
        response: { metadata: { transformDisplayVars } },
      },
    ],
    ['zeta', 'alpha', 'missing', 'zeta'],
  );
  expect(table.head.vars).toEqual(['zeta', 'alpha', 'missing', 'beta', 'gamma', 'runtime']);
  expect(table.body.map((row) => row.vars)).toEqual([
    ['0', 'false', '', 'added', '', '[\n  1,\n  2\n]'],
    ['Z', '', '', '', '{\n  "x": true\n}', ''],
  ]);
  expect(debug).toHaveBeenCalledWith(expect.stringContaining("key 'zeta' collides"));
});

it.each([
  { order: undefined, metadata: { sessionId: 'legacy' }, session: 'legacy' },
  { order: 'malformed', metadata: { sessionIds: ['first', 'last'] }, session: 'first\nlast' },
])(
  'aligns legacy sessions and other columns when the saved order is $order',
  ({ order, metadata, session }) => {
    const table = convert(
      [
        { vars: undefined, metadata },
        { testIdx: 1, vars: { zeta: 'z', alpha: 'a' } },
      ],
      order as string[] | undefined,
    );
    expect(table.head.vars).toEqual(['alpha', 'sessionId', 'zeta']);
    expect(table.body.map((row) => row.vars)).toEqual([
      ['', session, ''],
      ['a', '', 'z'],
    ]);
  },
);

it('displays provider-reported and legacy redteam prompts in the appropriate variable', () => {
  const metadata = { redteamFinalPrompt: 'legacy' };
  const table = convert(
    [
      { vars: { custom: 'original' }, metadata, response: { prompt: 'sent' } },
      {
        testIdx: 1,
        vars: { prompt: 'original', query: 'unchanged', harmCategory: 'intent' },
        metadata,
      },
      { testIdx: 2, vars: { harmCategory: 'category' }, metadata },
      {
        testIdx: 3,
        vars: { prompt: '', query: 'query' },
        response: { metadata: { redteamFinalPrompt: 'reported' } },
      },
    ],
    ['prompt', 'query', 'harmCategory'],
  );
  expect(table.head.vars).toEqual(['prompt', 'query', 'harmCategory', 'custom']);
  expect(table.body.map((row) => row.vars)).toEqual([
    ['', '', '', 'sent'],
    ['legacy', 'unchanged', 'intent', ''],
    ['', '', 'category', ''],
    ['', 'reported', '', ''],
  ]);
});

it('keeps skipped columns and uses the first usable session in prompt order without changing input', () => {
  const vars = { question: 'original' };
  const table = convert([
    { testIdx: 0, promptIdx: 0, vars, response: { prompt: 'sent' } },
    {
      testIdx: 1,
      promptIdx: 1,
      metadata: { sessionId: 'later' },
      response: { metadata: { transformDisplayVars: { injected: 'kept' } } },
    },
    { testIdx: 1, promptIdx: 0, metadata: { sessionIds: [''], sessionId: 0 } },
  ]);
  expect(vars.question).toBe('original');
  expect(table.body[1].vars[table.head.vars.indexOf('injected')]).toBe('kept');
  expect(table.body[0].outputs).toHaveLength(2);
  expect(table.body[0].outputs[1]).toBeUndefined();
  expect(table.body[1].vars[table.head.vars.indexOf('sessionId')]).toBe('0');
});

it('aligns display variables named like object properties without inheriting missing cells', () => {
  const table = convert([
    {
      testIdx: 0,
      vars: {},
      response: { metadata: { transformDisplayVars: { constructor: 'a' } } },
    },
    { testIdx: 1, vars: {} },
  ]);
  expect(table.head.vars).toEqual(['constructor']);
  expect(table.body.map((row) => row.vars)).toEqual([['a'], ['']]);
});

it('keeps stripped input cells private when response metadata contains a final prompt', () => {
  const table = convert([
    { vars: { prompt: '[prompt stripped]' }, metadata: { redteamFinalPrompt: 'private' } },
  ]);
  expect(table.body[0].vars).toEqual(['[prompt stripped]']);
});

it.each([-1, 0.5, 1000000000])('rejects an output outside the prompt columns (%s)', (promptIdx) => {
  expect(() => convert([{ promptIdx }])).toThrow('Invalid prompt index');
});

it.each([0, 1])('retains cells when only %s prompt headers were reported', (count) => {
  const headers = prompts.slice(0, count);
  const table = convert([{ promptIdx: 1 }], [], headers);
  expect(table.head.prompts).toEqual(headers);
  expect(table.body[0].outputs[1]).toBeDefined();
});
