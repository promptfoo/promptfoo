import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { getDb } from '../../src/database/index';
import { evalResultsTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { doEval } from '../../src/node/doEval';
import { getErrorResultIds, recalculatePromptMetrics, retryCommand } from '../../src/node/retry';
import { EchoProvider } from '../../src/providers/echo';
import { ResultFailureReason } from '../../src/types/index';
import { clearEvalTables } from '../util/evalDb';
import { createTempDir, removeTempDir } from '../util/utils';

vi.mock('../../src/telemetry');

type Row = typeof evalResultsTable.$inferInsert;
const { NONE, ASSERT, ERROR } = ResultFailureReason;
const prompt = { raw: 'Hello {{name}}', label: 'Hello {{name}}', provider: 'echo' };
let directory: string;
beforeAll(() => runDbMigrations());
beforeEach(async () => {
  await clearEvalTables();
  directory = createTempDir();
});
afterEach(() => {
  vi.restoreAllMocks();
  cliState.config = undefined;
  cliState.basePath = '';
  cliState.selectedProviderConfigs = undefined;
  removeTempDir(directory);
});

async function insert(evaluation: Eval, overrides: Partial<Row>[]) {
  const rows = overrides.map((override, i) => ({
    id: evaluation.id + '-' + i,
    evalId: evaluation.id,
    promptIdx: 0,
    testIdx: i,
    prompt,
    testCase: {},
    provider: { id: 'echo' },
    success: true,
    score: 1,
    failureReason: NONE,
    namedScores: {},
    ...override,
  }));
  const db = await getDb();
  await db.insert(evalResultsTable).values(rows);
  return rows;
}

describe.each(['retry', 'eval --retry-errors'])('retry input identity in %s', (command) => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    enableCache();
  });

  const vars = { name: 'World' };

  async function run(overrides: Record<string, unknown>, flags: Parameters<typeof doEval>[0] = {}) {
    const config = path.join(directory, 'eval.json');
    writeFileSync(
      config,
      JSON.stringify({
        prompts: [prompt.raw],
        providers: ['echo'],
        tests: [{ vars }],
        ...overrides,
      }),
    );
    const result = await doEval(
      { ...flags, config: [config], write: true, cache: false },
      {},
      undefined,
      {},
    );
    expect(await getErrorResultIds(result.id)).toHaveLength(1);
    return result;
  }

  function replay(evaluation: Eval) {
    return command === 'retry'
      ? retryCommand(evaluation.id, { share: false })
      : doEval({ retryErrors: true }, {}, undefined, {});
  }

  async function expectRecovered(evaluation: Eval, output = 'Hello World') {
    await replay(evaluation);
    expect(await getErrorResultIds(evaluation.id)).toEqual([]);
    expect(await evaluation.getResults()).toMatchObject([
      { success: true, response: { output }, failureReason: NONE },
    ]);
  }

  it('matches a configured grader label to its resolved provider', async () => {
    vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
    const result = await run({
      providers: [{ id: 'echo', label: 'judge' }],
      tests: [{ vars, assert: [{ type: 'equals', value: 'Hello World', provider: 'judge' }] }],
    });
    const [error] = await result.getResults();
    expect(error.testCase.assert).toMatchObject([{ provider: { id: 'echo' } }]);
    await expectRecovered(result);
  });

  it('can retry a copied evaluation with a beforeEach hook without changing the source', async () => {
    const hook = path.join(directory, 'hook.cjs');
    writeFileSync(
      hook,
      `module.exports.beforeEach = ({ test }) => ({
        test: { ...test, vars: { ...test.vars, name: 'Hook' } }
      });`,
    );
    vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
    const source = await run({ extensions: ['file://' + hook + ':beforeEach'] });
    const ids = await getErrorResultIds(source.id);
    // --retry-errors selects the latest evaluation by creation timestamp.
    vi.useFakeTimers({ toFake: ['Date'], now: source.createdAt + 1000 });
    const copy = await source.copy();
    vi.useRealTimers();
    expect(await getErrorResultIds(copy.id)).toHaveLength(1);
    await expectRecovered(copy, 'Hello Hook');
    expect(await getErrorResultIds(source.id)).toEqual(ids);
  });

  it('replaces an unrendered timeout prompt with the successful rendered result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementationOnce(async (input) => {
      vi.advanceTimersByTime(1000);
      return { output: input };
    });
    const result = await run({ evaluateOptions: { timeoutMs: 1000 } });
    vi.useRealTimers();
    expect(await result.getResults()).toMatchObject([
      { error: expect.stringContaining('timed out'), prompt: { raw: prompt.raw } },
    ]);
    await expectRecovered(result);
    expect(await result.getResults()).toMatchObject([{ prompt: { raw: 'Hello World' } }]);
  });

  it('rejects a different sampled input even if transformVars masks the difference', async () => {
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockResolvedValueOnce({ error: 'offline' });
    const result = await run(
      {
        tests: ['first', 'second'].map((name) => ({
          vars: { name },
          options: { transformVars: "({ name: 'masked' })" },
        })),
      },
      { filterSample: 1, filterSampleSeed: 4 },
    );
    expect(result.runtimeOptions?.sampledTestIndices).toEqual([1]);
    expect(target.mock.calls[0][0]).toBe('Hello masked');
    const ids = await getErrorResultIds(result.id);
    // A legacy sample without its indices would otherwise retry the first test.
    delete result.runtimeOptions!.sampledTestIndices;
    await result.save();
    target.mockClear();
    await expect(replay(result)).rejects.toThrow(/ERROR input/);
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(result.id)).toEqual(ids);
  });

  it('rejects a reordered array generated by the same transformVars function', async () => {
    vi.stubEnv('RETRY_TEST_NAMES', 'A,B');
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementation(async (input) =>
        input === 'Hello B' ? { error: 'offline' } : { output: input },
      );
    const result = await run(
      {
        tests: [
          { options: { transformVars: "({ name: process.env.RETRY_TEST_NAMES.split(',') })" } },
        ],
      },
      { maxConcurrency: 1 },
    );
    expect(target.mock.calls.map(([input]) => input)).toEqual(['Hello A', 'Hello B']);
    const ids = await getErrorResultIds(result.id);
    vi.stubEnv('RETRY_TEST_NAMES', 'B,A');
    target.mockClear();
    await expect(replay(result)).rejects.toThrow(/ERROR input/);
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(result.id)).toEqual(ids);
  });

  it('allows a fresh UUID from an unchanged transformVars function', async () => {
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockResolvedValueOnce({ error: 'offline' });
    const result = await run({
      prompts: ['{{name}}-{{id}}'],
      tests: [{ vars, options: { transformVars: '({ ...vars, id: context.uuid })' } }],
    });
    await expectRecovered(result, expect.stringMatching(/^World-[0-9a-f-]{36}$/));
    const inputs = target.mock.calls.map(([input]) => input);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).not.toBe(inputs[1]);
  });
});

