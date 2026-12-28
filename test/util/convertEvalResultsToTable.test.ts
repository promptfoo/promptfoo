import { describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { convertEvalResultToTableCell } from '../../src/presentation/evalTableCells';
import { convertResultsToTable } from '../../src/util/convertEvalResultsToTable';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';

import type { EvaluateResult, ResultsFile } from '../../src/types/index';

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

describe('pure table projection', () => {
  function fixture(overrides: Partial<EvaluateResult> = {}): ResultsFile {
    const vars = { name: 'Ada' };
    return {
      version: 4,
      createdAt: '2026-01-01T00:00:00.000Z',
      author: null,
      config: {},
      prompts: [createCompletedPrompt('Hello {{name}}', { id: 'prompt1' })],
      results: createEvaluateSummaryV2({
        results: [
          {
            id: 'result1',
            testIdx: 0,
            promptIdx: 0,
            promptId: 'prompt1',
            prompt: { raw: 'Hello {{name}}', label: 'hello' },
            provider: { id: 'echo' },
            vars,
            testCase: { vars },
            response: { output: 'ok' },
            success: true,
            score: 1,
            failureReason: 0,
            latencyMs: 0,
            namedScores: {},
            ...overrides,
          },
        ],
      }),
    };
  }

  function freeze(value: unknown): void {
    if (value !== null && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
  }

  it.each([
    { response: { output: 'ok', prompt: 'Hello Ada' } },
    { metadata: { sessionIds: ['one', null, 'two'] } },
    { vars: undefined, metadata: { sessionId: 'one' } },
    { response: { output: 'ok', metadata: { transformDisplayVars: { injected: 'display' } } } },
  ])('projects frozen caller data without writes (%j)', (overrides) => {
    const input = fixture(overrides);
    const before = structuredClone(input);
    freeze(input);
    const first = convertResultsToTable(input);
    expect(convertResultsToTable(input)).toEqual(first);
    expect(input).toEqual(before);
  });

  it('keeps display substitutions separate from aliased test vars', () => {
    const vars = { name: '' };
    const input = fixture({
      vars,
      testCase: { vars },
      response: {
        output: 'ok',
        prompt: 'Hello Ada',
        metadata: {
          transformDisplayVars: { embedded: 'injected display' },
        },
      },
      metadata: { sessionIds: ['one', 'two'] },
    });
    const original = structuredClone(input);
    const table = convertResultsToTable(input);
    expect(table.head.vars).toEqual(['embedded', 'name', 'sessionId']);
    expect(table.body[0].vars).toEqual(['injected display', 'Hello Ada', 'one\ntwo']);
    expect(table.body[0].test.vars).toEqual({ name: '' });
    expect(input).toEqual(original);
  });

  it('projects runtime variables whose names match Object.prototype properties', () => {
    const transformDisplayVars = {
      ['__proto__']: 'runtime value',
      constructor: 'constructor value',
    };
    const input = fixture({ response: { output: 'ok', metadata: { transformDisplayVars } } });

    const table = convertResultsToTable(input);

    expect(table.head.vars).toEqual(['__proto__', 'constructor', 'name']);
    expect(table.body[0].vars).toEqual(['runtime value', 'constructor value', 'Ada']);
    expect(input.results.results[0].vars).toEqual({ name: 'Ada' });
  });

  it.each([undefined, null, '', 0, false, 'output', { nested: ['value'] }])(
    'uses the same output projection for table and export (%j)',
    (output) => {
      const input = fixture({
        response: { output },
        error: 'failure',
        success: false,
        testCase: { assert: [{ type: 'equals', value: 'expected' }] },
      });
      const result = input.results.results[0];
      expect(convertResultsToTable(input).body[0].outputs[0]).toEqual(
        convertEvalResultToTableCell(result),
      );
    },
  );

  it('preserves fallback IDs and media fields through both entry points', () => {
    const input = fixture({
      id: undefined,
      response: {
        output: 'ok',
        audio: { data: 'audio', format: 'wav', sampleRate: 24000, channels: 1, duration: 2 },
        video: { url: 'https://example.com/video.mp4', format: 'mp4', thumbnail: 'thumb' },
        images: [{ data: 'image', mimeType: 'image/png' }],
      },
      gradingResult: { pass: true, score: 1, reason: 'accepted' },
    });
    freeze(input);
    const cell = convertResultsToTable(input).body[0].outputs[0];
    expect(cell.id).toBe('0-0');
    expect(cell).toEqual(convertEvalResultToTableCell(input.results.results[0]));
    expect(cell.audio?.sampleRate).toBe(24000);
    expect(cell.video?.thumbnail).toBe('thumb');
    expect(cell.images).toEqual([{ data: 'image', mimeType: 'image/png' }]);
    expect(cell.gradingResult?.reason).toBe('accepted');
  });
});
