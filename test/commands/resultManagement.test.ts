import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import confirm from '@inquirer/confirm';
import { createClient } from '@libsql/client/node';
import { Command } from 'commander';
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { deleteCommand } from '../../src/commands/delete';
import { listCommand } from '../../src/commands/list';
import { showCommand } from '../../src/commands/show';
import { DEFAULT_QUERY_LIMIT } from '../../src/constants';
import { getDb } from '../../src/database/index';
import { evalsTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createPromptMetrics,
} from '../factories/eval';
import { clearEvalTables } from '../util/evalDb';
import type { SQLiteInsertValue } from 'drizzle-orm/sqlite-core';

vi.mock('@inquirer/confirm', () => ({ default: vi.fn() }));
vi.mock('../../src/telemetry');

const id = (str: string) => createHash('sha256').update(str).digest('hex');
const short = (str: string) => str.slice(0, 6);
const dataset = (city: string) => [{ vars: { city } }];
const rome = id(JSON.stringify(dataset('Rome')));
const oslo = id(JSON.stringify(dataset('Oslo')));
const earlier = id('Earlier');
const first = id('First');
const better = id('Better');

async function save(name: string, city: string, time: number, ...labels: string[]) {
  const prompts = labels.map((text, index) =>
    createCompletedPrompt(text, {
      metrics: createPromptMetrics({
        score: index ? 0.875 : 0,
        testPassCount: 1,
        testFailCount: 2,
        testErrorCount: 1,
      }),
    }),
  );
  const config = { description: name + ' run', tests: dataset(city) };
  const evaluation = await Eval.create(config, prompts, {
    id: name,
    author: null,
    createdAt: new Date(time),
    completedPrompts: prompts,
    vars: ['city'],
  });
  for (const [promptIdx, prompt] of prompts.entries()) {
    await evaluation.addResult(
      createEvaluateResult({
        prompt,
        promptIdx,
        vars: { city },
        testCase: config.tests[0],
        response: { output: city + ' reply' },
      }),
    );
  }
  return evaluation;
}

async function seed() {
  await save('eval-a', 'Rome', 1000, 'Earlier');
  await save('eval-b', 'Oslo', 2000, 'First', 'Better');
}

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  await clearEvalTables();
  const saved = process.exitCode;
  onTestFinished(() => {
    process.exitCode = saved;
    vi.restoreAllMocks();
  });
});

async function run(...args: string[]) {
  const program = new Command();
  listCommand(program);
  showCommand(program);
  deleteCommand(program);
  const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
  const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  process.exitCode = 0;
  try {
    await program.parseAsync(args, { from: 'user' });
    const lines = info.mock.calls.map(([text]) => stripVTControlCharacters(String(text)));
    return {
      code: process.exitCode,
      lines,
      stdout: lines.join('\n'),
      stderr: error.mock.calls.map(([text]) => text).join('\n'),
    };
  } finally {
    info.mockRestore();
    error.mockRestore();
  }
}

async function ok(...args: string[]) {
  const result = await run(...args);
  expect(result.code, result.stderr).toBe(0);
  return result;
}

it.each([
  ['evals', ['eval-b', 'eval-a'], ['eval-b']],
  ['prompts', [earlier, better], [better]],
  ['datasets', [oslo, rome], [oslo]],
] as const)(
  'prints only full %s IDs in script output, honoring the display limit',
  async (kind, all, latest) => {
    await save('eval-a', 'Rome', 1000, 'Earlier');
    await save('eval-b', 'Oslo', 2000, 'Better');
    expect((await ok('list', kind, '--ids-only')).lines).toEqual(all);
    expect((await ok('list', kind, '--ids-only', '-n', '1')).lines).toEqual(latest);
  },
);

it('prints a full generated eval ID in all three tables', async () => {
  const evalId = 'eval-Ab12Cd-2026-07-30T11:35:27';
  await save(evalId, 'Rome', 1000, 'Earlier');
  for (const kind of ['evals', 'prompts', 'datasets']) {
    expect((await ok('list', kind)).stdout, kind).toContain(evalId);
  }
});

