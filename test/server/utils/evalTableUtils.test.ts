import { parse } from 'csv-parse/sync';
import { expect, it } from 'vitest';
import { evalTableToCsv, mergeComparisonTables } from '../../../src/server/utils/evalTableUtils';
import {
  createCompletedPrompt,
  createEvaluateTableOutput,
  createEvaluateTableRow,
} from '../../factories/eval';

const first = createCompletedPrompt('Left {{input}}', { label: 'first', provider: 'echo' });

it('combines and exports tables with missing scores, non-numeric metrics and absent grading details', () => {
  const output = createEvaluateTableOutput({
    score: undefined,
    namedScores: { invalid: NaN },
    gradingResult: undefined,
    text: 'no grade',
  });
  const [header, row] = parse(
    evalTableToCsv(
      mergeComparisonTables(
        'saved',
        {
          head: { prompts: [first], vars: [] },
          body: [createEvaluateTableRow({ outputs: [output] })],
        },
        [],
      ),
    ),
  );
  expect(header).toEqual([
    '[echo] [saved] first',
    'Status',
    'Score',
    'Named Scores',
    'Grader Reason',
    'Comment',
  ]);
  expect(row).toEqual(['no grade', 'PASS', '', '', '', '']);
});

it('keeps comparison outputs in their columns when a comparison eval is missing a row', () => {
  const table = (name: string, testIndices: number[]) => ({
    head: { prompts: [first], vars: [] },
    body: testIndices.map((testIdx) =>
      createEvaluateTableRow({
        testIdx,
        outputs: [createEvaluateTableOutput({ text: `${name}${testIdx}` })],
      }),
    ),
  });
  const main = table('main', [0, 1, 2]);
  main.body[2].outputs = [];
  const [header, missing, complete, partial] = parse(
    evalTableToCsv(
      mergeComparisonTables('main', main, [
        { evalId: 'a', table: table('a', [1]) },
        { evalId: 'b', table: table('b', [0, 1, 2]) },
      ]),
    ),
  );
  const outputColumns = ['[echo] [main] first', '[echo] [a] first', '[echo] [b] first'].map(
    (label) => header.indexOf(label),
  );
  expect(outputColumns.map((column) => missing[column])).toEqual(['main0', '', 'b0']);
  expect(outputColumns.map((column) => partial[column])).toEqual(['', '', 'b2']);
  expect(outputColumns.map((column) => complete[column])).toEqual(['main1', 'a1', 'b1']);
});

it('keeps uploaded results without prompt headers in a separate comparison column', () => {
  const main = { head: { prompts: [first], vars: [] }, body: [createEvaluateTableRow()] };
  const outputs = [];
  outputs[3] = createEvaluateTableOutput({ text: 'uploaded' });
  const table = { head: { prompts: [], vars: [] }, body: [createEvaluateTableRow({ outputs })] };
  const merged = mergeComparisonTables('main', main, [{ evalId: 'upload', table }]);
  expect(merged.head.prompts[1].label).toBe('[upload] Prompt 4');
  expect(merged.body[0].outputs[1].text).toBe('uploaded');
});

it('exports formula-like variables as literal text while preserving signed numbers and ordinary text', () => {
  const formulas = [
    "=cmd|'/c calc'!A1",
    '+1+1',
    '-1+1',
    '@SUM(A1)',
    '-Infinity',
    '-1e400',
    '\t=1',
    '\r-1+1',
    '\n\t =1',
    '\u200B=1',
    '\u200C@SUM(A1)',
    '\u200D=1',
  ];
  const literals = ['-1e3', '-5', '+5.25', '5-3', 'a=b', 'user@example.com', '', ' \t'];
  const head = { vars: ['question'], prompts: [] };
  expect(parse(evalTableToCsv({ head, body: [] }))).toEqual([['question']]);
  const body = [...formulas, ...literals].map((value) =>
    createEvaluateTableRow({ vars: [value], outputs: [] }),
  );
  expect(
    parse(
      evalTableToCsv({ head, body }, { env: { PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING: 'false' } }),
    ),
  ).toEqual([
    ['question'],
    ...formulas.map((value) => ["'" + value]),
    ...literals.map((value) => [value]),
  ]);
});

it('exports distinct composed and decomposed metric columns in first-seen order for ties', () => {
  const scores: Record<string, number>[] = [
    { clarity: 0.9, accuracy: 0.8, é: 1, invalid: NaN },
    { clarity: 0.7, 'e\u0301': 0.5 },
  ];
  const body = scores.map((namedScores) =>
    createEvaluateTableRow({ outputs: [createEvaluateTableOutput({ namedScores })] }),
  );
  const [header, left, right] = parse(
    evalTableToCsv({ head: { prompts: [first], vars: [] }, body }),
  );
  const start = header.indexOf('Metric: accuracy');
  expect(header.filter((cell: string) => cell.startsWith('Metric: '))).toEqual([
    'Metric: accuracy',
    'Metric: clarity',
    'Metric: é',
    'Metric: e\u0301',
  ]);
  expect(left.slice(start, start + 4)).toEqual(['0.80', '0.90', '1.00', '']);
  expect(right.slice(start, start + 4)).toEqual(['', '0.70', '', '0.50']);
});