describe('retry artifact repair', () => {
  async function prepare(names = ['World'], strip = false) {
    const jsonl = path.join(directory, 'output.JSONL');
    const json = path.join(directory, 'output.json');
    const configFile = path.join(directory, 'retry.json');
    const config = {
      prompts: [prompt.raw],
      providers: ['echo'],
      tests: names.map((name) => ({ vars: { name } })),
    };
    const evaluation = await Eval.create({ ...config, outputPath: [jsonl, json] }, [prompt], {
      completedPrompts: [prompt],
    });
    const stale = await insert(
      evaluation,
      config.tests.map((testCase) => ({
        testCase,
        prompt: { ...prompt, raw: 'Hello ' + testCase.vars.name },
        response: { output: 'private previous output' },
        error: 'old error',
        success: false,
        score: 0,
        failureReason: ERROR,
      })),
    );
    writeFileSync(jsonl, '{"stale":true}\n');
    writeFileSync(
      configFile,
      JSON.stringify({ ...config, env: { PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) } }),
    );
    const run = () =>
      cliState.withEnv({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'false' }, () =>
        retryCommand(evaluation.id, {
          config: configFile,
          maxConcurrency: 1,
          share: false,
          verbose: true,
        }),
      );
    const db = await getDb();
    return {
      id: evaluation.id,
      staleIds: stale.map((row) => row.id),
      run,
      json,
      jsonl,
      stored: () =>
        db.select().from(evalResultsTable).where(eq(evalResultsTable.evalId, evaluation.id)),
      artifact: () =>
        readFileSync(jsonl, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line)),
    };
  }

  it('keeps the committed replacement when deleting a stale error row fails', async () => {
    const { id, run, stored, staleIds, artifact } = await prepare();
    const db = await getDb();
    const call = vi.spyOn(EchoProvider.prototype, 'callApi');
    const warn = vi.spyOn(logger, 'warn');
    await db.run(
      sql`CREATE TRIGGER reject_cleanup BEFORE DELETE ON eval_results BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
    );
    try {
      await expect(run()).resolves.toMatchObject({ id });
      expect(await getErrorResultIds(id)).toEqual(staleIds);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cleanup/i), expect.any(Object));
    } finally {
      await db.run(sql`DROP TRIGGER reject_cleanup`);
    }
    const committed = (await stored()).find((row) => row.success);
    expect(committed?.response?.output).toBe('Hello World');
    await run();
    expect(call).toHaveBeenCalledOnce();
    const row = { id: committed!.id, success: true, response: { output: 'Hello World' } };
    expect(await stored()).toMatchObject([row]);
    expect(artifact()).toMatchObject([row]);
  });

  it.each(['read', 'save'] as const)(
    'repairs JSONL after cleanup even when metrics %s fails',
    async (stage) => {
      const { run, id, stored, artifact, json } = await prepare();
      const error = new Error('metrics unavailable');
      const warn = vi.spyOn(logger, 'warn');
      if (stage === 'read') {
        vi.spyOn(Eval.prototype, 'fetchResultsBatched').mockImplementationOnce(async function* () {
          throw error;
        });
      } else {
        const save = Eval.prototype.addPrompts;
        vi.spyOn(Eval.prototype, 'addPrompts').mockImplementation(async function (
          this: Eval,
          prompts,
        ) {
          if ((await getErrorResultIds(this.id)).length === 0) {
            throw error;
          }
          return save.call(this, prompts);
        });
      }
      expect((await run()).id).toBe(id);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cleanup/i), { error });
      const rows = await stored();
      const result = { success: true, response: { output: 'Hello World' } };
      expect(rows).toMatchObject([result]);
      expect(artifact()).toMatchObject([{ ...result, id: rows[0].id, vars: { name: 'World' } }]);
      expect(existsSync(json)).toBe(false);
    },
  );

  it('warns about an unwritable original output path after committing the retry', async () => {
    const { run, id, stored, jsonl } = await prepare();
    const save = Eval.prototype.addPrompts;
    vi.spyOn(Eval.prototype, 'addPrompts').mockImplementation(async function (this: Eval, prompts) {
      await save.call(this, prompts);
      if ((await getErrorResultIds(this.id)).length === 0) {
        rmSync(jsonl);
        mkdirSync(jsonl);
      }
    });
    const warn = vi.spyOn(logger, 'warn');
    expect((await run()).id).toBe(id);
    expect(await stored()).toMatchObject([{ success: true, response: { output: 'Hello World' } }]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/rewriting JSONL.*failed/),
      expect.any(Object),
    );
  });

  it.each([
    { names: ['World'], strip: true },
    { names: ['World', 'Mars'], strip: false },
  ])(
    'restores the committed rows and retries only the rejected write for $names',
    async ({ names, strip }) => {
      const { run, id, stored, artifact, staleIds } = await prepare(names, strip);
      const db = await getDb();
      const rejected = names.length - 1;
      await db.run(sql`CREATE TRIGGER reject_write BEFORE INSERT ON eval_results
      WHEN NEW.test_idx = ${sql.raw(String(rejected))}
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      try {
        await expect(run()).rejects.toThrow(/failed to persist/);
      } finally {
        await db.run(sql`DROP TRIGGER reject_write`);
      }
      expect((await getErrorResultIds(id)).sort()).toEqual(staleIds);
      const attempted = await stored();
      const committed = attempted.filter((row) => row.success);
      expect(attempted).toHaveLength(names.length + rejected);
      expect(committed).toHaveLength(rejected);

      function expectSavedFile(rows: typeof attempted) {
        const file = artifact();
        expect(file).toHaveLength(rows.length);
        for (const { id, success, response } of rows) {
          expect(file.find((row) => row.id === id)).toMatchObject({
            success,
            response: { output: strip ? '[output stripped]' : response?.output },
          });
        }
      }
      expectSavedFile(attempted);
      const calls = vi.spyOn(EchoProvider.prototype, 'callApi');
      await run();
      expect(calls.mock.calls.map(([input]) => input)).toEqual(['Hello ' + names[rejected]]);
      const final = (await stored()).sort((a, b) => a.testIdx - b.testIdx);
      expect(final).toHaveLength(names.length);
      expect(final.slice(0, rejected).map((row) => row.id)).toEqual(committed.map((row) => row.id));
      expect(final[rejected]).toMatchObject({
        success: true,
        testIdx: rejected,
        response: { output: 'Hello ' + names[rejected] },
      });
      expectSavedFile(final);
    },
  );

  it('keeps persistence failure primary if reading committed rows for restoration fails', async () => {
    const { run, id, staleIds } = await prepare();
    vi.spyOn(Eval.prototype, 'addResult').mockRejectedValueOnce(new Error('disk full'));
    vi.spyOn(Eval.prototype, 'fetchResultsBatched').mockImplementationOnce(async function* () {
      throw new Error('restore unavailable');
    });
    const warn = vi.spyOn(logger, 'warn');
    await expect(run()).rejects.toThrow(/failed to persist/);
    expect(await getErrorResultIds(id)).toEqual(staleIds);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/restoring JSONL.*failed/),
      expect.objectContaining({
        error: expect.objectContaining({
          errors: [expect.objectContaining({ message: 'restore unavailable' })],
        }),
      }),
    );
  });
});

