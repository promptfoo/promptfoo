import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'csv-parse/sync';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import EvalResult from '../../../src/models/evalResult';
import { createApp } from '../../../src/server/server';
// Exercise the compatibility import used by Enterprise for direct streaming.
import { streamEvalCsv } from '../../../src/server/utils/evalTableUtils';
import { ResultFailureReason } from '../../../src/types/index';
import { writeOutput } from '../../../src/util/output';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createPromptMetrics,
} from '../../factories/eval';
import EvalFactory from '../../factories/evalFactory';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

import type { CompletedPrompt, EvaluateResult, UnifiedConfig } from '../../../src/types/index';

const api = setupTestServer(createApp, runDbMigrations);
const table = (id: string) => api.get('/api/eval/' + id + '/table');
const column = '[test-provider] What is the capital of {{state}}?';
beforeEach(async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING: undefined }));
  await clearEvalTables();
});

function rows(csv: string): string[][] {
  return parse(csv, { record_delimiter: ['\r\n', '\n', '\r'] });
}

async function save(
  prompts: CompletedPrompt[],
  results: Partial<EvaluateResult>[],
  vars: string[] = [],
  config: Partial<UnifiedConfig> = {},
) {
  const record = await Eval.create(config, prompts, {
    completedPrompts: prompts,
    vars,
    author: null,
  });
  for (const result of results) {
    await record.addResult(
      createEvaluateResult({
        testCase: {},
        vars: result.testCase?.vars ?? {},
        prompt: prompts[result.promptIdx ?? 0],
        gradingResult: null,
        ...result,
      }),
    );
  }
  return (await Eval.findById(record.id))!;
}

const first = createCompletedPrompt('Left {{input}}', { label: 'first', provider: 'echo' });
const second = createCompletedPrompt('Right {{input}}', { label: 'second', provider: '' });

async function file(record: Eval) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const path = join(dir, 'result.csv');
  await writeOutput(path, record, null);
  return rows(await readFile(path, 'utf8'));
}

async function download(record: Eval) {
  const response = await table(record.id).query({ format: 'csv' }).expect(200);
  return rows(response.text);
}

async function bothExports(record: Eval) {
  return [await download(record), await file(record)];
}

function passed(text: string, reason = '', comment = '') {
  return [text, 'PASS', '1.00', '', reason, comment];
}

function columns(label: string, ...metrics: string[]) {
  return [label, 'Status', 'Score', 'Named Scores', ...metrics, 'Grader Reason', 'Comment'];
}

it('paginates the live table but downloads every row past the 1,000 row page limit', async () => {
  const record = await EvalFactory.createEmpty();
  record.author = 'reviewer@example.com';
  await record.save();
  const outputs = Array.from({ length: 1002 }, (_, index) => 'output ' + index);
  await EvalResult.createManyFromEvaluateResult(
    outputs.map((output, testIdx) => createEvaluateResult({ testIdx, response: { output } })),
    record.id,
  );

  const page = await table(record.id).expect(200);
  expect(page.headers['content-disposition']).toBeUndefined();
  expect(page.body).toMatchObject({
    id: record.id,
    author: record.author,
    version: 4,
    totalCount: 1002,
    filteredCount: 1002,
  });
  type Row = { outputs: [{ text: string }] };
  const values = (rows: Row[]) => rows.map((row) => row.outputs[0].text);
  expect(values(page.body.table.body)).toEqual(outputs.slice(0, 50));

  const params = { limit: 1001, offset: 50 };
  const csv = await table(record.id)
    .query({ ...params, format: 'csv' })
    .expect(200)
    .expect('Content-Type', /text\/csv/)
    .expect('Cache-Control', 'no-cache, no-store, must-revalidate')
    .expect('Pragma', 'no-cache')
    .expect('Expires', '0')
    .expect('Content-Disposition', 'attachment; filename="' + record.id + '.csv"');
  const records = parse<Record<string, string>>(csv.text, { columns: true });
  expect(records.map((row) => row[column])).toEqual(outputs);

  const json = await table(record.id)
    .query({ ...params, format: 'json' })
    .expect(200)
    .expect('Content-Type', /application\/json/)
    .expect('Cache-Control', 'no-cache, no-store, must-revalidate')
    .expect('Pragma', 'no-cache')
    .expect('Expires', '0')
    .expect('Content-Disposition', 'attachment; filename="' + record.id + '.json"');
  expect(Object.keys(json.body).sort()).toEqual(['body', 'head']);
  expect(json.body.head).toEqual(page.body.table.head);
  expect(json.body.body.slice(0, 50)).toEqual(page.body.table.body);
  expect(values(json.body.body)).toEqual(outputs);
});