it('lists the oldest eval first with its prompt and variable names', async () => {
  await seed();
  const { stdout } = await ok('list', 'evals');
  expect(stdout).toMatch(new RegExp('eval-a.*eval-a run.*' + short(earlier) + '.*city'));
  expect(stdout).toContain('eval-b run');
  expect(stdout.indexOf('eval-a')).toBeLessThan(stdout.indexOf('eval-b'));
  expect(stdout).toContain('promptfoo show eval');
});

it('shows usage count and most recent run for a shared prompt and the best prompt for a dataset', async () => {
  await save('eval-0', 'Oslo', 500, 'First');
  await save('eval-a', 'Oslo', 1000, 'First');
  await save('eval-b', 'Oslo', 2000, 'First', 'Better');
  const prompts = (await ok('list', 'prompts')).stdout;
  expect(prompts).toMatch(new RegExp(short(first) + '.*First.*3.*eval-b'));
  expect(prompts).toMatch(new RegExp(short(better) + '.*Better.*1.*eval-b'));
  const datasets = (await ok('list', 'datasets')).stdout;
  expect(datasets).toMatch(new RegExp(short(oslo) + '.*' + short(better) + '.*3.*2.*eval-b'));
});

it('limits prompt text to a 100-character preview while retaining the full ID in script output', async () => {
  const prompt = '@ '.repeat(55);
  await save('eval-a', 'Rome', 1000, prompt);
  const table = (await ok('list', 'prompts')).stdout;
  expect(table.match(/@/g)).toHaveLength(50);
  expect(table).toContain('...');
  expect(table).toContain('promptfoo show prompt');
  expect((await ok('list', 'prompts', '--ids-only')).lines).toEqual([id(prompt)]);
});

it('propagates failed database reads for each kind of ID listing', async () => {
  const db = await getDb();
  await db.run('ALTER TABLE evals RENAME TO unavailable');
  try {
    for (const kind of ['evals', 'prompts', 'datasets']) {
      await expect(run('list', kind, '--ids-only')).rejects.toThrow(/evals/);
    }
  } finally {
    await db.run('ALTER TABLE unavailable RENAME TO evals');
  }
});

it.each([['show'], ['show', 'eval']])(
  '%s selects a specified run or defaults to the latest',
  async (...command) => {
    await seed();
    const latest = (await ok(...command)).stdout;
    expect(latest).toContain('Eval eval-b');
    expect(latest).toContain('Oslo reply');
    expect(latest).toContain('2 prompts');
    expect(latest).not.toContain('Rome reply');
    const chosen = (await ok(...command, 'eval-a')).stdout;
    expect(chosen).toContain('Rome reply');
    expect(chosen).not.toContain('Oslo reply');
  },
);

it('selects a recent eval when its id is also a prompt hash prefix', async () => {
  await seed();
  const prefix = short(earlier);
  await save(prefix, 'Paris', 3000, 'Collision');
  expect((await ok('show', prefix)).stdout).toContain('Paris reply');
  await ok('delete', prefix);
  expect((await ok('show', prefix)).lines).toContain('Prompt ' + prefix);
});

it.each(['prompt', 'dataset'])(
  'shows %s matches for short and full IDs and includes errors in the pass rate',
  async (kind) => {
    await seed();
    const [hash, link] = kind === 'prompt' ? [better, oslo] : [oslo, better];
    for (const args of [[short(hash)], [kind, hash]]) {
      const output = (await ok('show', ...args)).stdout;
      const heading = kind === 'prompt' ? 'Prompt ' : 'Dataset ';
      expect(output.split('\n')).toContain(heading + args.at(-1));
      expect(output).toMatch(
        new RegExp(
          'eval-b.*' + short(link) + '.*0\\.88.*25\\.00%.*1.*2 \\(' + String.raw`\+1 errors\)`,
        ),
      );
      expect(output).not.toContain('eval-a');
      if (kind === 'prompt') {
        expect(output).toContain('Better');
      }
    }
  },
);

async function insertHistory(rows: SQLiteInsertValue<typeof evalsTable>[]) {
  const db = await getDb();
  for (let offset = 0; offset < rows.length; offset += 50) {
    await db
      .insert(evalsTable)
      .values(rows.slice(offset, offset + 50))
      .run();
  }
}

