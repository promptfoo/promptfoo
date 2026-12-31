import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evalCommand } from '../../src/commands/eval';
import { exportCommand } from '../../src/commands/export';
import { setupRetryCommand } from '../../src/commands/retry';
import { getDb } from '../../src/database/index';
import { evalResultsTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getErrorResultIds, recalculatePromptMetrics, retryCommand } from '../../src/node/retry';
import { EchoProvider } from '../../src/providers/echo';
import { ResultFailureReason } from '../../src/types/index';
import { createDefaultPromptMetrics } from '../../src/util/eval/promptMetrics';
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

describe('retry CLI derived metrics', () => {
  const formulas = [
    { name: 'Mean', value: 'Hits / __count' },
    { name: 'Scaled', value: 'Mean * 2' },
    { name: 'Recovers', value: '__count == 1 ? missing : Hits' },
  ];

  const fixtures = new URL('../fixtures/retry-derived-metrics/', import.meta.url);

  function hook(name: 'beforeAll' | 'afterEach' | 'afterAll' | 'scoreError') {
    return `file://${path.join(directory, 'hooks.mjs')}:${name}`;
  }

  function writeConfig(
    name: string,
    derivedMetrics?: { name: string; value?: string }[],
    extensions?: string[],
  ) {
    const file = path.join(directory, `${name}.mjs`);
    copyFileSync(new URL('config.mjs', fixtures), file);
    writeFileSync(
      path.join(directory, `${name}.json`),
      JSON.stringify({
        providers: ['echo'],
        prompts: ['{{name}}', 'Another {{name}}'],
        tests: [
          {
            vars: { name: 'first' },
            assert: [{ type: 'contains', value: 'first', metric: 'Hits' }],
          },
          {
            vars: { name: 'second' },
            assert: [{ type: 'contains', value: 'second', metric: 'Hits' }],
          },
        ],
        evaluateOptions: { maxConcurrency: 1 },
        sharing: false,
        derivedMetrics,
        extensions,
      }),
    );
    return file;
  }

  function setup(derivedMetrics?: { name: string; value?: string }[], extensions?: string[]) {
    copyFileSync(new URL('hooks.mjs', fixtures), path.join(directory, 'hooks.mjs'));
    const file = writeConfig('config', derivedMetrics, extensions);
    const afterAllScores = () =>
      JSON.parse(readFileSync(path.join(directory, 'after-all.json'), 'utf8'));
    const exitCode = process.exitCode;
    onTestFinished(() => {
      process.exitCode = exitCode;
      vi.useRealTimers();
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const call = vi.spyOn(EchoProvider.prototype, 'callApi');
    let fail = false;
    call.mockImplementation(async (input) => {
      if (fail && input === 'second') {
        fail = false;
        return { error: 'temporarily unavailable' };
      }
      return { output: input, latencyMs: 7, tokenUsage: { numRequests: 1, total: 2 } };
    });
    async function cli(...args: string[]) {
      const program = new Command();
      evalCommand(program, {}, undefined);
      setupRetryCommand(program);
      exportCommand(program);
      process.exitCode = undefined;
      await program.parseAsync(args, { from: 'user' });
    }
    const run = () => cli('eval', '-c', file, '--no-cache', '--no-table');
    return {
      cli,
      run,
      file,
      call,
      afterAllScores,
      failNext: () => {
        fail = true;
      },
    };
  }

  it.each(['eval --retry-errors', 'retry <evalId>'] as const)(
    'matches a clean evaluation through %s',
    async (entry) => {
      writeFileSync(path.join(directory, 'formulas.json'), JSON.stringify(formulas));
      const { cli, run, call, failNext } = setup(
        [{ name: 'Mean', value: '0' }],
        [hook('beforeAll')],
      );
      await run();
      const clean = (await Eval.latest())!;
      const cleanScores = clean.prompts.map((p) => p.metrics?.namedScores);
      expect(cleanScores[0]).toEqual({
        Hits: 2,
        Mean: 1,
        Scaled: 2,
        Recovers: 2,
      });
      vi.setSystemTime(Date.now() + 1000);
      failNext();
      await run();
      const failed = (await Eval.latest())!;
      expect(failed.id).not.toBe(clean.id);
      expect(await getErrorResultIds(failed.id)).toHaveLength(1);
      expect(call).toHaveBeenCalledTimes(8);

      const report = path.join(directory, 'retry-output.json');
      const retry = () =>
        entry === 'eval --retry-errors'
          ? cli('eval', '--retry-errors', '--no-cache', '--no-table', '-o', report)
          : cli('retry', failed.id, '--no-share');
      await retry();
      if (entry === 'eval --retry-errors') {
        expect(
          JSON.parse(readFileSync(report, 'utf8')).results.prompts.map(
            (p: { metrics: { namedScores: unknown } }) => p.metrics.namedScores,
          ),
        ).toEqual(cleanScores);
      }
      expect(process.exitCode).toBeUndefined();
      expect(await getErrorResultIds(failed.id)).toEqual([]);
      expect(call).toHaveBeenCalledTimes(9);
      await cli('export', 'eval', failed.id, '-o', report);
      const exported = JSON.parse(readFileSync(report, 'utf8'));
      expect(
        exported.results.prompts.map(
          (p: { metrics: { namedScores: unknown } }) => p.metrics.namedScores,
        ),
      ).toEqual(cleanScores);
      const retried = (await Eval.findById(failed.id))!;
      const table = await retried.getTable();
      expect(table.head.prompts.map((p) => p.metrics?.namedScores)).toEqual(cleanScores);
      await retry();
      expect(call).toHaveBeenCalledTimes(9);
      expect((await Eval.findById(failed.id))!.prompts).toEqual(retried.prompts);
    },
  );

  it.each(['eval --retry-errors', 'retry <evalId>', 'retry <evalId> -c'])(
    'publishes updated metrics to afterAll through %s',
    async (entry) => {
      const explicitConfig = entry.endsWith(' -c');
      const { cli, run, file, failNext, afterAllScores } = setup(
        [{ name: 'Doubled', value: 'Hits * 2' }, ...(explicitConfig ? [{ name: 'Rows' }] : [])],
        [hook('afterAll')],
      );
      failNext();
      await run();
      const failed = (await Eval.latest())!;
      expect(await getErrorResultIds(failed.id)).toHaveLength(1);
      expect(afterAllScores()[0]).toEqual({
        Hits: 1,
        Doubled: 2,
        ...(explicitConfig && { Rows: 2 }),
      });
      await (entry === 'eval --retry-errors'
        ? cli('eval', '--retry-errors', '--no-cache', '--no-table')
        : cli('retry', failed.id, '--no-share', ...(explicitConfig ? ['-c', file] : [])));
      if (explicitConfig) {
        expect(
          (await Eval.findById(failed.id))!.prompts.map((p) => p.metrics?.namedScores.Rows),
        ).toEqual([2, 2]);
      }
      expect(afterAllScores()[0]).toEqual({
        Hits: 2,
        Doubled: 4,
        ...(explicitConfig && { Rows: 2 }),
      });
    },
  );

  it('preserves both columns across a generated sequence of retries', async () => {
    const { cli, run, file, call, failNext } = setup(
      [{ name: 'Fn' }, { name: 'Dep', value: 'Fn + 1' }],
      [hook('afterEach')],
    );
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    expect(saved.config.derivedMetrics?.[0]).toStrictEqual({ name: 'Fn' });
    const log = vi.spyOn(logger, 'error');
    const retry = () => cli('retry', saved.id, '--no-share', '-c', file);
    const scores = async () =>
      (await Eval.findById(saved.id))!.prompts.map((p) => p.metrics?.namedScores);
    const a = { Hits: 1, ProviderError: 1, Fn: 10, Dep: 11 };
    const b = { Hits: 2, Fn: 20, Dep: 21 };
    expect(await scores()).toEqual([a, b]);

    // Shuffle rejected attempts and unsuccessful replacements before recovery.
    const steps = ['eval', 'retry', 'retry', 'override', 'override'];
    let seed = 1230;
    while (steps.length) {
      seed = (seed * 16807) % 2147483647;
      const [step] = steps.splice(seed % steps.length, 1);
      const errors = await getErrorResultIds(saved.id);
      expect(errors).toHaveLength(1);
      const calls = call.mock.calls.length;
      if (step === 'override') {
        failNext();
        await retry();
        expect(process.exitCode).toBeTruthy();
      } else {
        const message = /Fn.*-c/;
        if (step === 'eval') {
          await expect(cli('eval', '--retry-errors', '--no-cache', '--no-table')).rejects.toThrow(
            message,
          );
        } else {
          await cli('retry', saved.id, '--no-share');
          expect(process.exitCode).toBe(1);
          expect(log).toHaveBeenLastCalledWith(expect.any(String), {
            error: expect.objectContaining({ message: expect.stringMatching(message) }),
            evalId: saved.id,
          });
        }
        expect(call).toHaveBeenCalledTimes(calls);
        expect(await getErrorResultIds(saved.id)).toEqual(errors);
      }
      expect(await scores()).toEqual([a, b]);
    }
    await retry();
    expect(process.exitCode).toBeUndefined();
    expect(await getErrorResultIds(saved.id)).toEqual([]);
    expect(await scores()).toEqual([b, b]);
  });

  it('evaluates dependent formulas with the fallback score on an untouched column', async () => {
    const { cli, run, failNext } = setup([
      { name: 'LastValid', value: '1' },
      { name: 'Dependent', value: 'LastValid * 2' },
    ]);
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    const override = writeConfig('override', [
      { name: 'LastValid', value: 'missing' },
      { name: 'Dependent', value: 'LastValid * 3' },
    ]);
    await cli('retry', saved.id, '-c', override, '--no-share');
    const scores = (await Eval.findById(saved.id))!.prompts[1].metrics?.namedScores;
    expect(scores).toEqual({ Hits: 2, LastValid: 1, Dependent: 3 });
  });

  it('keeps a function score introduced by a retry override', async () => {
    const { cli, run, failNext } = setup();
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    const override = writeConfig('override', [{ name: 'Fn' }]);
    await cli('retry', saved.id, '-c', override, '--no-share');
    expect((await Eval.findById(saved.id))!.prompts[0].metrics?.namedScores).toEqual({
      Hits: 2,
      Fn: 20,
    });
  });

  it('warns once about retained scores for removed or renamed metrics', async () => {
    const { cli, run, failNext } = setup(formulas.slice(0, 2));
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    const override = writeConfig('override', [{ name: 'NewMean', value: 'Hits / __count' }]);
    const warn = vi.spyOn(logger, 'warn');
    await cli('retry', saved.id, '-c', override, '--no-share');
    expect(warn.mock.calls.filter(([message]) => String(message).includes('Mean'))).toEqual([
      ['Retained previous scores for derived metrics omitted by -c: Mean, Scaled'],
    ]);
    expect((await Eval.findById(saved.id))!.prompts[0].metrics?.namedScores).toEqual({
      Hits: 2,
      Mean: 0.5,
      Scaled: 1,
      NewMean: 1,
    });
  });

  it('keeps scores when an override omits a metric or returns a non-finite value', async () => {
    const { cli, run, failNext } = setup([{ name: 'Fn' }, { name: 'Dep', value: 'Fn + 1' }]);
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    const override = writeConfig('override', [
      { name: 'Rows', value: '__count' },
      { name: 'Dep', value: 'Hits / 0' },
    ]);
    await cli('retry', saved.id, '-c', override, '--no-share');
    expect(process.exitCode).toBeUndefined();
    expect((await Eval.findById(saved.id))!.prompts.map((p) => p.metrics?.namedScores)).toEqual([
      { Hits: 2, Fn: 10, Dep: 11, Rows: 2 },
      { Hits: 2, Fn: 20, Dep: 21, Rows: 2 },
    ]);
  });

  it('evaluates an override using an omitted function score', async () => {
    const { cli, run, failNext } = setup([{ name: 'Fn' }, { name: 'Dep', value: 'Fn + 1' }]);
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    const override = writeConfig('override', [{ name: 'Dep', value: 'Fn + 2' }]);
    await cli('retry', saved.id, '-c', override, '--no-share');
    expect((await Eval.findById(saved.id))!.prompts[1].metrics?.namedScores).toEqual({
      Hits: 2,
      Fn: 20,
      Dep: 22,
    });
  });

  it('replaces a scored error before evaluating a function on the replacement', async () => {
    const { cli, run, file, failNext, afterAllScores } = setup(
      [{ name: 'Fn' }, { name: 'Dep', value: 'Fn + 1' }],
      [hook('scoreError'), hook('afterAll')],
    );
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    expect(saved.prompts[0].metrics?.namedScores.Hits).toBe(2);
    await cli('retry', saved.id, '-c', file, '--no-share');
    const expected = { Hits: 2, Fn: 20, Dep: 21 };
    expect((await Eval.findById(saved.id))!.prompts[0].metrics?.namedScores).toEqual(expected);
    expect(afterAllScores()[0]).toEqual(expected);
  });

  it.each([false, true])(
    'distinguishes a missing score from a retained zero (retained: %s)',
    async (retained) => {
      const { cli, run, file, failNext, afterAllScores } = setup(
        [{ name: 'Fallback' }],
        [hook('afterEach'), hook('afterAll')],
      );
      if (retained) {
        const configPath = path.join(directory, 'config.json');
        const config = JSON.parse(readFileSync(configPath, 'utf8'));
        config.tests[0].assert.push({
          type: 'javascript',
          value:
            '({pass:true,score:1,reason:"measured",namedScores:{ProviderError:0},namedScoreWeights:{ProviderError:0}})',
        });
        writeFileSync(configPath, JSON.stringify(config));
      }
      failNext();
      await run();
      const saved = (await Eval.latest())!;
      expect(saved.prompts[0].metrics?.namedScores).toMatchObject({ ProviderError: 1 });
      await cli('retry', saved.id, '-c', file, '--no-share');
      const expected = retained
        ? { Hits: 2, ProviderError: 0, Fallback: 0 }
        : { Hits: 2, Fallback: 2 };
      expect(afterAllScores()[0]).toEqual(expected);
      expect((await Eval.findById(saved.id))!.prompts[0].metrics?.namedScores).toEqual(expected);
    },
  );

  it('recomputes a changed formula from the untouched column’s function score', async () => {
    const { cli, run, failNext } = setup([{ name: 'Fn' }, { name: 'Dep', value: 'Fn + 1' }]);
    failNext();
    await run();
    const saved = (await Eval.latest())!;
    const override = writeConfig('override', [{ name: 'Fn' }, { name: 'Dep', value: 'Fn + 2' }]);
    await cli('retry', saved.id, '-c', override, '--no-share');
    expect((await Eval.findById(saved.id))!.prompts[1].metrics?.namedScores).toEqual({
      Hits: 2,
      Fn: 20,
      Dep: 22,
    });
  });

  it.each(['eval', 'retry', 'override'])(
    'keeps serialized metrics byte-identical without formulas via %s',
    async (entry) => {
      const { cli, run, failNext, file } = setup(undefined, [hook('afterEach')]);
      await run();
      const clean = (await Eval.latest())!;
      vi.setSystemTime(Date.now() + 1000);
      failNext();
      await run();
      const failed = (await Eval.latest())!;
      expect(await getErrorResultIds(failed.id)).toHaveLength(1);
      await (entry === 'eval'
        ? cli('eval', '--retry-errors', '--no-cache', '--no-table')
        : cli('retry', failed.id, '--no-share', ...(entry === 'override' ? ['-c', file] : [])));
      expect(await getErrorResultIds(failed.id)).toEqual([]);
      const retried = (await Eval.findById(failed.id))!;
      expect(JSON.stringify(retried.prompts.map((p) => p.metrics))).toBe(
        JSON.stringify(clean.prompts.map((p) => p.metrics)),
      );
    },
  );

  it('rejects invalid formulas in a retry override before replacing any rows', async () => {
    const { cli, run, call, failNext } = setup([{ name: 'Mean', value: 'Hits / __count' }]);
    failNext();
    await run();
    const failed = (await Eval.latest())!;
    const errors = await getErrorResultIds(failed.id);
    expect(errors).toHaveLength(1);
    const override = writeConfig('invalid', [{ name: 'Mean', value: '1 ? Hits : sqrt(9)' }]);
    const log = vi.spyOn(logger, 'error');
    call.mockClear();
    await cli('retry', failed.id, '-c', override, '--no-share');
    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.any(String), {
      error: expect.objectContaining({ message: expect.stringContaining('Invalid formula') }),
      evalId: failed.id,
    });
    expect(call).not.toHaveBeenCalled();
    expect(await getErrorResultIds(failed.id)).toEqual(errors);
  });

  it('keeps the last available values when final formulas fail', async () => {
    const { cli, run, failNext } = setup([
      { name: 'LastValid', value: '__count == 2 ? missing : Hits' },
      { name: 'Running', value: '__count == 1 ? Hits : Running + Hits' },
    ]);
    await run();
    const clean = (await Eval.latest())!;
    expect(clean.prompts[0].metrics?.namedScores).toEqual({ Hits: 2, LastValid: 1, Running: 3 });
    vi.setSystemTime(Date.now() + 1000);
    failNext();
    await run();
    const failed = (await Eval.latest())!;
    expect(await getErrorResultIds(failed.id)).toHaveLength(1);
    await cli('retry', failed.id, '--no-share');
    expect(await getErrorResultIds(failed.id)).toEqual([]);
    expect((await Eval.findById(failed.id))!.prompts[0].metrics?.namedScores).toEqual({
      Hits: 2,
      LastValid: 1,
      Running: 4,
    });
  });
});

describe('retry artifact repair', () => {
  async function prepare(
    names = ['World'],
    strip = false,
    derivedMetrics?: { name: string; value: string }[],
  ) {
    const jsonl = path.join(directory, 'output.JSONL');
    const json = path.join(directory, 'output.json');
    const configFile = path.join(directory, 'retry.json');
    const config = {
      prompts: [prompt.raw],
      providers: ['echo'],
      tests: names.map((name) => ({ vars: { name } })),
      derivedMetrics,
    };
    const evaluation = await Eval.create({ ...config, outputPath: [jsonl, json] }, [prompt], {
      completedPrompts: [{ ...prompt }],
    });
    const stale = await insert(
      evaluation,
      config.tests.map((testCase) => ({
        testCase,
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
    const { id, run, stored, staleIds, artifact } = await prepare(undefined, false, [
      { name: 'Rows', value: '__count' },
    ]);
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
    expect((await Eval.findById(id))!.prompts[0].metrics?.namedScores).toEqual({ Rows: 1 });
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
  async function recalculate(
    rows: Partial<Row>[],
    prompts: Eval['prompts'] = [prompt],
    derivedMetrics?: { name: string; value: string }[],
  ) {
    const evaluation = await Eval.create({ derivedMetrics }, prompts);
    await evaluation.addPrompts(structuredClone(prompts));
    await insert(evaluation, rows);
    await recalculatePromptMetrics(evaluation);
    const persisted = await Eval.findById(evaluation.id);
    return persisted!.prompts.map((p) => p.metrics);
  }
  it('replaces stale totals before evaluating formulas', async () => {
    const metrics = createDefaultPromptMetrics();
    metrics.namedScores = { Hits: 9, Double: 18, ProviderError: 1 };
    const [column] = await recalculate(
      [{ namedScores: { Hits: 2 } }],
      [{ ...prompt, metrics }],
      [
        { name: 'Double', value: 'Hits * 2' },
        { name: 'Missing', value: 'ProviderError + 1' },
      ],
    );
    expect(column?.namedScores).toEqual({ Hits: 2, Double: 4, Missing: 0 });
  });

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
      [{ name: 'Rows', value: '__count' }],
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
    expect(metrics.map((column) => column?.namedScores.Rows)).toEqual([4, 1, 0]);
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