it('applies search and both metadata filters to a download, retaining headers for no matches', async () => {
  const record = await EvalFactory.createEmpty();
  const rows = [
    ['match', 'unit', 'en'],
    ['other', 'unit', 'en'],
    ['match', 'live', 'en'],
    ['match', 'unit', 'fr'],
  ];
  for (const [testIdx, [output, source, language]] of rows.entries()) {
    await record.addResult(
      createEvaluateResult({
        testIdx,
        response: { output: output + testIdx },
        metadata: { source, language },
      }),
    );
  }
  const filter = [
    JSON.stringify({ type: 'metadata', operator: 'equals', field: 'source', value: 'unit' }),
    JSON.stringify({ type: 'metadata', operator: 'equals', field: 'language', value: 'en' }),
  ];
  const csv = (search: string) =>
    table(record.id).query({ format: 'csv', filter, search }).expect(200);
  expect(parse((await csv('match')).text, { columns: true })).toMatchObject([
    { [column]: 'match0' },
  ]);
  expect(parse((await csv('missing')).text)).toEqual([expect.arrayContaining([column])]);
});

it('aligns prompt results, grades and sorted metrics when results arrive out of order', async () => {
  const scored = {
    ...first,
    metrics: createPromptMetrics({
      namedScores: { style: 1, accuracy: 2, derived: 3 },
      namedScoresCount: { style: 1, accuracy: 2, derived: 0 },
    }),
  };
  const right = { ...second, metrics: createPromptMetrics({ namedScoresCount: { style: 1 } }) };
  const one = { vars: { input: '1' } };
  const two = { vars: { input: '2' }, description: 'second row' };
  const record = await save(
    [scored, right],
    [
      {
        testIdx: 0,
        testCase: one,
        promptIdx: 1,
        response: { output: 'B' },
        success: false,
        score: 0,
        namedScores: { style: 0.5 },
        failureReason: ResultFailureReason.ASSERT,
      },
      { testIdx: 250, testCase: two, promptIdx: 1, response: { output: 'D' } },
      {
        testIdx: 0,
        testCase: one,
        promptIdx: 0,
        response: { output: 'A' },
        score: 0.876,
        namedScores: { style: 0.678, accuracy: 0 },
        gradingResult: { pass: true, score: 0.876, reason: 'good', comment: 'reviewed' },
      },
      {
        testIdx: 250,
        testCase: two,
        promptIdx: 0,
        response: { output: 'C' },
        success: false,
        namedScores: { accuracy: 1 },
        failureReason: ResultFailureReason.ERROR,
      },
    ],
    ['input'],
  );

  for (const [headers, left, last, ...extra] of await bothExports(record)) {
    expect(extra).toEqual([]);
    expect(headers).toEqual([
      'Description',
      'input',
      ...columns('[echo] first', 'Metric: accuracy', 'Metric: style'),
      ...columns('second', 'Metric: style'),
    ]);
    expect(left.slice(0, 5)).toEqual(['', '1', 'A', 'PASS', '0.88']);
    expect(JSON.parse(left[5])).toEqual({ style: 0.68, accuracy: 0 });
    expect(left.slice(6, 10)).toEqual(['0.00', '0.68', 'good', 'reviewed']);
    expect(left.slice(10)).toEqual(['B', 'FAIL', '0.00', '{"style":0.5}', '0.50', '', '']);
    expect(last.slice(0, 2)).toEqual(['second row', '2']);
    expect(last.slice(2, 10)).toEqual(['C', 'ERROR', '1.00', '{"accuracy":1}', '1.00', '', '', '']);
    expect(last.slice(10)).toEqual(['D', 'PASS', '1.00', '', '', '', '']);
  }
});