it('keeps the usage window at the latest match when unrelated evals move it across pages', async () => {
  await save('latest', 'Rome', 1000, 'Earlier', 'One');
  await save('middle', 'Rome', 999, 'Earlier', 'Two');
  await save('lastin', 'Rome', 901, 'Earlier', 'Three');
  await save('beyond', 'Rome', 900, 'Earlier', 'Four');
  const unrelated = (time: number) => ({
    id: 'other-' + time,
    createdAt: time,
    results: {},
    config: { tests: dataset('Oslo') },
    prompts: [createCompletedPrompt('Other')],
  });
  // The oldest included use is 99 evals behind the newest one.
  await insertHistory(Array.from({ length: 97 }, (_, i) => unrelated(902 + i)));
  await insertHistory(Array.from({ length: 98 }, (_, i) => unrelated(1001 + i)));
  for (const rank of [99, 100, 101]) {
    if (rank > 99) {
      await insertHistory([unrelated(1000 + rank)]);
    }
    for (const hash of [earlier, rome]) {
      const { stdout } = await ok('show', short(hash));
      expect.soft(stdout, String(rank)).toContain('latest');
      expect.soft(stdout, String(rank)).toContain('middle');
      expect.soft(stdout, String(rank)).toContain('lastin');
      expect.soft(stdout, String(rank)).not.toContain('beyond');
    }
  }
});

it('finds prompts and datasets in older evaluations without changing list limits', async () => {
  await save('eval-old', 'Rome', 1000, 'Earlier');
  await save('anchor-tied', 'Paris', 2000, 'Tied');

  // Seed two full pages of newer evaluations with the same timestamp.
  // Using the persisted eval metadata is sufficient for the show/query path.
  const newerPrompt = createCompletedPrompt('Newer');
  const rows = Array.from({ length: DEFAULT_QUERY_LIMIT * 2 }, (_, index) => ({
    id: 'newer-' + String(index).padStart(3, '0'),
    createdAt: 2000,
    results: {},
    config: { tests: dataset('Oslo') },
    prompts: [newerPrompt],
  }));
  await insertHistory(rows);

  expect((await ok('list', 'prompts', '--ids-only')).lines).not.toContain(earlier);
  expect((await ok('list', 'datasets', '--ids-only')).lines).not.toContain(rome);
  for (const [kind, hash, source] of [
    ['prompt', earlier, 'eval-o'],
    ['dataset', rome, 'eval-o'],
    ['prompt', id('Tied'), 'anchor'],
    ['dataset', id(JSON.stringify(dataset('Paris'))), 'anchor'],
  ] as const) {
    for (const value of [hash, short(hash)]) {
      for (const args of [
        ['show', kind, value],
        ['show', value],
      ]) {
        const result = await run(...args);
        expect.soft(result.code, args.join(' ') + ': ' + result.stderr).toBe(0);
        const heading = kind === 'prompt' ? 'Prompt ' : 'Dataset ';
        expect.soft(result.lines).toContain(heading + value);
        expect.soft(result.stdout).toContain(source);
      }
    }
  }
});

