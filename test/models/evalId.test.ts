import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { importCommand } from '../../src/commands/import';
import { getDb } from '../../src/database/index';
import { runDbMigrations } from '../../src/migrate';
import Eval, { EvalQueries } from '../../src/models/eval';
import { generateIdFromPrompt } from '../../src/models/prompt';
import * as ids from '../../src/util/createHash';
import {
  deleteAllEvals,
  getStandaloneEvals,
  writeResultsToDatabase,
} from '../../src/util/database';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';
import { createTempDir, removeTempDir } from '../util/utils';

const first = new Date('2026-01-01T00:00:00.001Z');
const next = new Date('2026-01-01T00:00:00.002Z');
const originalConfig = { description: 'original', tests: [{ vars: { input: 'original' } }] };
const newConfig = { description: 'new', tests: [{ vars: { input: 'new' } }] };

beforeAll(() => runDbMigrations());

function forceIdCollision() {
  vi.spyOn(ids, 'randomSequence')
    .mockReturnValueOnce('Ab1')
    .mockReturnValueOnce('Ab1')
    .mockReturnValue('Cd2');
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await deleteAllEvals();
});

it.each([
  ['Eval.create', async () => (await Eval.create(newConfig, [], { createdAt: next })).id],
  ['legacy results', () => writeResultsToDatabase(createEvaluateSummaryV2(), newConfig, next)],
] as const)(
  'keeps concurrent evals and their datasets distinct in %s after an ID collision',
  async (_, save) => {
    forceIdCollision();
    const [original, id] = await Promise.all([
      Eval.create(originalConfig, [], { createdAt: first }),
      save(),
    ]);

    expect(id).not.toBe(original.id);
    for (const [key, at, config] of [
      [original.id, first, originalConfig],
      [id, next, newConfig],
    ] as const) {
      expect(await Eval.findById(key)).toMatchObject({
        createdAt: at.getTime(),
        config,
        datasetId: ids.sha256(JSON.stringify(config.tests)),
      });
    }
  },
);

it('retries a generated ID collision on import --new-id for a legacy table', async () => {
  forceIdCollision();
  const dir = createTempDir();
  const exitCode = process.exitCode;
  onTestFinished(() => {
    process.exitCode = exitCode;
    removeTempDir(dir);
  });
  const file = path.join(dir, 'legacy.json');
  const original = await Eval.create(originalConfig, [], { createdAt: first });
  const results = createEvaluateSummaryV2({ timestamp: next.toISOString() });
  writeFileSync(file, JSON.stringify({ evalId: original.id, config: newConfig, results }));

  const program = new Command();
  importCommand(program);
  await program.parseAsync(['import', file, '--new-id'], { from: 'user' });

  expect(await Eval.getMany()).toMatchObject([
    { createdAt: next.getTime(), config: newConfig },
    { id: original.id, createdAt: first.getTime(), config: originalConfig },
  ]);
});

it('copies only the 17,000 prompt links belonging to the source evaluation', async () => {
  const source = await Eval.create({}, [], { id: 'source' });
  await Eval.create({}, [createCompletedPrompt()], { id: 'sibling' });

  // Binding both IDs per link in one INSERT would exceed SQLite's 32,766-variable limit.
  const promptIds = Array.from({ length: 17_000 }, (_, i) => `prompt-${i}`);
  const rows = sql`json_each(${JSON.stringify(promptIds)})`;
  const db = await getDb();
  await db.run(sql`INSERT OR IGNORE INTO prompts (id, prompt) SELECT value, value FROM ${rows}`);
  await db.run(
    sql`INSERT INTO evals_to_prompts (eval_id, prompt_id) SELECT ${source.id}, value FROM ${rows}`,
  );

  const copy = await source.copy();
  expect(copy.description).toBe('Evaluation (Copy)');
  const links = await db.all<{ id: string }>(
    sql`SELECT prompt_id AS id FROM evals_to_prompts WHERE eval_id = ${copy.id} ORDER BY prompt_id`,
  );
  expect(links.map((link) => link.id)).toEqual(promptIds.sort());
});