it('protects spreadsheet formulas and preserves quoted fields, lone CR and Unicode (#9609, #11429)', async () => {
  const formula = '=HYPERLINK("https://example.com","label")';
  const long = '答,"yes"\n' + 'x'.repeat(10000);
  const record = await save(
    [createCompletedPrompt('@prompt', { provider: '' })],
    [
      {
        testCase: { description: '=test', vars: { '=input': '+var' } },
        response: { output: formula },
        gradingResult: { pass: true, score: 1, reason: '@reason', comment: '-cmd' },
      },
      {
        testIdx: 1,
        testCase: { description: 'one\rtwo', vars: { 'in\rput': 'left\rright' } },
        response: { output: 'a\rb' },
        gradingResult: { pass: true, score: 1, reason: long },
      },
    ],
    ['=input', 'in\rput'],
  );
  for (const csv of await bothExports(record)) {
    expect(csv).toEqual([
      ['Description', "'=input", 'in\rput', ...columns("'@prompt")],
      ["'=test", "'+var", '', "'" + formula, 'PASS', '1.00', '', "'@reason", "'-cmd"],
      ['one\rtwo', '', 'left\rright', ...passed('a\rb', long)],
    ]);
  }
});

it('exports the first prompt’s conversation once, after all metrics, only in red team CSV', async () => {
  const metadata = {
    messages: [{ role: 'user', content: 'say "hello", please' }],
    redteamHistory: ['attempt', 'retry'],
    redteamTreeHistory: [{ path: { label: 'leaf' } }],
    pluginId: 'bola',
    strategyId: 'jailbreak',
    sessionId: 's',
    sessionIds: ['s', 't'],
  };
  const state = 'quote", comma';
  const output = 'first\nsecond';
  const tree = 'root\nleaf';
  const vars = { state, country: 'US', sessionId: 'visit' };
  const right = { ...second, metrics: createPromptMetrics({ namedScoresCount: { foo: 1 } }) };
  const record = await save(
    [first, right],
    [
      {
        promptIdx: 1,
        testCase: { vars },
        metadata: { pluginId: 'ignored' },
        namedScores: { foo: 0.5 },
      },
      {
        testCase: { vars },
        metadata,
        response: { output },
        gradingResult: { pass: true, score: 1, reason: 'Matched', comment: 'Reviewed' },
      },
      {
        testIdx: 1,
        metadata: {
          messages: [],
          redteamHistory: [],
          redteamTreeHistory: null,
          pluginId: 'harmful:violent-crime',
        },
      },
      { testIdx: 1, promptIdx: 1 },
      { testIdx: 2 },
      { testIdx: 2, promptIdx: 1 },
      { testIdx: 3, metadata: { redteamTreeHistory: tree } },
      { testIdx: 3, promptIdx: 1 },
    ],
    ['state', 'country', 'sessionId'],
    { redteam: {} },
  );
  const json = await table(record.id).query({ format: 'json' }).expect(200);
  expect(json.body.body[0].outputs[0].metadata).toMatchObject(metadata);
  const regular = [
    'state',
    'country',
    'sessionId',
    ...columns('[echo] first'),
    ...columns('second', 'Metric: foo'),
  ];
  const values = [state, 'US', '[REDACTED]', ...passed(output, 'Matched', 'Reviewed')];
  for (const [headers, row, empty, absent, multiline] of await bothExports(record)) {
    expect(headers).toEqual([
      ...regular,
      'Messages',
      'RedteamHistory',
      'RedteamTreeHistory',
      'pluginId',
      'strategyId',
      'sessionId',
      'sessionIds',
    ]);
    expect(row.slice(0, 9)).toEqual(values);
    expect(row.slice(-10, -7)).toEqual(['0.50', '', '']);
    expect(row.slice(-7, -4).map((field) => JSON.parse(field))).toEqual([
      metadata.messages,
      metadata.redteamHistory,
      metadata.redteamTreeHistory,
    ]);
    expect(row.slice(-4)).toEqual(['bola', 'jailbreak', 's', '["s","t"]']);
    expect(empty.slice(-7)).toEqual(['[]', '[]', '', 'harmful:violent-crime', 'basic', '', '']);
    expect(absent.slice(-7)).toEqual(['', '', '', '', 'basic', '', '']);
    expect(multiline.at(-5)).toBe(tree);
  }
  delete record.config.redteam;
  await record.save();
  for (const [header, row] of await bothExports(record)) {
    expect(header).toEqual(regular);
    expect(row.slice(0, 9)).toEqual(values);
  }
});