it('finds resources past a legacy text timestamp cursor and into integer timestamps', async () => {
  const db = await getDb();
  const timestamp = '2020-01-02 03:04:05';
  // SQLite's INTEGER-affinity column still accepts text, as produced by CURRENT_TIMESTAMP.
  const rows = Array.from({ length: DEFAULT_QUERY_LIMIT * 2 + 1 }, (_, index) => ({
    id: 'legacy-' + String(index).padStart(3, '0'),
    createdAt: sql`${timestamp}`,
    results: {},
    config: { tests: dataset('Legacy ' + index) },
    prompts: [createCompletedPrompt('Legacy ' + index)],
  }));
  await insertHistory(rows);
  await save('integer-old', 'Rome', 1000, 'Earlier');

  // Include a row written using the schema default, rather than a JS Date.
  await db
    .insert(evalsTable)
    .values({
      id: 'legacy-default',
      results: {},
      config: { tests: dataset('Default') },
      prompts: [createCompletedPrompt('Default')],
    })
    .run();

  const storageType = sql<string>`typeof(${evalsTable.createdAt})`;
  expect(
    await db
      .select({ type: storageType, count: sql<number>`count(*)` })
      .from(evalsTable)
      .groupBy(storageType)
      .orderBy(storageType)
      .all(),
  ).toEqual([
    { type: 'integer', count: 1 },
    { type: 'text', count: DEFAULT_QUERY_LIMIT * 2 + 2 },
  ]);

  // Inspect page IDs directly: a lookup could otherwise succeed while skipping
  // some legacy rows, especially when its resource also exists in numeric rows.
  const page1 = await Eval.getManyPage(DEFAULT_QUERY_LIMIT);
  const page2 = await Eval.getManyPage(DEFAULT_QUERY_LIMIT, page1.nextCursor);
  const page3 = await Eval.getManyPage(DEFAULT_QUERY_LIMIT, page2.nextCursor);
  const emptyPage = await Eval.getManyPage(DEFAULT_QUERY_LIMIT, page3.nextCursor);
  const expected = ['legacy-default', ...rows.map(({ id }) => id).reverse(), 'integer-old'];
  expect(page1.evals.map(({ id }) => id)).toEqual(expected.slice(0, DEFAULT_QUERY_LIMIT));
  expect(page2.evals.map(({ id }) => id)).toEqual(
    expected.slice(DEFAULT_QUERY_LIMIT, DEFAULT_QUERY_LIMIT * 2),
  );
  expect(page3.evals.map(({ id }) => id)).toEqual(expected.slice(DEFAULT_QUERY_LIMIT * 2));
  expect(page1.nextCursor?.createdAt).toBe(timestamp);
  expect(page2.nextCursor?.createdAt).toBe(timestamp);
  expect(page3.nextCursor?.createdAt).toBe(1000);
  expect(emptyPage).toEqual({ evals: [], nextCursor: undefined });
  expect((await ok('list', 'evals', '--ids-only')).lines).toEqual(
    expected.slice(0, DEFAULT_QUERY_LIMIT),
  );

  for (const [label, city] of [
    ['Default', 'Default'],
    ['Legacy 200', 'Legacy 200'],
    ['Legacy 100', 'Legacy 100'],
    ['Legacy 0', 'Legacy 0'],
    ['Earlier', 'Rome'],
  ]) {
    for (const [kind, hash] of [
      ['prompt', id(label)],
      ['dataset', id(JSON.stringify(dataset(city)))],
    ]) {
      for (const args of [
        ['show', kind, hash],
        ['show', short(hash)],
      ]) {
        const result = await run(...args);
        expect.soft(result.code, args.join(' ') + ': ' + result.stderr).toBe(0);
        expect
          .soft(result.lines)
          .toContain((kind === 'prompt' ? 'Prompt ' : 'Dataset ') + args.at(-1));
      }
    }
  }
});

it('skips non-text prompt payloads when bare show searches past a recent dataset', async () => {
  await insertHistory([
    {
      id: 'older',
      createdAt: 1000,
      results: {},
      config: { tests: dataset('Rome') },
      prompts: sql`json('[{"raw":{"role":"user"}},{"raw":"Earlier"}]')`,
    },
  ]);
  await insertHistory(
    Array.from({ length: DEFAULT_QUERY_LIMIT }, (_, i) => ({
      id: 'recent-' + i,
      createdAt: 2000,
      results: {},
      config: { tests: dataset('Oslo') },
      prompts: [createCompletedPrompt('Newer')],
    })),
  );
  expect((await ok('show', short(oslo))).lines).toContain('Dataset ' + short(oslo));
  expect((await ok('show', 'prompt', earlier)).stdout).toContain('older');
  expect((await ok('show', 'dataset', rome)).stdout).toContain(short(earlier));
});