describe('metrics reconstructed from stored results', () => {
  async function recalculate(rows: Partial<Row>[], prompts = [prompt]) {
    const evaluation = await Eval.create({}, prompts);
    await evaluation.addPrompts(prompts);
    await insert(evaluation, rows);
    await recalculatePromptMetrics(evaluation);
    const persisted = await Eval.findById(evaluation.id);
    return persisted!.prompts.map((p) => p.metrics);
  }
  it('keeps columns independent across sparse batches and the 999/1000 boundary', async () => {
    const metrics = await recalculate(
      [
        { testIdx: 0, latencyMs: 20, cost: 0.25 },
        {
          testIdx: 999,
          score: 0.75,
          latencyMs: 10,
          cost: 0.5,
          success: false,
          failureReason: ASSERT,
        },
        // Legacy SQLite rows permit NULL even though the current model requires a score.
        {
          testIdx: 1000,
          score: null as unknown as number,
          latencyMs: 8,
          success: false,
          failureReason: ERROR,
        },
        { testIdx: 1000, promptIdx: 1, score: 0.5, latencyMs: 42 },
        { testIdx: 4001, score: 0.25 },
        { testIdx: 4002, promptIdx: 99, score: 10 },
      ],
      [prompt, { ...prompt, label: 'Second' }, { ...prompt, label: 'Empty' }],
    );
    expect(metrics).toMatchObject([
      {
        testPassCount: 2,
        testFailCount: 1,
        testErrorCount: 1,
        score: 2,
        totalLatencyMs: 38,
        cost: 0.75,
      },
      { testPassCount: 1, testFailCount: 0, testErrorCount: 0, score: 0.5, totalLatencyMs: 42 },
      { testPassCount: 0, score: 0, totalLatencyMs: 0 },
    ]);
    expect(metrics[0]?.incurredCost).toBeUndefined();
  });

  it('separates logical usage from incurred costs for cached targets, cached graders and mixed grading', async () => {
    const grade = { pass: true, score: 1, reason: 'pass' };
    const [metrics] = await recalculate([
      {
        cost: 0.5,
        response: {
          cached: true,
          tokenUsage: { total: 295, prompt: 201, completion: 94, numRequests: 1 },
        },
        gradingResult: {
          ...grade,
          tokensUsed: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      },
      {
        cost: 0.25,
        response: { tokenUsage: { total: 100, prompt: 60, completion: 40, numRequests: 1 } },
        gradingResult: {
          ...grade,
          metadata: { cachedResponse: true },
          tokensUsed: { total: 23, prompt: 15, completion: 8, cached: 23, numRequests: 1 },
        },
      },
      {
        cost: 0.5,
        response: {
          incurredCost: 0.25,
          tokenUsage: { total: 50, prompt: 30, completion: 20, numRequests: 1 },
        },
        gradingResult: {
          ...grade,
          tokensUsed: {
            total: 60,
            prompt: 38,
            completion: 22,
            cached: 37,
            numRequests: 2,
            completionDetails: { reasoning: 13 },
            incurredTokenUsage: {
              total: 23,
              prompt: 15,
              completion: 8,
              numRequests: 1,
              completionDetails: { reasoning: 4 },
            },
          },
        },
      },
    ]);
    expect(metrics).toMatchObject({
      cost: 1.25,
      incurredCost: 0.5,
      testCacheHitCount: 1,
      tokenUsage: {
        total: 445,
        prompt: 291,
        completion: 154,
        cached: 295,
        numRequests: 3,
        assertions: {
          total: 120,
          prompt: 76,
          completion: 44,
          cached: 60,
          numRequests: 4,
          completionDetails: { reasoning: 13 },
        },
        incurredTokenUsage: {
          total: 150,
          numRequests: 2,
          assertions: {
            total: 60,
            prompt: 38,
            completion: 22,
            numRequests: 2,
            completionDetails: { reasoning: 4 },
          },
        },
      },
    });
  });

  it('initializes incurred cost from earlier fresh rows and honors explicit zero and nonzero cached costs', async () => {
    const [metrics] = await recalculate([
      { cost: 0.25 },
      { cost: 0.5, response: { incurredCost: 0 } },
      { cost: 0.5, response: { cached: true, incurredCost: 0.125 } },
      { cost: 0.75, response: { cached: true } },
      { cost: 0.25 },
    ]);
    expect(metrics).toMatchObject({ cost: 2.25, incurredCost: 0.625, testCacheHitCount: 2 });
  });
});