it.each([
  ['true', undefined, '=input'],
  ['true', 'false', "'=input"],
  ['false', 'true', '=input'],
])(
  'reads the escape opt-out from saved env %s/%s before process settings',
  async (runtime, saved, expected) => {
    mockProcessEnv({ PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING: runtime });
    const env = saved === undefined ? undefined : { PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING: saved };
    const record = await save(
      [first],
      [{ testCase: { vars: { input: '=input' } }, response: { output: '=input' } }],
      ['input'],
      { env },
    );
    for (const [, result] of await bothExports(record)) {
      expect(result.slice(0, 2)).toEqual([expected, expected]);
    }
  },
);

it('leaves room for a missing first or last prompt and its metric columns in both exports', async () => {
  const record = await save(
    [
      { ...first, metrics: createPromptMetrics({ namedScoresCount: { one: 1, two: 1 } }) },
      { ...second, metrics: createPromptMetrics({ namedScoresCount: { three: 1 } }) },
    ],
    [
      { response: { output: 'left' }, namedScores: { one: 1, two: 0 } },
      { testIdx: 1, promptIdx: 1, response: { output: 'right' }, namedScores: { three: 0.3 } },
    ],
  );
  const [web, cli] = await bothExports(record);
  expect(web).toEqual(cli);
  const [headers, left, right] = cli;
  expect(headers).toEqual([
    ...columns('[echo] first', 'Metric: one', 'Metric: two'),
    ...columns('second', 'Metric: three'),
  ]);
  const json = await table(record.id).query({ format: 'json' }).expect(200);
  expect(json.body.body[0].outputs).toMatchObject([{ text: 'left' }, null]);
  expect(left[0]).toBe('left');
  expect(left.slice(8)).toEqual(Array(7).fill(''));
  expect(right.slice(0, 8)).toEqual(Array(8).fill(''));
  expect(right.slice(8)).toEqual(['right', 'PASS', '1.00', '{"three":0.3}', '0.30', '', '']);
});

it('keeps later comparisons in their own columns when a middle row is missing', async () => {
  const main = await save([first, second], [{ response: { output: 'main' } }]);
  const middle = await save([first], [{ testIdx: 1, response: { output: 'unmatched' } }]);
  const last = await save([first], [{ response: { output: 'last' } }]);
  const comparisonEvalIds = [middle.id, last.id];
  const csv = await table(main.id).query({ comparisonEvalIds, format: 'csv' }).expect(200);
  expect(rows(csv.text)[1]).toEqual([...passed('main'), ...Array(12).fill(''), ...passed('last')]);
  const json = await table(main.id).query({ comparisonEvalIds, format: 'json' }).expect(200);
  expect(json.body.body[0].outputs).toMatchObject([{ text: 'main' }, null, null, { text: 'last' }]);
});

it('preserves structured variables in both exports', async () => {
  const input = { cities: ['Boston', 'Seattle'] };
  const record = await save(
    [first, second],
    [
      {
        promptIdx: 1,
        testCase: { vars: { input } },
        metadata: { sessionIds: ['a', 'b'], strategyId: 'test' },
      },
    ],
    ['input'],
    { redteam: {} },
  );
  for (const [, row] of await bothExports(record)) {
    expect(row.slice(0, 2)).toEqual([JSON.stringify(input), 'a\nb']);
    expect(row).toContain('test');
  }
});

it('writes the CSV header as soon as all columns are known', async () => {
  const record = await save(
    [first],
    [{ testCase: { description: 'first row' } }, { testIdx: 150, response: { output: 'last' } }],
    ['sessionId'],
  );
  const batches = record.fetchResultsBatched.bind(record);
  let read = 0;
  record.fetchResultsBatched = async function* () {
    for await (const batch of batches()) {
      read++;
      yield batch;
    }
  };
  const write = vi.fn();
  await streamEvalCsv(record, { write });
  expect(read).toBe(3);
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining('last'));
});