it.each([
  { tests: dataset('Rome'), legacyTests: [], matches: false },
  { tests: [], legacyTests: undefined, matches: false },
  { tests: [], legacyTests: [], matches: true },
])(
  'extends dataset $tests past file-based scenarios with tests $legacyTests',
  async ({ tests, legacyTests, matches }) => {
    const hash = id(JSON.stringify(tests));
    const legacy = { tests: legacyTests, scenarios: 'file://scenarios.yaml' };
    await insertHistory([
      {
        id: 'target',
        createdAt: 1000,
        results: {},
        config: { tests },
        prompts: [createCompletedPrompt('Earlier')],
      },
      ...Array.from({ length: DEFAULT_QUERY_LIMIT - 1 }, (_, i) => ({
        id: 'other-' + i,
        createdAt: i === 0 ? 1001 : 999,
        results: {},
        config: { tests: dataset('Oslo') },
      })),
      {
        id: 'legacy-scenarios',
        createdAt: 998,
        results: {},
        config: sql`${JSON.stringify(legacy)}`,
        prompts: [createCompletedPrompt('Legacy')],
      },
    ]);

    expect((await ok('list', 'datasets', '--ids-only')).lines).toContain(hash);
    for (const args of [['dataset', hash], [short(hash)]]) {
      const { stdout } = await ok('show', ...args);
      expect(stdout).toContain('target');
      expect(stdout.includes('legacy')).toBe(matches);
    }
  },
);

it.each(['config', 'prompts'])(
  'keeps paging past malformed historical %s JSON without losing a recent dataset',
  async (column) => {
    await save('newest', 'Oslo', 3000, 'Latest');
    await save('oldest', 'Rome', 1, 'Earlier');
    // A whole damaged second page must still advance the cursor to the third.
    await insertHistory(
      Array.from({ length: 2 * DEFAULT_QUERY_LIMIT - 1 }, (_, i) => ({
        id: 'other-' + i,
        createdAt: 2000 - i,
        results: {},
        config: {},
        ...(i >= DEFAULT_QUERY_LIMIT - 1 && { [column]: sql`'{'` }),
      })),
    );

    expect((await ok('show', short(oslo))).stdout).toContain('newest');
    expect((await ok('show', 'prompt', earlier)).stdout).toContain('oldest');
    expect((await ok('show', 'dataset', rome)).stdout).toContain('oldest');
  },
);

it('can look past an unparseable legacy timestamp', async () => {
  await seed();
  await insertHistory([{ id: 'broken-date', createdAt: sql`'unknown'`, results: {}, config: {} }]);
  expect((await ok('show', 'prompt', earlier)).stdout).toContain('eval-a');
  expect((await ok('show', 'dataset', rome)).stdout).toContain('eval-a');
});

it('uses an ordered range seek even when evaluation timestamps tie', async () => {
  const db = await getDb();
  const rows = Array.from({ length: DEFAULT_QUERY_LIMIT * 2 + 1 }, (_, index) => ({
    id: 'seek-' + String(index).padStart(3, '0'),
    createdAt: 1000,
    results: {},
    config: {},
    prompts: [],
  }));
  await insertHistory(rows);

  const firstPage = await Eval.getManyPage(DEFAULT_QUERY_LIMIT);
  expect(firstPage.nextCursor?.id).toBe('seek-101');

  // Inspect the query actually issued by the page method, not a duplicate SQL
  // statement or a wall-clock threshold that would be flaky in CI.
  const execute = vi.spyOn(db.$client, 'execute');
  const secondPage = await Eval.getManyPage(DEFAULT_QUERY_LIMIT, firstPage.nextCursor);
  expect(secondPage.evals.map(({ id }) => id)).toEqual(
    rows
      .slice(1, DEFAULT_QUERY_LIMIT + 1)
      .map(({ id }) => id)
      .reverse(),
  );
  const [statement, args] = execute.mock.calls[0];
  execute.mockRestore();
  const query = typeof statement === 'string' ? { sql: statement, args } : statement;
  // EXPLAIN can retain a schema lock in the shared in-memory test database.
  // Use a private connection with the real migrated table/index definitions.
  const schema = await db.$client.execute(
    "SELECT sql FROM sqlite_master WHERE tbl_name = 'evals' AND type IN ('table', 'index') AND sql IS NOT NULL ORDER BY type DESC",
  );
  const planner = createClient({ url: ':memory:' });
  try {
    for (const row of schema.rows) {
      await planner.execute(String(row.sql));
    }
    const plan = await planner.execute({
      sql: 'EXPLAIN QUERY PLAN ' + query.sql,
      args: query.args,
    });
    const details = plan.rows.map(({ detail }) => String(detail)).join('\n');
    expect(details).toMatch(/SEARCH .*\(created_at,\s*id\)/i);
    expect(details).not.toMatch(/MULTI-INDEX OR|USE TEMP B-TREE/i);
  } finally {
    planner.close();
  }
});