it('links a copy to the original prompt, dataset and tag after a generated ID collision', async () => {
  forceIdCollision();
  vi.useFakeTimers({ toFake: ['Date'], now: first });
  const prompt = createCompletedPrompt();
  const config = { ...originalConfig, tags: { suite: 'sample' } };
  const durations = { durationMs: 30, generationDurationMs: 10, evaluationDurationMs: 20 };
  const original = await Eval.create(config, [prompt], durations);
  await original.addPrompts([prompt]);
  original.config.description = 'Renamed';
  const copy = await original.copy('copied');
  expect(copy.id).not.toBe(original.id);
  expect(copy.description).toBe('copied');
  expect(await getStandaloneEvals({ description: 'copied' })).toMatchObject([{ evalId: copy.id }]);
  expect((await Eval.findById(original.id))?.description).toBe('original');
  expect((await copy.toEvaluateSummary()).stats).toMatchObject(durations);
  const tagged = await getStandaloneEvals({ tag: { key: 'suite', value: 'sample' } });
  expect(tagged).toHaveLength(2);
  for (const evalId of [original.id, copy.id]) {
    expect(tagged.find((row) => row.evalId === evalId)).toMatchObject({
      promptId: generateIdFromPrompt(prompt),
      datasetId: ids.sha256(JSON.stringify(config.tests)),
    });
  }
});

it('keeps an exported legacy summary intact after copying and deleting its source', async () => {
  forceIdCollision();
  vi.useFakeTimers({ toFake: ['Date'], now: first });
  const sourceId = await writeResultsToDatabase(createEvaluateSummaryV2(), originalConfig, first);
  const source = (await Eval.findById(sourceId))!;
  const original = await source.toResultsFile();
  const copy = await source.copy(originalConfig.description);
  expect(copy.id).not.toBe(sourceId);
  await source.delete();
  expect(await Eval.findById(sourceId)).toBeUndefined();
  const saved = (await Eval.findById(copy.id))!;
  expect(await saved.toResultsFile()).toEqual(original);
  expect(await saved.getResultsCount()).toBe(1);
});

it('rejects a duplicate caller-supplied ID without renaming either record', async () => {
  const opts = { id: 'requested' };
  await Eval.create(originalConfig, [], opts);
  await expect(Eval.create(newConfig, [], opts)).rejects.toThrow();
  expect(await Eval.getMany()).toMatchObject([{ id: opts.id, config: originalConfig }]);
});

it('fails without changing the original when the ID generator keeps colliding', async () => {
  vi.spyOn(ids, 'randomSequence').mockReturnValue('Ab1');
  const original = await Eval.create(originalConfig, [], { createdAt: first });
  await expect(Eval.create(newConfig, [], { createdAt: next })).rejects.toThrow(
    'unique evaluation ID',
  );
  expect(await Eval.getMany()).toMatchObject([{ id: original.id, config: originalConfig }]);
});

it('names a copy after the current source without renaming the stored original', async () => {
  const source = await Eval.create({ description: 'Original' }, [], { id: 'source' });
  source.config.description = 'Renamed';
  const copy = await source.copy();
  expect(copy.description).toBe('Renamed (Copy)');
  expect(copy.config.description).toBe('Renamed (Copy)');
  expect((await Eval.findById(source.id))?.description).toBe('Original');
});

it('recovers a column-only description on legacy rows and persists later edits', async () => {
  const { id } = await Eval.create({ description: 'Archived' }, [], { id: 'legacy' });
  const db = await getDb();
  await db.run(sql`UPDATE evals SET config = '{}' WHERE id = ${id}`);
  const [entry] = await Eval.getMany();
  expect(entry.description).toBe('Archived');
  const source = (await Eval.findById(id))!;
  expect((await source.copy()).config.description).toBe('Archived (Copy)');

  source.description = 'Updated';
  await source.save();
  expect((await Eval.findById(id))?.config.description).toBe('Updated');
  source.description = undefined;
  await source.save();
  expect((await Eval.findById(id))?.description).toBeUndefined();
});

type ImportedVars = Record<string, string> | string | string[];
async function createEval(id: string, ...rows: ImportedVars[]) {
  const record = await Eval.create({}, [], { id });
  for (const [testIdx, vars] of rows.entries()) {
    // @ts-expect-error Imports can store unresolved file refs or serialized vars.
    await record.addResult(createEvaluateResult({ testIdx, testCase: { vars } }));
  }
  return record;
}

it('lists variables for imported evaluation IDs that match Object.prototype keys', async () => {
  const populated = await createEval('constructor', { name: 'Ada' });
  const empty = await createEval('__proto__', {});
  const vars = await EvalQueries.getVarsFromEvals([populated, empty]);
  expect(vars[populated.id]).toEqual(['name']);
  expect(vars[empty.id]).toBeUndefined();
});

it('lists and backfills usable variable names across mixed imported test cases', async () => {
  const record = await createEval(
    'imported-\ud800',
    { zulu: 'z' },
    '{"alpha":"a","zulu":"z"}',
    'file://vars.yaml',
    ['vars.yaml'],
  );
  expect((await Eval.findById(record.id))?.vars).toEqual(['alpha', 'zulu']);
  expect(await EvalQueries.getVarsFromEvals([record])).toEqual({
    'imported-\ufffd': ['alpha', 'zulu'],
  });
});