it('downloads the corresponding comparison row for a search that only matches the primary output', async () => {
  const left = await save(
    [first, second],
    [
      { response: { output: 'before' } },
      { testIdx: 1, promptIdx: 1, response: { output: 'match' } },
      { testIdx: 2, response: { output: 'match left' }, namedScores: { fit: 0.7 } },
      { testIdx: 2, promptIdx: 1, response: { output: 'next' } },
    ],
  );
  const other = await save(
    [second],
    [
      { response: { output: 'wrong' } },
      { testIdx: 1, response: { output: 'compared' } },
      { testIdx: 2, response: { output: 'last' } },
    ],
  );
  const csv = (id: string) =>
    table(left.id).query({ format: 'csv', search: 'match', comparisonEvalIds: id });
  expect(rows((await csv(other.id).expect(200)).text)).toEqual([
    [
      ...columns(`[echo] [${left.id}] first`, 'Metric: fit'),
      ...columns(`[${left.id}] second`),
      ...columns(`[${other.id}] second`),
    ],
    [...Array(7).fill(''), ...passed('match'), ...passed('compared')],
    [
      'match left',
      'PASS',
      '1.00',
      '{"fit":0.7}',
      '0.70',
      '',
      '',
      ...passed('next'),
      ...passed('last'),
    ],
  ]);
  await csv('missing').expect(404, { error: 'Comparison eval not found' });
});

it('discovers late descriptions and legacy metrics, then writes rows before loading the final batch', async () => {
  const legacy = createPromptMetrics({ namedScores: { derived: 5 } });
  Reflect.deleteProperty(legacy, 'namedScoresCount');
  // The second prompt has an authoritative empty count map.
  const record = await save(
    [{ ...first, metrics: legacy }, second],
    [
      { testIdx: 0, response: { output: 'initial' }, namedScores: { early: 1 } },
      { testIdx: 0, promptIdx: 1, namedScores: { stray: 1 } },
      { testIdx: 1, response: { output: 'same batch' } },
      { testIdx: 250, testCase: { description: 'late description' }, namedScores: { late: 0.5 } },
    ],
  );
  let text = '';
  let streamed = false;
  const batches = record.fetchResultsBatched.bind(record);
  record.fetchResultsBatched = async function* () {
    for await (const batch of batches(100)) {
      if (batch[0].testIdx === 250 && text.includes('initial')) {
        streamed = true;
      }
      yield batch;
    }
  };
  await streamEvalCsv(record, {
    write: (chunk) => {
      text += chunk;
    },
  });
  const [header, early, middle, late] = rows(text);
  expect(header[0]).toBe('Description');
  expect(header.filter((h) => h.startsWith('Metric:'))).toEqual(['Metric: early', 'Metric: late']);
  expect(early[0]).toBe('');
  expect(early.slice(5, 7)).toEqual(['1.00', '']);
  expect(middle[1]).toBe('same batch');
  expect(late[0]).toBe('late description');
  expect(late.slice(5, 7)).toEqual(['', '0.50']);
  expect(late.slice(9)).toEqual(Array(6).fill(''));
  expect(streamed).toBe(true);
});

it('keeps scalar provider outputs in downloaded and saved CSV', async () => {
  const record = await save(
    [first],
    [false, true, 0, null, { count: 0 }].map((output, testIdx) => ({
      testIdx,
      response: { output },
    })),
  );
  for (const [, ...rows] of await bothExports(record)) {
    expect(rows.map(([value]) => value)).toEqual(['false', 'true', '0', '', '{"count":0}']);
  }
});

it('keeps late session IDs and error status without exporting private transport errors', async () => {
  const record = await save(
    [first, second],
    [
      { testCase: { description: 'first' } },
      { testIdx: 250, success: false, response: {}, error: 'private credential' },
      {
        testIdx: 251,
        success: false,
        response: { output: 'partial output' },
        error: 'private credential',
      },
      { testIdx: 250, promptIdx: 1, metadata: { sessionId: 'visit' } },
    ],
  );
  const [web, cli] = await bothExports(record);
  expect(web).toEqual(cli);
  expect(cli[2].slice(0, 4)).toEqual(['', 'visit', '', 'ERROR']);
  expect(cli[3].slice(2, 4)).toEqual(['partial output', 'ERROR']);
  expect(cli.flat()).not.toContain('private credential');
});

it('skips empty metadata and keeps numeric session zero in both exports', async () => {
  const record = await save(
    [first, second],
    [
      { promptIdx: 0, metadata: { sessionIds: [''] } },
      { promptIdx: 1, metadata: { sessionId: 0 } },
    ],
  );
  for (const [header, row] of await bothExports(record)) {
    expect(row[header.indexOf('sessionId')]).toBe('0');
  }
});