it('routes full IDs from the recent eval list consistently when timestamps tie', async () => {
  const boundaryId = 'tie-101';
  await save(boundaryId, 'Paris', 2000, 'Latest');
  const rows = Array.from({ length: DEFAULT_QUERY_LIMIT * 2 + 1 }, (_, index) => ({
    id: 'tie-' + String(DEFAULT_QUERY_LIMIT * 2 - index).padStart(3, '0'),
    createdAt: 2000,
    results: {},
    config: { tests: dataset('Oslo') },
    prompts: [createCompletedPrompt('Tied')],
  })).filter(({ id }) => id !== boundaryId);
  await insertHistory(rows);
  const listed = (await ok('list', 'evals', '--ids-only')).lines;
  expect(listed).toHaveLength(DEFAULT_QUERY_LIMIT);
  expect(listed[0]).toBe('tie-200');
  expect((await Eval.latest())?.id).toBe(listed[0]);
  expect(listed.at(-1)).toBe(boundaryId);
  expect(listed).not.toContain('tie-000');

  const shown = await run('show', boundaryId);
  expect.soft(shown.code, shown.stderr).toBe(0);
  expect.soft(shown.stdout).toContain('Paris reply');
  const deleted = await run('delete', boundaryId);
  expect.soft(deleted.code, deleted.stderr).toBe(0);
  expect.soft(await Eval.findById(boundaryId)).toBeUndefined();
  expect(await Eval.findById('tie-000')).toBeDefined();
  // Preserve the existing default recent-only bare-delete window.
  expect((await run('delete', 'tie-000')).code).toBe(1);
});

it.each([
  ['show', 'missing'],
  ['show', 'prompt', 'missing'],
  ['show', 'dataset', 'missing'],
  ['show', 'eval', 'missing'],
  ['delete', 'missing'],
  ['delete', 'eval', 'missing'],
])('reports a missing resource for %s %s', async (...args) => {
  await seed();
  expect(await run(...args)).toMatchObject({ code: 1, stderr: expect.stringContaining('missing') });
  expect(await Eval.findById('eval-a')).toBeDefined();
});

it.each([['show'], ['show', 'eval'], ['delete', 'eval', 'latest']])(
  '%s reports an empty database',
  async (...args) => {
    expect(await run(...args)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('No eval'),
    });
  },
);

it.each([
  [['eval-a'], 'eval-b'],
  [['eval', 'eval-a'], 'eval-b'],
  [['eval', 'latest'], 'eval-a'],
] as const)('delete %j removes only the selected run', async (args, keep) => {
  await seed();
  const removed = keep === 'eval-a' ? 'eval-b' : 'eval-a';
  expect((await ok('delete', ...args)).stdout).toContain(removed);
  expect((await Eval.getMany()).map((row) => row.id)).toEqual([keep]);
});

it('keeps every run after declining delete all and clears them after confirmation', async () => {
  await seed();
  vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await ok('delete', 'eval', 'all');
  expect((await Eval.getMany()).map((row) => row.id)).toEqual(['eval-b', 'eval-a']);
  await ok('delete', 'eval', 'all');
  expect(await Eval.getMany()).toEqual([]);
});

it('reports a failed deletion and leaves the run readable', async () => {
  await seed();
  const db = await getDb();
  await db.run(
    "CREATE TRIGGER fail_delete BEFORE DELETE ON evals BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );
  try {
    expect(await run('delete', 'eval', 'eval-a')).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('eval-a'),
    });
    expect((await ok('show', 'eval-a')).stdout).toContain('Rome reply');
  } finally {
    await db.run('DROP TRIGGER fail_delete');
  }
});
