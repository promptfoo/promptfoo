import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import confirm from '@inquirer/confirm';
import { Command } from 'commander';
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { deleteCommand } from '../../src/commands/delete';
import { listCommand } from '../../src/commands/list';
import { showCommand } from '../../src/commands/show';
import { getDb } from '../../src/database/index';
import { evalsTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { updateResult } from '../../src/util/database';
import { oldStyleEval } from '../factories/data/eval/database_records';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createPromptMetrics,
} from '../factories/eval';
import { clearEvalTables } from '../util/evalDb';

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

it('compares saved scores without printing the underlying replies', async () => {
  const evaluation = await save('eval-pair', 'Rome', 1000, 'First', 'Second');
  for (const [promptIdx, label] of ['First', 'Second'].entries()) {
    const prompt = createCompletedPrompt(label);
    await evaluation.addResult(
      createEvaluateResult({ testIdx: 1, promptIdx, prompt, score: promptIdx }),
    );
  }
  const { stdout } = await ok('show', 'eval', 'eval-pair', '--compare', '1,0');
  expect(stdout).toContain('2 paired tests');
  expect(stdout).toContain('Gap (1 - 0): 0.5000');
  expect(stdout).toContain('95% CI [0.0000, 1.0000]');
  expect(stdout).not.toContain('Rome reply');
});

it('reports a malformed comparison instead of silently showing the default table', async () => {
  await seed();
  const result = await run('show', 'eval', '--compare', '0,');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('zero-based');
});

it('pairs older exports using table positions when the flat results have no indices', async () => {
  const legacy = oldStyleEval();
  const second = structuredClone(legacy.results.table.body[0]);
  second.outputs[0].score = 0.5;
  legacy.results.table.body.push(second);
  const db = await getDb();
  await db.insert(evalsTable).values(legacy);
  const { stdout } = await ok('show', 'eval', legacy.id, '--compare', '0,1');
  expect(stdout).toContain('2 paired tests');
  expect(stdout).toContain('Gap (0 - 1): -0.2500');
});

it('uses saved table ratings for indexed legacy results without writing back vars', async () => {
  const legacy = oldStyleEval();
  const { table, results } = legacy.results;
  table.body.push(structuredClone(table.body[0]));
  legacy.results.results = [
    [0.75, 0.75],
    [1, 0],
  ]
    .flatMap((scores, testIdx) =>
      scores.map((score, promptIdx) => {
        table.body[testIdx].outputs[promptIdx].score = score;
        return { ...results[promptIdx], testIdx, promptIdx, score };
      }),
    )
    .reverse();
  const db = await getDb();
  await db.insert(evalsTable).values(legacy);
  const evaluation = await Eval.findById(legacy.id);
  if (!evaluation) {
    throw new Error('Missing legacy evaluation');
  }
  const edited = await evaluation.getTable();
  for (const [score, expected] of [
    [0, '-0.3750'],
    [1, '0.6250'],
  ] as const) {
    for (const row of edited.body) {
      const pass = score === 1;
      Object.assign(row.outputs[0], { score, pass, gradingResult: { score, pass } });
    }
    await updateResult(legacy.id, undefined, edited);
    await db.update(evalsTable).set({ vars: null });
    const { stdout } = await ok('show', 'eval', '--compare', '0,1');
    expect.soft(stdout).toContain('Gap (0 - 1): ' + expected);
    expect
      .soft(await db.select({ vars: evalsTable.vars }).from(evalsTable))
      .toEqual([{ vars: null }]);
  }
});

it('honors per-test repeat overrides in a saved comparison', async () => {
  const prompts = [createCompletedPrompt('Left'), createCompletedPrompt('Right')];
  const evaluation = await Eval.create({}, prompts, { runtimeOptions: { repeat: 2 } });
  for (const testIdx of [0, 1]) {
    for (const [promptIdx, prompt] of prompts.entries()) {
      await evaluation.addResult(
        createEvaluateResult({
          testIdx,
          promptIdx,
          prompt,
          testCase: { options: { repeat: 1 } },
          score: promptIdx === 0 ? 1 : testIdx,
        }),
      );
    }
  }
  const { stdout } = await ok('show', 'eval', evaluation.id, '--compare', '0,1');
  expect(stdout).toContain('Gap (0 - 1): 0.5000');
  expect(stdout).toContain('95% CI [0.0000, 1.0000]');

  // A result with no override still inherits the run-wide repeat count.
  await evaluation.addResult(createEvaluateResult({ testIdx: 2 }));
  const result = await run('show', 'eval', evaluation.id, '--compare', '0,1');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Repeated runs');
});

it.each([
  { name: 'unindexed repeats', repeated: true, columns: [] },
  { name: 'partially indexed repeats', repeated: true, columns: [0, 1, 0] },
  { name: 'partially indexed duplicates', repeated: false, columns: [0, 0, 0] },
])('rejects legacy $name before using table positions', async ({ repeated, columns }) => {
  const legacy = oldStyleEval();
  const { table, results } = legacy.results;
  table.body.push(structuredClone(table.body[0]));
  // In mixed exports only the final observation lacks a prompt index.
  legacy.results.results = [...results, ...results].map((result, i) => ({
    ...result,
    ...(repeated && { repeatGroupId: 'same-case' }),
    ...(columns.length > 0 && { testIdx: Math.floor(i / 2), promptIdx: columns[i] }),
  }));
  const db = await getDb();
  await db.insert(evalsTable).values(legacy);
  const result = await run('show', 'eval', legacy.id, '--compare', '0,1');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(repeated ? 'Repeated runs' : 'partially indexed');
  expect(result.stdout).not.toContain('95% CI');
});

it('rejects repeated evals saved before per-result repeat IDs', async () => {
  const legacy = oldStyleEval();
  legacy.results.table.body.push(structuredClone(legacy.results.table.body[0]));
  const db = await getDb();
  await db.insert(evalsTable).values({ ...legacy, runtimeOptions: { repeat: 2 } });
  const result = await run('show', 'eval', legacy.id, '--compare', '0,1');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Repeated runs');
  expect(result.stdout).not.toContain('95% CI');
});

it('keeps a successful manual regrade even when an old assertion message remains', async () => {
  const evaluation = await save('eval-regrade', 'Rome', 1000, 'First', 'Second');
  await evaluation.addResult(
    createEvaluateResult({ testIdx: 1, error: 'old mismatch', success: true, score: 1 }),
  );
  await evaluation.addResult(createEvaluateResult({ testIdx: 1, promptIdx: 1, score: 0 }));
  const { stdout } = await ok('show', 'eval', 'eval-regrade', '--compare', '0,1');
  expect(stdout).toContain('2 paired tests');
  expect(stdout).toContain('Gap (0 - 1): 0.5000');
});
