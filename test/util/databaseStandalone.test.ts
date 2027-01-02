import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_QUERY_LIMIT } from '../../src/constants';
import { getDb, getDbSignalPath } from '../../src/database';
import { readSignalEvalId } from '../../src/database/signal';
import { evalsTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { ResultFailureReason } from '../../src/types';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import {
  clearStandaloneEvalCache,
  getDatasetFromHash,
  getPrompts,
  getPromptsForTestCasesHash,
  getStandaloneEvals,
  getTestCases,
  hasRecentEvalWithIdPrefix,
  updateResult,
} from '../../src/util/database';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { clearEvalTables } from './evalDb';
import { createTempDir, removeTempDir } from './utils';

const prompt = createCompletedPrompt('hello');
type Config = Parameters<typeof Eval.create>[0];
const create = (config: Config = {}) =>
  Eval.create(config, [prompt], { completedPrompts: [prompt] });
const history = async (limit?: number) =>
  (await getStandaloneEvals({ limit })).map((r) => r.evalId).sort();
const row = async (record: Eval) =>
  (await getStandaloneEvals()).find((r) => r.evalId === record.id)!;
const removeSignal = () => rmSync(getDbSignalPath(), { force: true });
let dir: string;
beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  dir = createTempDir();
  setConfigDirectoryPath(dir);
  await clearEvalTables(clearStandaloneEvalCache);
});
afterEach(() => {
  setConfigDirectoryPath(undefined);
  removeTempDir(dir);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([true, false])(
  'retains the dataset identity on read with variable stripping set to %s',
  async (strip) => {
    vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', String(strip));
    const record = await create({
      tests: [{ vars: { doc: 'https://cdn.example/doc?X-Amz-Signature=short-secret' } }],
    });
    const id = (await Eval.findById(record.id))!.datasetId!;
    expect(id).toBeTruthy();
    const datasets = await getTestCases();
    expect(datasets).toMatchObject([{ id }]);
    expect(JSON.stringify(datasets[0].testCases)).not.toContain('short-secret');
    expect((await getDatasetFromHash(id))?.id).toBe(id);
    const prompts = await getPrompts();
    expect(prompts[0].evals[0].datasetId).toBe(id);
    expect(await getPromptsForTestCasesHash(id)).toEqual(prompts);
    expect(await getPromptsForTestCasesHash('')).toEqual([]);
    expect((await row(record)).datasetId).toBe(id);
  },
);

it('uses the materialized red-team flag and refreshes it on config update', async () => {
  const db = await getDb();
  const nullable = { redteam: null } as unknown as Config;
  const record = await create(nullable);
  expect((await row(record)).isRedteam).toBe(true);
  await db.update(evalsTable).set({ isRedteam: false }).where(eq(evalsTable.id, record.id)).run();
  clearStandaloneEvalCache();
  expect((await row(record)).isRedteam).toBe(false);
  await expect(updateResult('missing-id', nullable)).resolves.toBe(false);
  await expect(updateResult(record.id, nullable)).resolves.toBe(true);
  expect(readSignalEvalId()).toBe(record.id);
  expect((await row(record)).isRedteam).toBe(true);
  await updateResult(record.id, {});
  expect((await row(record)).isRedteam).toBe(false);
});

it.each([
  {
    name: 'underscores in tag names and values',
    first: { tag: { key: 'a_b', value: 'c' }, description: 'same' },
    second: { tag: { key: 'a', value: 'b_c' }, description: 'same' },
  },
  {
    name: 'underscores across tag values and descriptions',
    first: { tag: { key: 'a', value: 'b_c' }, description: 'd' },
    second: { tag: { key: 'a', value: 'b' }, description: 'c_d' },
  },
  {
    name: 'quotes and backslashes in filter values',
    first: { tag: { key: 'a"_b', value: 'c\\d' }, description: 'same' },
    second: { tag: { key: 'a"', value: 'b_c\\d' }, description: 'same' },
  },
])('keeps cached history separate for $name', async ({ first, second }) => {
  const firstEval = await create({
    tags: { [first.tag.key]: first.tag.value },
    description: first.description,
  });
  const secondEval = await create({
    tags: { [second.tag.key]: second.tag.value },
    description: second.description,
  });

  const firstRows = await getStandaloneEvals(first);
  const secondRows = await getStandaloneEvals(second);
  expect(firstRows).toMatchObject([{ evalId: firstEval.id }]);
  expect(secondRows).toMatchObject([{ evalId: secondEval.id }]);

  // A fresh query generates new row UUIDs, so compare the full cached results.
  expect(await getStandaloneEvals(first)).toEqual(firstRows);
  expect(await getStandaloneEvals(second)).toEqual(secondRows);
});

it.each([
  {
    field: 'description',
    config: { description: 'undefined' },
    filter: { description: 'undefined' },
  },
  {
    field: 'tag',
    config: { tags: { undefined: 'undefined' } },
    filter: { tag: { key: 'undefined', value: 'undefined' } },
  },
])('distinguishes an absent $field from literal undefined', async ({ config, filter }) => {
  const matching = await create(config);
  const other = await create({ description: 'other' });
  expect(await history()).toEqual([matching.id, other.id].sort());
  expect(await getStandaloneEvals(filter)).toMatchObject([{ evalId: matching.id }]);
});

it('reuses cached history for equivalent filters but respects smaller row limits', async () => {
  const tags = { team: 'blue' };
  await create({ tags });
  await create({ tags });
  const rows = await getStandaloneEvals({ tag: { key: 'team', value: 'blue' } });
  expect(rows).toHaveLength(2);
  const tag = { value: 'blue', key: 'team' };
  expect(await getStandaloneEvals({ tag, limit: DEFAULT_QUERY_LIMIT })).toEqual(rows);
  expect(await getStandaloneEvals({ tag, limit: 1 })).toHaveLength(1);
});

it('distinguishes an empty description from the literal string null', async () => {
  const matching = await create({ description: 'null' });
  await create({ description: 'other' });
  expect(await getStandaloneEvals({ description: '' })).toHaveLength(2);
  expect(await getStandaloneEvals({ description: 'null' })).toMatchObject([
    { evalId: matching.id },
  ]);
});

it('refreshes history views after creation and copy, publishing the copy ID', async () => {
  const source = await create();
  expect(await history()).toEqual([source.id]);
  expect(await history(5)).toEqual([source.id]);
  const second = await create();
  const ids = [source.id, second.id].sort();
  expect(await history()).toEqual(ids);
  expect(await history(5)).toEqual(ids);
  const copy = await (await Eval.findById(source.id))!.copy('copy');
  expect(readSignalEvalId()).toBe(copy.id);
  expect(await history()).toEqual([...ids, copy.id].sort());
});

it('refreshes cached history and publishes a scoped update for direct saves and prompt changes', async () => {
  const created = await create({ description: 'original' });
  const record = (await Eval.findById(created.id))!;
  expect(await row(record)).toMatchObject({ description: 'original', raw: 'hello' });
  record.config.description = 'edited';
  removeSignal();
  await record.save();
  expect(readSignalEvalId()).toBe(record.id);
  expect((await row(record)).description).toBe('edited');
  removeSignal();
  const prompts = [{ raw: 'Summarize {{article}}', label: 'Summary', provider: 'test-provider' }];
  const local = new Eval({}, { id: record.id });
  await local.addPrompts(prompts);
  expect(local.prompts).toMatchObject(prompts);
  expect((await Eval.findById(record.id))?.prompts[0].raw).toBe('hello');
  expect(existsSync(getDbSignalPath())).toBe(false);
  await record.addPrompts(prompts);
  expect((await Eval.findById(record.id))?.prompts).toMatchObject(prompts);
  expect(readSignalEvalId()).toBe(record.id);
  expect((await row(record)).raw).toBe('Summarize {{article}}');
});

const failedPlugin = (pluginId: string) =>
  createEvaluateResult({
    testCase: { metadata: { pluginId } },
    failureReason: ResultFailureReason.ASSERT,
    success: false,
    score: 0,
  });

it('recomputes plugin counts after each appended and uploaded result', async () => {
  const record = await create();
  const counts = async () => (await row(record)).pluginFailCount;
  expect(await counts()).toEqual({});
  removeSignal();
  await record.addResult(failedPlugin('added'));
  expect(readSignalEvalId()).toBe(record.id);
  expect(await counts()).toEqual({ added: 1 });
  removeSignal();
  await record.setResults([
    await EvalResult.createFromEvaluateResult(
      record.id,
      { ...failedPlugin('uploaded'), testIdx: 1 },
      { persist: false },
    ),
  ]);
  expect(readSignalEvalId()).toBe(record.id);
  expect(await counts()).toEqual({ added: 1, uploaded: 1 });
});

it('refreshes cached plugin counts on direct insert and edit', async () => {
  const record = await create();
  const result = await EvalResult.createFromEvaluateResult(record.id, failedPlugin('policy'), {
    persist: false,
  });
  expect((await row(record)).pluginFailCount).toEqual({});
  await result.save();
  expect((await row(record)).pluginFailCount).toEqual({ policy: 1 });
  result.success = true;
  result.score = 1;
  result.failureReason = ResultFailureReason.NONE;
  await result.save();
  expect((await row(record)).pluginFailCount).toEqual({ policy: 0 });
});

it('reads sanitized dataset config without loading result rows (#11989)', async () => {
  const test = { description: 'hello', vars: { name: 'Ada' }, metadata: { topic: 'greeting' } };
  const record = await create({ tests: [test], env: { PROMPTFOO_STRIP_METADATA: 'true' } });
  expect((await Eval.findById(record.id))?.config.tests).toEqual([test]);
  const different = createCompletedPrompt('different');
  const older = await Eval.create({ tests: [test] }, [prompt], {
    createdAt: new Date(1),
    completedPrompts: [prompt, different, { ...different, label: 'duplicate' }],
  });
  const file = vi.spyOn(Eval.prototype, 'toResultsFile');
  const rows = vi.spyOn(EvalResult, 'findManyByEvalId');
  const datasets = await getTestCases();
  expect(datasets).toMatchObject([
    {
      count: 2,
      recentEvalId: record.id,
      recentEvalDate: new Date(record.createdAt),
      prompts: [
        { evalId: record.id, prompt },
        { evalId: older.id, prompt: different },
      ],
    },
  ]);
  expect(datasets[0].testCases).toEqual([{ description: 'hello', vars: { name: 'Ada' } }]);
  expect(file).not.toHaveBeenCalled();
  expect(rows).not.toHaveBeenCalled();
});

it('migration 0024 repairs only stale flags, distinguishing null redteam from a missing key', async () => {
  const db = await getDb();
  for (const [id, config, flag] of [
    ['regular', {}, true],
    ['nullable', { redteam: null }, false],
    ['object', { redteam: {} }, false],
    ['correct', { redteam: {} }, true],
  ] as const) {
    await db
      .insert(evalsTable)
      .values({ id, config: config as Config, results: {}, isRedteam: flag })
      .run();
  }
  const sql = readFileSync(
    path.join(__dirname, '../../drizzle/0024_repair_eval_redteam_flags.sql'),
    'utf8',
  );
  expect((await db.run(sql)).rowsAffected).toBe(3);
  expect((await db.run(sql)).rowsAffected).toBe(0);
  expect(await db.all('SELECT id,is_redteam FROM evals ORDER BY id')).toEqual([
    { id: 'correct', is_redteam: 1 },
    { id: 'nullable', is_redteam: 1 },
    { id: 'object', is_redteam: 1 },
    { id: 'regular', is_redteam: 0 },
  ]);
});

it('keeps prompt membership order and the latest date across timestamp formats', async () => {
  const older = await create();
  const newer = await create();
  const db = await getDb();
  await db.run(sql`UPDATE evals SET created_at = '2000-01-01 00:00:00' WHERE id = ${older.id}`);

  const [group] = await getPrompts();
  expect(group.evals.map(({ id }) => id)).toEqual([older.id, newer.id]);
  expect(group.count).toBe(2);
  expect(group.recentEvalId).toBe(older.id);
  expect(group.recentEvalDate).toEqual(new Date(newer.createdAt));
});

it('matches literal, case-sensitive prefixes within the 100 most recent IDs', async () => {
  const db = await getDb();
  await db.insert(evalsTable).values(
    Array.from({ length: 101 }, (_, index) => ({
      id: `Eval-${index}-fixture`,
      createdAt: index,
      config: {},
      results: {},
    })),
  );

  expect(await hasRecentEvalWithIdPrefix('Eval-0-fixture')).toBe(false);
  expect(await hasRecentEvalWithIdPrefix('Eval-1-fix')).toBe(true);
  expect(await hasRecentEvalWithIdPrefix('Eval-100-fixture')).toBe(true);
  expect(await hasRecentEvalWithIdPrefix('eval-1-fix')).toBe(false);
  expect(await hasRecentEvalWithIdPrefix('Eval-%')).toBe(false);
});

it('checks IDs without decoding unrelated payloads or timestamps', async () => {
  const db = await getDb();
  await db.insert(evalsTable).values({ id: 'target', results: {}, config: {} });
  await db.run(sql`INSERT INTO evals (id, created_at, results, config) VALUES
      ('broken-json', 1, '{', '{'), ('invalid-date', 9000000000000000, '{}', '{}')`);

  expect(await hasRecentEvalWithIdPrefix('target')).toBe(true);
});
