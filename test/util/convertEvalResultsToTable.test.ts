import { describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { convertResultsToTable } from '../../src/presentation/evalResults';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';

import type { EvaluateResult } from '../../src/types/index';

const prompts = [createCompletedPrompt('A'), createCompletedPrompt('B')];

function convert(results: Partial<EvaluateResult>[], vars?: string[]) {
  return convertResultsToTable({
    version: 4,
    createdAt: '2025-01-01',
    config: {},
    author: null,
    vars,
    prompts,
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

describe('compactPromptColumns (test-level prompt filtering)', () => {
  const comboPrompts = [
    createCompletedPrompt('What is the capital of {{country}}?', {
      provider: 'echo-one',
      label: 'qa',
    }),
    createCompletedPrompt('Summarize: {{text}}', {
      provider: 'echo-one',
      label: 'summarizer',
    }),
    createCompletedPrompt('What is the capital of {{country}}?', {
      provider: 'echo-two',
      label: 'qa',
    }),
  ];

  function convertCombos(results: Partial<EvaluateResult>[]) {
    return convertResultsToTable({
      version: 4,
      createdAt: '2025-01-01',
      config: {},
      author: null,
      prompts: comboPrompts,
      results: createEvaluateSummaryV2({ results: results.map(createEvaluateResult) }),
    });
  }

  it('drops columns no result populated and keeps outputs aligned with the header', () => {
    // Mirrors #7203: qa tests run on both providers, so the never-executed
    // summarizer column would otherwise render empty cells for every row.
    const table = convertCombos([
      {
        testIdx: 0,
        promptIdx: 0,
        vars: { country: 'France' },
        provider: { id: 'echo-one' },
      },
      {
        testIdx: 0,
        promptIdx: 2,
        vars: { country: 'France' },
        provider: { id: 'echo-two' },
      },
      {
        testIdx: 1,
        promptIdx: 0,
        vars: { country: 'Japan' },
        provider: { id: 'echo-one' },
      },
    ]);

    expect(table.head.prompts.map((p) => `${p.provider}:${p.label}`)).toEqual([
      'echo-one:qa',
      'echo-two:qa',
    ]);

    const row0 = table.body.find((row) => row.testIdx === 0)!;
    expect(row0.outputs.map((o) => o.provider)).toEqual(['echo-one', 'echo-two']);
    const row1 = table.body.find((row) => row.testIdx === 1)!;
    // Row 1 never ran the echo-two column; that cell stays a hole instead of
    // shifting the surviving output into the wrong column.
    expect(row1.outputs[0]?.provider).toBe('echo-one');
    expect(row1.outputs[1]).toBeUndefined();
  });

  it('keeps all columns in the original order when every column is populated', () => {
    const table = convertCombos([
      { promptIdx: 0, provider: { id: 'echo-one' } },
      { promptIdx: 1, provider: { id: 'echo-one' } },
      { promptIdx: 2, provider: { id: 'echo-two' } },
    ]);

    expect(table.head.prompts.map((p) => `${p.provider}:${p.label}`)).toEqual([
      'echo-one:qa',
      'echo-one:summarizer',
      'echo-two:qa',
    ]);
    expect(table.body[0].outputs).toHaveLength(3);
  });

  it('keeps the original columns when no results exist', () => {
    const table = convertCombos([]);

    expect(table.head.prompts).toEqual(comboPrompts);
    expect(table.body).toEqual([]);
  });
});
