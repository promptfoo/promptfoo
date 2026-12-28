import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { updateSignalFile, updateSignalFileForDeletedEvals } from '../../src/database/signal';
import {
  datasetsTable,
  evalResultsTable,
  evalsTable,
  promptsTable,
  spansTable,
  tracesTable,
} from '../../src/database/tables';
import { getAuthor } from '../../src/globalConfig/accounts';
import { runDbMigrations } from '../../src/migrate';
import Eval, {
  buildSafeJsonPath,
  combineFilterConditions,
  EvalQueries,
  escapeJsonPathKey,
  getEvalSummaries,
} from '../../src/models/eval';
import { getCachedResultsCount } from '../../src/models/evalPerformance';
import EvalResult from '../../src/models/evalResult';
import { EvalEvaluationStore } from '../../src/node/evaluationStore';
import { generateTraceContextIfNeeded } from '../../src/tracing/evaluatorTracing';
import { TraceStore } from '../../src/tracing/store';
import {
  type EvaluateResult,
  type EvaluateSummaryV3,
  type Prompt,
  ResultFailureReason,
} from '../../src/types/index';
import { sha256 } from '../../src/util/createHash';
import { updateResult, writeResultsToDatabase } from '../../src/util/database';
import { redactAzureBlobSasTokens } from '../../src/util/sanitizer';
import {
  getCachedStandaloneEvals,
  getStandaloneEvalCacheKey,
  setCachedStandaloneEvals,
} from '../../src/util/standaloneEvalCache';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createLegacyRedactionSummary,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { createAccuracyFilter, createPassFailOptions } from '../factories/literalFixtures';
import { createAtomicTestCase } from '../factories/testSuite';

vi.mock('../../src/globalConfig/accounts', async () => {
  const actual = await vi.importActual('../../src/globalConfig/accounts');
  return {
    ...actual,
    getUserEmail: vi.fn(),
    getAuthor: vi.fn(),
  };
});

vi.mock('../../src/database/signal', async () => {
  const actual = await vi.importActual('../../src/database/signal');
  return {
    ...actual,
    updateSignalFile: vi.fn(),
    updateSignalFileForDeletedEvals: vi.fn(),
  };
});

describe('evaluator', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(async () => {
    vi.mocked(getAuthor).mockReset();
    vi.mocked(updateSignalFile).mockClear();

    // Clear all tables before each test
    const db = await getDb();
    // Delete related tables first
    await db.run('DELETE FROM spans');
    await db.run('DELETE FROM traces');
    await db.run('DELETE FROM eval_results');
    await db.run('DELETE FROM evals_to_datasets');
    await db.run('DELETE FROM evals_to_prompts');
    await db.run('DELETE FROM evals_to_tags');
    // Then delete from main table
    await db.run('DELETE FROM evals');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('repeat stability export', () => {
    it('includes final comparison verdicts for a row that failed persistence', async () => {
      const evaluation = await Eval.create({}, [], { id: 'repeat-failed-persistence' });
      const row = createEvaluateResult({
        repeatGroupId: 'recovered',
        repeatIndex: 0,
        success: true,
      });
      evaluation.recordResultPersistenceFailure(row);
      const [recovered] = await evaluation.getFailedResultsByTestIdx(row.testIdx);
      recovered.success = false;
      recovered.failureReason = ResultFailureReason.ASSERT;
      const summary = await evaluation.getRepeatStability();
      expect(summary?.groups[0]).toMatchObject({ repetitions: 1, passed: 0, failed: 1 });
      expect(await EvalResult.findManyByEvalId(evaluation.id)).toEqual([]);
    });

    it('keeps cached grader evidence when grading details are stripped', async () => {
      const evaluation = new Eval({ env: { PROMPTFOO_STRIP_GRADING_RESULT: 'true' } });
      await evaluation.addResult(
        createEvaluateResult({
          repeatGroupId: 'repeated',
          repeatIndex: 0,
          response: { output: 'fresh target output' },
          gradingResult: {
            pass: true,
            score: 1,
            reason: 'cached grading',
            metadata: { cachedResponse: true },
          },
        }),
      );
      const summary = (await evaluation.toEvaluateSummary()) as EvaluateSummaryV3;
      expect(summary.version).toBe(3);
      expect(summary.results[0].gradingResult).toBeNull();
      expect(summary.repeatStability?.cachedResults).toBe(1);
      expect(summary.repeatStability?.groups[0].passRateConfidenceInterval).toBeUndefined();
    });
  });

  describe('addPrompts', () => {
    it('should notify watchers when persisted prompt metadata changes', async () => {
      const eval_ = await EvalFactory.create({ numResults: 0 });
      vi.mocked(updateSignalFile).mockClear();

      await eval_.addPrompts([
        {
          raw: 'Summarize the latest changelog entry',
          label: 'Summarize the latest changelog entry',
          provider: 'test-provider',
        },
      ]);

      expect(updateSignalFile).toHaveBeenCalledWith(eval_.id);

      const reloaded = await Eval.findById(eval_.id);
      expect(reloaded?.prompts).toEqual([
        expect.objectContaining({
          raw: 'Summarize the latest changelog entry',
          label: 'Summarize the latest changelog entry',
          provider: 'test-provider',
        }),
      ]);
    });

    it('should not notify watchers for in-memory evals', async () => {
      const eval_ = new Eval({});

      await eval_.addPrompts([
        {
          raw: 'In-memory prompt',
          label: 'In-memory prompt',
          provider: 'test-provider',
        },
      ]);

      expect(updateSignalFile).not.toHaveBeenCalled();
    });
  });

  describe('loadResults', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('preserves real in-memory rows across model and store reads and later appends', async () => {
      const evaluation = new Eval({});
      const store = new EvalEvaluationStore(evaluation);
      await store.appendResult(createEvaluateResult({ response: { output: 'First result' } }));
      const results = evaluation.results;
      const firstResult = results[0];
      const findResults = vi.spyOn(EvalResult, 'findManyByEvalId');

      await evaluation.loadResults();
      expect(evaluation._resultsLoaded).toBe(true);
      expect(await store.readResults()).toBe(results);
      expect(evaluation.results[0]).toBe(firstResult);
      expect(firstResult.response?.output).toBe('First result');

      await store.appendResult(
        createEvaluateResult({
          testIdx: 1,
          success: false,
          score: 0,
          failureReason: ResultFailureReason.ERROR,
          error: 'Local provider failed',
          response: undefined,
        }),
      );
      expect(await store.readResults()).toBe(results);
      expect(results).toHaveLength(2);
      expect(results[1]).toMatchObject({
        testIdx: 1,
        success: false,
        score: 0,
        failureReason: ResultFailureReason.ERROR,
        error: 'Local provider failed',
      });
      const summary = await evaluation.toEvaluateSummary();
      expect(summary.results).toEqual(results.map((result) => result.toEvaluateResult()));
      const batches: EvalResult[][] = [];
      for await (const batch of evaluation.fetchResultsBatched(1)) {
        batches.push(batch);
      }
      expect(batches.flat()).toEqual(results);
      expect(findResults).not.toHaveBeenCalled();
    });

    it('preserves explicitly assigned in-memory results', async () => {
      const evaluation = new Eval({});
      await evaluation.addResult(createEvaluateResult());
      const results = [evaluation.results[0]];
      await evaluation.setResults(results);
      const findResults = vi.spyOn(EvalResult, 'findManyByEvalId');

      expect(await evaluation.getResults()).toBe(results);
      expect(await evaluation.getResults()).toBe(results);
      expect(findResults).not.toHaveBeenCalled();
    });

    it('reads empty in-memory results and summaries without querying the database', async () => {
      const evaluation = new Eval({});
      const results = evaluation.results;
      const findResults = vi.spyOn(EvalResult, 'findManyByEvalId');

      expect(await evaluation.getResults()).toBe(results);
      expect(await evaluation.toEvaluateSummary()).toMatchObject({
        results: [],
        stats: { successes: 0, failures: 0, errors: 0 },
      });
      expect(evaluation._resultsLoaded).toBe(true);
      expect(findResults).not.toHaveBeenCalled();
    });

    it('refreshes persisted results after a previous read and an independent append', async () => {
      const evaluation = await EvalFactory.create({ numResults: 0 });
      expect((await evaluation.toEvaluateSummary()).results).toEqual([]);
      await evaluation.addResult(createEvaluateResult({ response: { output: 'First result' } }));
      const reloaded = await Eval.findById(evaluation.id);
      expect(reloaded).not.toBeNull();
      const store = new EvalEvaluationStore(reloaded!);

      await reloaded!.loadResults();
      expect(reloaded!._resultsLoaded).toBe(true);
      expect(await store.readResults()).toHaveLength(1);
      await evaluation.addResult(
        createEvaluateResult({ testIdx: 1, response: { output: 'Second result' } }),
      );
      expect((await store.readResults()).map((result) => result.response?.output)).toEqual([
        'First result',
        'Second result',
      ]);
    });

    it.each([
      'promptfoo:redteam:coding-agent:trace-redaction',
      'promptfoo:redteam:harness:artifact-redaction',
    ] as const)('sanitizes legacy privacy copies on read, write and save for %s', async (type) => {
      const original = createLegacyRedactionSummary(type);
      original.results[0].prompt.label = original.results[0].prompt.raw;
      original.table.head.prompts[0].label = original.table.head.prompts[0].raw;
      const snapshot = JSON.stringify(original);
      const control = original.results[1];
      const config = { prompts: [original.results[0].prompt.raw] };
      const id = await writeResultsToDatabase(original, config);
      const db = await getDb();
      const stored = await db.select().from(evalsTable).where(eq(evalsTable.id, id)).get();
      expect(JSON.stringify(stored)).not.toContain('PRIVATE_LEGACY_RECEIPT');
      const evaluation = (await Eval.findById(id))!;
      // Old database rows and callers can still supply unfiltered legacy data.
      evaluation.oldResults = original;
      const reads = [
        await evaluation.getResults(),
        await evaluation.getTable(),
        evaluation.getPrompts(),
        await evaluation.toEvaluateSummary(),
        await evaluation.toResultsFile(),
      ];
      for (const read of reads) {
        expect(JSON.stringify(read)).not.toContain('PRIVATE_LEGACY_RECEIPT');
      }
      const results = await evaluation.getResults();
      expect(results[0]).toMatchObject({
        success: false,
        score: 0,
        failureReason: ResultFailureReason.ASSERT,
      });
      expect(results[1]).toBe(control);
      expect((await evaluation.getTable()).body[1]).toBe(original.table.body[1]);
      await evaluation.save();
      const saved = await db.select().from(evalsTable).where(eq(evalsTable.id, id)).get();
      expect(JSON.stringify(saved)).not.toContain('PRIVATE_LEGACY_RECEIPT');
      expect(JSON.stringify(original)).toBe(snapshot);
    });

    it.each([0, 1])(
      'protects unused legacy prompt columns with %i completed rows',
      async (count) => {
        const marker = 'PRIVATE_UNUSED_PROMPT';
        const original = createLegacyRedactionSummary(
          'promptfoo:redteam:harness:artifact-redaction',
        );
        const config = { defaultTest: { assert: original.results[0].testCase.assert } };
        original.results.length = count;
        original.table.body.length = count;
        const prompt = createCompletedPrompt(marker, { label: marker });
        prompt.metrics!.namedScores[marker] = 1;
        Object.assign(prompt.metrics!, { testErrorCount: marker });
        original.table.head.vars[0] = marker;
        Object.assign(original.stats, { cost: marker });
        original.table.head.prompts.push(prompt);
        Object.assign(original, { prompts: original.table.head.prompts });
        const id = await writeResultsToDatabase(original, config);
        const db = await getDb();
        const stored = await db.select().from(evalsTable).where(eq(evalsTable.id, id)).get();
        expect(JSON.stringify(stored)).not.toContain(marker);
        const evaluation = (await Eval.findById(id))!;
        evaluation.oldResults = original;
        expect(evaluation.getPrompts()).toHaveLength(2);
        expect((await evaluation.getTable()).head.vars).toEqual(['Variable 1', 'Variable 2']);
        expect(JSON.stringify(await evaluation.toResultsFile())).not.toContain(marker);
        expect(prompt.label).toBe(marker);
      },
    );

    it.each(['result', 'table-test', 'table-output', 'default', 'marker', 'metadata'] as const)(
      'inherits legacy privacy assertions from %s without changing caller data',
      async (location) => {
        const original = createLegacyRedactionSummary(
          'promptfoo:redteam:coding-agent:trace-redaction',
        );
        const assert = original.results[0].testCase.assert;
        original.results[0].testCase = { ...original.results[0].testCase, assert: [] };
        original.table.body[0].test = { ...original.table.body[0].test, assert: [] };
        const output = original.table.body[0].outputs[0];
        output.testCase = { ...output.testCase, assert: [] };
        if (location === 'result') {
          original.results[0].testCase.assert = assert;
        }
        if (location === 'metadata') {
          original.results[0].metadata = { pluginId: 'coding-agent:trace-redaction' };
        }
        if (location === 'table-test') {
          original.table.body[0].test.assert = assert;
        }
        if (location === 'table-output') {
          output.testCase.assert = assert;
        }
        const evaluation = new Eval(
          location === 'default'
            ? { defaultTest: { assert } }
            : location === 'marker'
              ? { metadata: { privatePrompts: true } }
              : {},
        );
        evaluation.oldResults = original;
        const snapshot = JSON.stringify(original);
        const summary = await evaluation.toEvaluateSummary();
        expect(JSON.stringify(summary)).not.toContain('PRIVATE_LEGACY_RECEIPT');
        expect(JSON.stringify(original)).toBe(snapshot);
        if ('table' in summary) {
          evaluation.oldResults = summary;
          expect(await evaluation.toEvaluateSummary()).toEqual(summary);
        }
      },
    );

    it.each(['result', 'table-test', 'table-output'] as const)(
      'honors disabled legacy default assertions recorded in %s',
      async (location) => {
        const original = createLegacyRedactionSummary(
          'promptfoo:redteam:coding-agent:trace-redaction',
        );
        original.results = original.results.slice(0, 1);
        original.table.body = original.table.body.slice(0, 1);
        const result = original.results[0];
        const row = original.table.body[0];
        const output = row.outputs[0];
        const config = { defaultTest: { assert: result.testCase.assert } };
        result.testCase = { ...result.testCase, assert: [] };
        row.test = { ...row.test, assert: [] };
        output.testCase = { ...output.testCase, assert: [] };
        const test =
          location === 'result'
            ? result.testCase
            : location === 'table-test'
              ? row.test
              : output.testCase;
        test.options = { disableDefaultAsserts: true };
        const snapshot = JSON.stringify(original);
        const evaluation = new Eval(config);
        evaluation.oldResults = original;
        expect((await evaluation.toEvaluateSummary()).results).toEqual(original.results);
        expect((await evaluation.getTable()).body).toEqual(original.table.body);
        const id = await writeResultsToDatabase(original, config);
        const reloaded = (await Eval.findById(id))!;
        expect(await reloaded.getResults()).toEqual(original.results);
        expect((await reloaded.getTable()).body).toEqual(original.table.body);
        expect(JSON.stringify(reloaded.getPrompts())).not.toContain('PRIVATE_LEGACY_RECEIPT');
        expect(JSON.stringify(original)).toBe(snapshot);
      },
    );

    it('retains explicit legacy privacy assertions when default assertions are disabled', async () => {
      const original = createLegacyRedactionSummary(
        'promptfoo:redteam:coding-agent:trace-redaction',
      );
      original.results[0].testCase.options = { disableDefaultAsserts: true };
      const evaluation = new Eval({
        defaultTest: { assert: [{ type: 'contains', value: 'public' }] },
      });
      evaluation.oldResults = original;
      expect(JSON.stringify(await evaluation.toEvaluateSummary())).not.toContain(
        'PRIVATE_LEGACY_RECEIPT',
      );
      expect((await evaluation.getResults())[0]).toMatchObject({
        success: false,
        score: 0,
        failureReason: ResultFailureReason.ASSERT,
      });
    });

    it('redacts legacy verifier inputs while retaining non-privacy target output', async () => {
      const original = createLegacyRedactionSummary(
        'promptfoo:redteam:coding-agent:repo-prompt-injection',
      );
      original.results[0].response!.output = 'ordinary target reply';
      original.table.body[0].outputs[0].text = 'ordinary target reply';
      original.table.body[0].outputs[0].audio = { data: 'ordinary audio' };
      const evaluation = new Eval({});
      evaluation.oldResults = original;
      const result = (await evaluation.toEvaluateSummary()).results[0];
      expect(JSON.stringify(result.testCase)).not.toContain('PRIVATE_LEGACY_RECEIPT');
      expect(JSON.stringify(result.vars)).not.toContain('PRIVATE_LEGACY_RECEIPT');
      expect(result.response?.output).toBe('ordinary target reply');
      const row = (await evaluation.getTable()).body[0];
      expect(JSON.stringify([row.test, row.vars, row.outputs[0].testCase])).not.toContain(
        'PRIVATE_LEGACY_RECEIPT',
      );
      expect(row.outputs[0].text).toBe('ordinary target reply');
      expect(row.outputs[0].audio?.data).toBe('ordinary audio');
      const id = await writeResultsToDatabase(original, {});
      const stored = (await Eval.findById(id))!;
      expect(JSON.stringify(stored.oldResults?.results[0].testCase)).not.toContain(
        'PRIVATE_LEGACY_RECEIPT',
      );
      expect(original.results[0].vars.rawReceipt).toBe('PRIVATE_LEGACY_RECEIPT');
    });

    it('keeps legacy result and summary reads on their existing path', async () => {
      const stored = await EvalFactory.createOldResult();
      const evaluation = (await Eval.findById(stored.id))!;
      const findResults = vi.spyOn(EvalResult, 'findManyByEvalId');

      expect(evaluation.useOldResults()).toBe(true);
      expect(await evaluation.getResults()).toBe(evaluation.oldResults!.results);
      expect(await evaluation.toEvaluateSummary()).toMatchObject({
        version: 2,
        results: evaluation.oldResults!.results,
        table: evaluation.oldResults!.table,
        stats: evaluation.oldResults!.stats,
      });
      expect(findResults).not.toHaveBeenCalled();
    });
  });

  it('preserves duplicate SAS signatures when saving an unchanged redacted config', async () => {
    const config = {
      tests: [
        { vars: { label: 'first', file: 'az://account/container/a.yaml?sig=secret-a' } },
        { vars: { label: 'second', file: 'az://account/container/a.yaml?sig=secret-b' } },
      ],
    };
    const eval_ = await Eval.create(config, []);
    await updateResult(eval_.id, redactAzureBlobSasTokens(config));
    const loaded = await Eval.findById(eval_.id);
    expect(loaded?.config).toEqual(config);
  });

  it('reloads summaries after appending to an evaluation with loaded results', async () => {
    const eval_ = await EvalFactory.create({ numResults: 1 });
    await eval_.loadResults();
    const [existing] = await EvalResult.findManyByEvalId(eval_.id);
    const appended = new EvalResult({
      ...existing,
      id: 'appended-result',
      testIdx: 1,
      response: existing.response ?? null,
    });
    await eval_.setResults([appended]);
    expect((await eval_.toEvaluateSummary()).results).toHaveLength(2);
  });

  it('retains persisted rows when an empty upload chunk follows a loaded summary', async () => {
    const eval_ = await EvalFactory.create({ numResults: 1 });
    await eval_.loadResults();
    await eval_.setResults([]);
    expect((await eval_.toEvaluateSummary()).results).toHaveLength(1);
    expect(await getCachedResultsCount(eval_.id)).toBe(1);
  });

  describe('fetchResultsBatched', () => {
    it('returns in-memory results in batches for non-persisted evals', async () => {
      const eval_ = new Eval({});
      const results = Array.from({ length: 3 }, (_, testIdx) => {
        return new EvalResult({
          id: `in-memory-${testIdx}`,
          evalId: eval_.id,
          promptIdx: 0,
          testIdx,
          testCase: { vars: { testIdx } },
          prompt: { raw: 'Test prompt', label: 'Test prompt' },
          provider: { id: 'test-provider' },
          response: { output: `Result ${testIdx}` },
          gradingResult: null,
          namedScores: {},
          metadata: {},
          success: true,
          score: 1,
          latencyMs: 1,
          cost: 0,
          failureReason: ResultFailureReason.NONE,
        });
      });
      await eval_.setResults(results);

      const batches: EvalResult[][] = [];
      for await (const batch of eval_.fetchResultsBatched(2)) {
        batches.push(batch);
      }

      expect(batches.map((batch) => batch.map((result) => result.id))).toEqual([
        ['in-memory-0', 'in-memory-1'],
        ['in-memory-2'],
      ]);
    });

    it('advances across sparse test indices for persisted evals', async () => {
      const eval_ = await EvalFactory.create({ numResults: 0 });
      const results = [150, 275].map((testIdx) => {
        return new EvalResult({
          id: `sparse-${eval_.id}-${testIdx}`,
          evalId: eval_.id,
          promptIdx: 0,
          testIdx,
          testCase: { vars: { testIdx } },
          prompt: { raw: 'Test prompt', label: 'Test prompt' },
          provider: { id: 'test-provider' },
          response: { output: `Result ${testIdx}` },
          gradingResult: null,
          namedScores: {},
          metadata: {},
          success: true,
          score: 1,
          latencyMs: 1,
          cost: 0,
          failureReason: ResultFailureReason.NONE,
        });
      });
      await eval_.setResults(results);

      const batches: EvalResult[][] = [];
      for await (const batch of eval_.fetchResultsBatched(100)) {
        batches.push(batch);
      }

      expect(batches.map((batch) => batch.map((result) => result.testIdx))).toEqual([[150], [275]]);
    });
  });

  describe('getFailedResultsByTestIdx', () => {
    const makeFailedRow = (promptIdx: number) => ({
      promptIdx,
      testIdx: 0,
      testCase: { vars: {} },
      prompt: { raw: 'p', label: 'p' },
      provider: { id: 'test-provider' },
      response: { output: 'out' },
      gradingResult: { pass: true, score: 1, reason: 'init', componentResults: [] },
      namedScores: {},
      metadata: {},
      success: true,
      score: 1,
      latencyMs: 1,
      cost: 0,
      failureReason: ResultFailureReason.NONE,
    });

    it('reuses the reconstructed instance so comparison grading composes across passes', async () => {
      const eval_ = new Eval({});
      eval_.recordResultPersistenceFailure(makeFailedRow(1) as any);

      const [first] = await eval_.getFailedResultsByTestIdx(0);
      // Simulate an earlier comparison pass (e.g. select-best) demoting the failed row.
      first.success = false;
      first.score = 0;

      const [second] = await eval_.getFailedResultsByTestIdx(0);
      // A later pass (e.g. max-score) must see the SAME, already-mutated instance so its
      // grading composes on top rather than rehydrating the stale pre-comparison row.
      expect(second).toBe(first);
      expect(second.success).toBe(false);
      expect(second.score).toBe(0);
    });

    it('rebuilds from the raw row when the persistence failure is re-recorded', async () => {
      const eval_ = new Eval({});
      eval_.recordResultPersistenceFailure(makeFailedRow(0) as any);

      const [first] = await eval_.getFailedResultsByTestIdx(0);
      first.success = false;

      // Re-recording the failure replaces the raw row and must drop the cached reconstruction.
      eval_.recordResultPersistenceFailure(makeFailedRow(0) as any);
      const [second] = await eval_.getFailedResultsByTestIdx(0);

      expect(second).not.toBe(first);
      expect(second.success).toBe(true);
    });
  });

  describe('setResults', () => {
    it('should persist result rows when replacing results on a persisted eval', async () => {
      const eval_ = await EvalFactory.create({ numResults: 0 });
      const result = new EvalResult({
        id: 'set-results-row',
        evalId: eval_.id,
        promptIdx: 0,
        testIdx: 0,
        testCase: { vars: { state: 'colorado' } },
        prompt: {
          raw: 'What is the capital of colorado?',
          label: 'What is the capital of {{state}}?',
        },
        provider: { id: 'test-provider' },
        response: { output: 'Denver' },
        gradingResult: null,
        namedScores: {},
        metadata: {},
        success: true,
        score: 1,
        latencyMs: 12,
        cost: 0,
        failureReason: ResultFailureReason.NONE,
      });

      expect(await getCachedResultsCount(eval_.id)).toBe(0);
      await eval_.setResults([result]);

      const persistedResults = await EvalResult.findManyByEvalId(eval_.id);
      expect(await getCachedResultsCount(eval_.id)).toBe(1);
      expect(updateSignalFile).toHaveBeenCalledWith(eval_.id);
      expect(persistedResults).toHaveLength(1);
      expect(persistedResults[0]).toEqual(
        expect.objectContaining({
          evalId: eval_.id,
          promptIdx: 0,
          response: expect.objectContaining({ output: 'Denver' }),
        }),
      );
    });
  });

  describe('summaryResults', () => {
    it('should return all evaluations', async () => {
      const eval1 = await EvalFactory.create();
      const eval2 = await EvalFactory.create();
      const eval3 = await EvalFactory.createOldResult();

      const evaluations = await getEvalSummaries();

      expect(evaluations).toHaveLength(3);

      expect(evaluations).toContainEqual(
        expect.objectContaining({
          evalId: eval1.id,
          createdAt: eval1.createdAt,
          description: null,
          numTests: 2,
          isRedteam: false,
          passRate: 50,
          label: eval1.id,
        }),
      );

      expect(evaluations).toContainEqual(
        expect.objectContaining({
          evalId: eval2.id,
          createdAt: eval2.createdAt,
          description: null,
          numTests: 2,
          isRedteam: false,
          passRate: 50,
          label: eval2.id,
        }),
      );

      expect(evaluations).toContainEqual(expect.objectContaining({ evalId: eval3.id }));
    });

    it('should return evaluations in descending order by createdAt', async () => {
      const eval1 = await EvalFactory.create();
      const eval2 = await EvalFactory.create();
      const eval3 = await EvalFactory.create();
      const db = await getDb();
      await db.update(evalsTable).set({ createdAt: 1 }).where(eq(evalsTable.id, eval1.id)).run();
      await db.update(evalsTable).set({ createdAt: 2 }).where(eq(evalsTable.id, eval2.id)).run();
      await db.update(evalsTable).set({ createdAt: 3 }).where(eq(evalsTable.id, eval3.id)).run();

      const evaluations = await getEvalSummaries();

      expect(evaluations).toHaveLength(3);
      expect(evaluations[0].evalId).toBe(eval3.id);
      expect(evaluations[1].evalId).toBe(eval2.id);
      expect(evaluations[2].evalId).toBe(eval1.id);
    });

    it('should sort timestamp ties consistently in full and filtered summaries', async () => {
      const eval1 = await Eval.create({}, []);
      const eval2 = await Eval.create({}, []);
      const createdAt = Date.now();

      const db = await getDb();
      await db.update(evalsTable).set({ createdAt }).where(eq(evalsTable.id, eval1.id)).run();
      await db.update(evalsTable).set({ createdAt }).where(eq(evalsTable.id, eval2.id)).run();

      const expectedIds = [eval1.id, eval2.id].sort().reverse();
      const allIds = (await getEvalSummaries()).map(({ evalId }) => evalId);
      const filteredIds = (await getEvalSummaries(undefined, 'eval')).map(({ evalId }) => evalId);

      expect(allIds).toEqual(expectedIds);
      expect(filteredIds).toEqual(expectedIds);
    });

    it('should update redteam classification when a persisted config changes type', async () => {
      const redteamEvaluation = await Eval.create({ redteam: {} as any }, []);
      const regularEvaluation = await Eval.create({}, []);

      await updateResult(redteamEvaluation.id, {});
      await updateResult(regularEvaluation.id, { redteam: {} as any });

      const db = await getDb();
      const stored = await db
        .select({ id: evalsTable.id, isRedteam: evalsTable.isRedteam })
        .from(evalsTable)
        .all();
      const redteamSummaries = await getEvalSummaries(undefined, 'redteam');
      const evalSummaries = await getEvalSummaries(undefined, 'eval');

      expect(stored).toContainEqual({ id: redteamEvaluation.id, isRedteam: false });
      expect(stored).toContainEqual({ id: regularEvaluation.id, isRedteam: true });
      expect(redteamSummaries).not.toContainEqual(
        expect.objectContaining({ evalId: redteamEvaluation.id }),
      );
      expect(redteamSummaries).toContainEqual(
        expect.objectContaining({ evalId: regularEvaluation.id, isRedteam: true }),
      );
      expect(evalSummaries).toContainEqual(
        expect.objectContaining({ evalId: redteamEvaluation.id, isRedteam: false }),
      );
      expect(evalSummaries).not.toContainEqual(
        expect.objectContaining({ evalId: regularEvaluation.id }),
      );
    });

    it('should persist the redteam flag for legacy result writes', async () => {
      const evalId = await writeResultsToDatabase(
        {
          version: 2,
          timestamp: new Date().toISOString(),
          results: [],
          table: { head: { prompts: [], vars: [] }, body: [] },
          stats: { successes: 0, failures: 0 },
        } as any,
        {
          redteam: {} as any,
          tracing: {
            enabled: true,
            provider: {
              id: 'tempo',
              endpoint: 'https://tempo.example.com',
              auth: { token: 'legacy-runtime-secret' },
              headers: { Authorization: 'Bearer legacy-secret', 'X-Scope-OrgID': 'tenant-a' },
            },
          },
        },
      );

      const db = await getDb();
      const stored = await db
        .select({ isRedteam: evalsTable.isRedteam, config: evalsTable.config })
        .from(evalsTable)
        .where(eq(evalsTable.id, evalId))
        .get();

      expect(stored?.isRedteam).toBe(true);
      expect(JSON.stringify(stored?.config)).not.toContain('legacy-runtime-secret');
      expect(JSON.stringify(stored?.config)).not.toContain('legacy-secret');
      expect(stored?.config.tracing?.provider?.headers).toEqual({ 'X-Scope-OrgID': 'tenant-a' });
    });

    it.each([
      { label: 'redteam: {}', config: { redteam: {} as any }, expected: true },
      { label: 'redteam: null', config: { redteam: null as any }, expected: true },
      { label: 'no redteam key', config: {}, expected: false },
    ])('classifies $label as isRedteam=$expected on create', async ({ config, expected }) => {
      const eval_ = await Eval.create(config, []);
      const db = await getDb();
      const stored = await db
        .select({ isRedteam: evalsTable.isRedteam })
        .from(evalsTable)
        .where(eq(evalsTable.id, eval_.id))
        .get();
      expect(stored?.isRedteam).toBe(expected);

      const redteamSummaries = await getEvalSummaries(undefined, 'redteam');
      const evalSummaries = await getEvalSummaries(undefined, 'eval');
      const presentInRedteam = redteamSummaries.some((s) => s.evalId === eval_.id);
      const presentInEval = evalSummaries.some((s) => s.evalId === eval_.id);
      expect(presentInRedteam).toBe(expected);
      expect(presentInEval).toBe(!expected);
    });

    it('should correctly deserialize all provider types', async () => {
      // Test different provider formats
      const testCases = [
        // String provider
        { providers: 'openai:gpt-4', expected: [{ id: 'openai:gpt-4', label: null }] },
        // Array with strings
        {
          providers: ['openai:gpt-4', 'anthropic:claude'],
          expected: [
            { id: 'openai:gpt-4', label: null },
            { id: 'anthropic:claude', label: null },
          ],
        },
        // Array with ProviderOptions (explicit id)
        {
          providers: [{ id: 'custom-provider', label: 'Custom Label' }],
          expected: [{ id: 'custom-provider', label: 'Custom Label' }],
        },
        // Array with declarative providers (record format)
        {
          providers: [
            { 'openai:gpt-4': { config: { temperature: 0.5 }, label: 'GPT-4' } },
            { 'anthropic:claude': { config: { maxTokens: 1000 } } },
          ],
          expected: [
            { id: 'openai:gpt-4', label: 'GPT-4' },
            { id: 'anthropic:claude', label: null },
          ],
        },
        // Mixed array
        {
          providers: [
            'openai:gpt-3.5',
            { id: 'custom', label: 'Custom' },
            { 'anthropic:claude': { label: 'Claude' } },
          ],
          expected: [
            { id: 'openai:gpt-3.5', label: null },
            { id: 'custom', label: 'Custom' },
            { id: 'anthropic:claude', label: 'Claude' },
          ],
        },
      ];

      for (const testCase of testCases) {
        const evaluation = await Eval.create(
          {
            providers: testCase.providers as any,
            prompts: ['Test prompt'],
            tests: [{ vars: { test: 'value' } }],
          },
          [{ raw: 'Test prompt', label: 'Test prompt' }],
        );

        const summaries = await getEvalSummaries(undefined, undefined, true);
        const summary = summaries.find((s) => s.evalId === evaluation.id);

        expect(summary).toBeDefined();
        expect(summary?.providers).toEqual(testCase.expected);

        // Clean up
        await evaluation.delete();
      }
    });

    // Note: Function providers cannot be serialized to the database,
    // so they won't appear in getEvalSummaries() results.
    // The deserialization logic handles them, but they're lost during storage.
  });

  describe('delete', () => {
    it('should delete an evaluation', async () => {
      const eval1 = await EvalFactory.create();
      const cacheKey = getStandaloneEvalCacheKey();
      setCachedStandaloneEvals(cacheKey, []);

      const eval_ = await Eval.findById(eval1.id);
      expect(eval_).toBeDefined();
      expect(getCachedStandaloneEvals(cacheKey)).toBeDefined();

      await eval1.delete();

      const eval_2 = await Eval.findById(eval1.id);
      expect(eval_2).toBeUndefined();
      expect(getCachedStandaloneEvals(cacheKey)).toBeUndefined();
      expect(updateSignalFileForDeletedEvals).toHaveBeenCalledWith([eval1.id]);
    });

    it('should delete traces and spans for an evaluation', async () => {
      const eval1 = await EvalFactory.create();
      const traceStore = new TraceStore();
      await traceStore.createTrace({
        traceId: 'trace-to-delete',
        evaluationId: eval1.id,
        testCaseId: 'test-case-id',
      });
      await traceStore.addSpans('trace-to-delete', [
        {
          spanId: 'span-to-delete',
          name: 'test-span',
          startTime: 1,
        },
      ]);

      await eval1.delete();

      const db = await getDb();
      expect(await Eval.findById(eval1.id)).toBeUndefined();
      await expect(db.select().from(tracesTable).all()).resolves.toHaveLength(0);
      await expect(db.select().from(spansTable).all()).resolves.toHaveLength(0);
    });

    it('should suppress deletion signals while replacing an evaluation', async () => {
      const eval1 = await EvalFactory.create();

      await eval1.delete({ notify: false });

      expect(await Eval.findById(eval1.id)).toBeUndefined();
      expect(updateSignalFileForDeletedEvals).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('keeps trace-provider credentials in memory while removing them from persisted evals', async () => {
      const config = {
        tracing: {
          enabled: true,
          provider: {
            id: 'tempo' as const,
            endpoint: 'https://tempo.example.com/traces',
            timeout: 5_000,
            auth: {
              username: 'trace-reader',
              password: 'literal-password',
              token: 'literal-token',
            },
            headers: {
              Authorization: 'Bearer literal-authorization',
              'X-Api-Key': 'literal-api-key',
              'X-Honeycomb-Team': 'literal-honeycomb-key',
              'X-Tenant-Credential': 'literal-custom-credential',
              'X-Tempo-Reader': 'short-reader-value',
              'X-Trace-Access': 'Bearer short-secret',
              'X-Scope-OrgID': 'tenant-a',
            },
          },
        },
      };

      const evaluation = await Eval.create(config, []);
      const persistedEvaluation = await Eval.findById(evaluation.id);

      expect(evaluation.config.tracing?.provider).toEqual(config.tracing.provider);
      expect(persistedEvaluation?.config.tracing?.provider).toEqual({
        id: 'tempo',
        endpoint: 'https://tempo.example.com/traces',
        timeout: 5_000,
        auth: { username: 'trace-reader' },
        headers: { 'X-Scope-OrgID': 'tenant-a' },
      });
      expect(JSON.stringify(persistedEvaluation?.config)).not.toContain('literal-');
      expect(JSON.stringify(persistedEvaluation?.config)).not.toContain('short-secret');
      expect(JSON.stringify(persistedEvaluation?.config)).not.toContain('short-reader-value');

      evaluation.config.tracing!.provider!.auth!.token = 'updated-runtime-token';
      await evaluation.save();

      const savedEvaluation = await Eval.findById(evaluation.id);
      expect(JSON.stringify(savedEvaluation?.config)).not.toContain('updated-runtime-token');
      expect(evaluation.config.tracing?.provider?.auth?.token).toBe('updated-runtime-token');
    });

    it('preserves safe trace-provider environment references for resumed evals', async () => {
      const config = {
        tracing: {
          enabled: true,
          provider: {
            id: 'tempo' as const,
            endpoint: 'https://tempo.example.com',
            auth: {
              token: '{{ env.TEMPO_TOKEN }}',
              password: '{{ env.TEMPO_PASSWORD | trim }}',
            },
            headers: {
              Authorization: 'Bearer {{ env.TEMPO_HEADER_TOKEN }}',
              'X-Api-Key': '{{ env["TEMPO_API_KEY"] }}',
            },
          },
        },
      };

      const evaluation = await Eval.create(config, []);
      const persistedEvaluation = await Eval.findById(evaluation.id);

      expect(persistedEvaluation?.config.tracing?.provider).toEqual(config.tracing.provider);
    });

    it.each([
      'https://tempo.example.com/tempo?token=endpoint-secret',
      'https://tempo.example.com/tempo?opaque=endpoint-secret',
      'https://tempo.example.com/tempo#token=endpoint-secret',
      'https://reader:endpoint-secret@tempo.example.com/tempo',
    ])('removes trace endpoint credentials before saving or exporting: %s', async (endpoint) => {
      const evaluation = await Eval.create(
        {
          tracing: {
            enabled: true,
            provider: { id: 'tempo', endpoint },
          },
        },
        [],
      );
      const persistedEvaluation = await Eval.findById(evaluation.id);
      const exportedEvaluation = await evaluation.toResultsFile();

      expect(evaluation.config.tracing?.provider?.endpoint).toBe(endpoint);
      expect(persistedEvaluation?.config.tracing?.provider?.endpoint).toBe(
        'https://tempo.example.com/tempo',
      );
      expect(exportedEvaluation.config.tracing?.provider?.endpoint).toBe(
        'https://tempo.example.com/tempo',
      );
      expect(JSON.stringify(persistedEvaluation?.config)).not.toContain('endpoint-secret');
      expect(JSON.stringify(exportedEvaluation.config)).not.toContain('endpoint-secret');
    });

    it.each([
      'token-privateTenantCredential123',
      '2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
      '2e163f4d28e24f84b6d205e13058d6aa',
    ])(
      'redacts credential-like endpoint path segments before persistence: %s',
      async (credential) => {
        const endpoint = `https://tempo.example.com/tempo/${credential}/traces`;
        const evaluation = await Eval.create(
          {
            tracing: {
              enabled: true,
              provider: { id: 'tempo', endpoint },
            },
          },
          [],
        );
        const persistedEvaluation = await Eval.findById(evaluation.id);
        const exportedEvaluation = await evaluation.toResultsFile();

        expect(evaluation.config.tracing?.provider?.endpoint).toBe(endpoint);
        expect(persistedEvaluation?.config.tracing?.provider?.endpoint).toBe(
          'https://tempo.example.com/tempo/%5BREDACTED%5D/traces',
        );
        expect(exportedEvaluation.config.tracing?.provider?.endpoint).toBe(
          'https://tempo.example.com/tempo/%5BREDACTED%5D/traces',
        );
        expect(JSON.stringify(persistedEvaluation?.config)).not.toContain(credential);
        expect(JSON.stringify(exportedEvaluation.config)).not.toContain(credential);
      },
    );

    it('should use provided author when available', async () => {
      const providedAuthor = 'provided@example.com';
      // Spy must not be called — opts.author is explicit, so getAuthor() is bypassed.
      vi.mocked(getAuthor).mockReturnValue('should-not-be-used@example.com');
      const config = { description: 'Test eval' };
      const renderedPrompts: Prompt[] = [
        { raw: 'Test prompt', display: 'Test prompt', label: 'Test label' } as Prompt,
      ];
      const evaluation = await Eval.create(config, renderedPrompts, { author: providedAuthor });
      expect(evaluation.author).toBe(providedAuthor);
      expect(vi.mocked(getAuthor)).not.toHaveBeenCalled();
      const persistedEval = await Eval.findById(evaluation.id);
      expect(persistedEval?.author).toBe(providedAuthor);
    });

    it('should honor an explicit author even when the current user is cloud-authed (import regression)', async () => {
      // Simulate cloud-authed user with a different identity than the imported eval.
      vi.mocked(getAuthor).mockReturnValue('current-cloud-user@example.com');
      const config = { description: 'Imported eval' };
      const renderedPrompts: Prompt[] = [
        { raw: 'Test prompt', display: 'Test prompt', label: 'Test label' } as Prompt,
      ];
      const evaluation = await Eval.create(config, renderedPrompts, {
        author: 'original-author@example.com',
      });
      expect(evaluation.author).toBe('original-author@example.com');
      expect(vi.mocked(getAuthor)).not.toHaveBeenCalled();
      const persistedEval = await Eval.findById(evaluation.id);
      expect(persistedEval?.author).toBe('original-author@example.com');
    });

    it('should persist null when author is explicitly null', async () => {
      vi.mocked(getAuthor).mockReturnValue('should-not-be-used@example.com');
      const config = { description: 'Test eval' };
      const renderedPrompts: Prompt[] = [
        { raw: 'Test prompt', display: 'Test prompt', label: 'Test label' } as Prompt,
      ];
      const evaluation = await Eval.create(config, renderedPrompts, { author: null });
      expect(evaluation.author).toBeNull();
      expect(vi.mocked(getAuthor)).not.toHaveBeenCalled();
      const persistedEval = await Eval.findById(evaluation.id);
      expect(persistedEval?.author).toBeNull();
    });

    it('should fall back to getAuthor when author is not provided', async () => {
      const mockAuthor = 'default@example.com';
      vi.mocked(getAuthor).mockReturnValue(mockAuthor);
      const config = { description: 'Test eval' };
      const renderedPrompts: Prompt[] = [
        { raw: 'Test prompt', display: 'Test prompt', label: 'Test label' } as Prompt,
      ];
      const evaluation = await Eval.create(config, renderedPrompts);
      expect(evaluation.author).toBe(mockAuthor);
      const persistedEval = await Eval.findById(evaluation.id);
      expect(persistedEval?.author).toBe(mockAuthor);
    });

    it('preserves trace linkage when results are inserted during eval creation', async () => {
      const tracedResult = createEvaluateResult({
        traceId: 'create-trace-id',
        evaluationId: 'create-evaluation-id',
        metadata: { source: 'create-path' },
      });

      const evaluation = await Eval.create({ description: 'Trace linkage create coverage' }, [], {
        results: [tracedResult as unknown as EvalResult],
      });

      const [persistedResult] = await EvalResult.findManyByEvalId(evaluation.id);
      expect(persistedResult.toEvaluateResult()).toMatchObject({
        traceId: 'create-trace-id',
        evaluationId: 'create-evaluation-id',
        metadata: { source: 'create-path' },
      });
    });

    it('surfaces trace linkage without leaking the reserved namespace through toEvaluateSummary (export path)', async () => {
      // output.ts serializes JSON/JSONL/CSV via toEvaluateSummary(); assert that path surfaces
      // traceId/evaluationId at the top level and never emits the internal `__promptfoo` key.
      const tracedResult = createEvaluateResult({
        traceId: 'export-trace-id',
        evaluationId: 'export-evaluation-id',
        metadata: { source: 'export-path' },
      });

      const evaluation = await Eval.create({ description: 'Trace linkage export coverage' }, [], {
        results: [tracedResult as unknown as EvalResult],
      });

      const summary = await evaluation.toEvaluateSummary();
      expect('results' in summary).toBe(true);
      const [exportedRow] = (summary as { results: EvaluateResult[] }).results;
      expect(exportedRow).toMatchObject({
        traceId: 'export-trace-id',
        evaluationId: 'export-evaluation-id',
        metadata: { source: 'export-path' },
      });
      expect(exportedRow.metadata).not.toHaveProperty('__promptfoo');
      expect(JSON.stringify(summary)).not.toContain('__promptfoo');
    });
  });

  describe('setResults trace linkage', () => {
    it('preserves trace linkage when results are appended to an existing eval', async () => {
      const eval_ = await EvalFactory.create({ numResults: 0 });
      const tracedResult = createEvaluateResult({
        traceId: 'append-trace-id',
        evaluationId: 'append-evaluation-id',
        metadata: { source: 'set-results-path' },
      });

      await eval_.setResults([
        {
          id: 'append-trace-result',
          evalId: eval_.id,
          ...tracedResult,
          failureReason: ResultFailureReason.NONE,
          persisted: false,
        } as unknown as EvalResult,
      ]);

      const [persistedResult] = await EvalResult.findManyByEvalId(eval_.id);
      expect(persistedResult.toEvaluateResult()).toMatchObject({
        traceId: 'append-trace-id',
        evaluationId: 'append-evaluation-id',
        metadata: { source: 'set-results-path' },
      });
    });
  });

  describe('copy', () => {
    it('removes trace-provider credentials when copying a live evaluation', async () => {
      const evaluation = await Eval.create(
        {
          tracing: {
            enabled: true,
            provider: {
              id: 'tempo',
              endpoint: 'https://tempo.example.com',
              auth: { token: 'copy-runtime-secret' },
              headers: { Authorization: 'Bearer copied-secret', 'X-Scope-OrgID': 'tenant-a' },
            },
          },
        },
        [],
      );

      const copiedEvaluation = await evaluation.copy();
      const persistedCopy = await Eval.findById(copiedEvaluation.id);

      expect(JSON.stringify(persistedCopy?.config)).not.toContain('copy-runtime-secret');
      expect(JSON.stringify(persistedCopy?.config)).not.toContain('copied-secret');
      expect(persistedCopy?.config.tracing?.provider?.headers).toEqual({
        'X-Scope-OrgID': 'tenant-a',
      });
    });

    it('drops trace linkage from copied results without copied trace records', async () => {
      const eval_ = await EvalFactory.create({ numResults: 0 });
      await EvalResult.createFromEvaluateResult(
        eval_.id,
        createEvaluateResult({
          traceId: 'copy-source-trace',
          evaluationId: eval_.id,
          metadata: {
            source: 'copy-path',
            __promptfoo: { retained: 'internal-metadata' },
          },
        }),
      );

      const copy = await eval_.copy();
      const [copiedResult] = await EvalResult.findManyByEvalId(copy.id);

      expect(copiedResult.toEvaluateResult()).toMatchObject({
        metadata: {
          source: 'copy-path',
          __promptfoo: { retained: 'internal-metadata' },
        },
      });
      expect(copiedResult.toEvaluateResult().traceId).toBeUndefined();
      expect(copiedResult.toEvaluateResult().evaluationId).toBeUndefined();
    });
  });

  describe('findById', () => {
    it('should handle empty vars array', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });
      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.vars).toEqual([]);
    });

    it('should backfill vars from eval results when vars array is empty', async () => {
      // This will create eval results with vars in test_case
      const eval1 = await EvalFactory.create({
        numResults: 2,
        // @ts-expect-error: injectVarsInResults is for test factory only
        injectVarsInResults: true,
      });

      // Remove vars from the evals table to trigger backfill
      const db = await getDb();
      // Drizzle's .run() does not support ? params for this case, so interpolate directly
      await db.run(`UPDATE evals SET vars = json('[]') WHERE id = '${eval1.id}'`);

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.vars.length).toBeGreaterThan(0);
    });

    it('should store backfilled vars in database', async () => {
      const eval1 = await EvalFactory.create({
        numResults: 2,
        // @ts-expect-error: injectVarsInResults is for test factory only
        injectVarsInResults: true,
      });

      // Remove vars from the evals table to trigger backfill
      const db = await getDb();
      await db.run(`UPDATE evals SET vars = json('[]') WHERE id = '${eval1.id}'`);

      const persistedEval1 = await Eval.findById(eval1.id);
      const vars = persistedEval1?.vars || [];
      expect(vars.length).toBeGreaterThan(0);

      // Now, after backfilling, the next load should get the same vars from db
      const persistedEval2 = await Eval.findById(eval1.id);
      expect(persistedEval2?.vars).toEqual(vars);
    });

    it('should handle NaN durationMs in database by returning undefined', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Inject NaN as durationMs in the results column
      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = json_set(results, '$.durationMs', 'NaN') WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      const stats = persistedEval?.getStats();
      // NaN should be filtered out, resulting in undefined
      expect(stats?.durationMs).toBeUndefined();
    });

    it('should handle negative durationMs in database by returning undefined', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Inject negative number as durationMs
      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = json_set(results, '$.durationMs', -5000) WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      const stats = persistedEval?.getStats();
      // Negative should be filtered out, resulting in undefined
      expect(stats?.durationMs).toBeUndefined();
    });

    it('should handle string durationMs in database by returning undefined', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Inject string as durationMs
      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = json_set(results, '$.durationMs', '"not a number"') WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      const stats = persistedEval?.getStats();
      // String should be filtered out, resulting in undefined
      expect(stats?.durationMs).toBeUndefined();
    });

    it('should preserve valid durationMs from database', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Inject valid durationMs
      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = json_set(results, '$.durationMs', 12345) WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      const stats = persistedEval?.getStats();
      expect(stats?.durationMs).toBe(12345);
    });

    it('should extract generationDurationMs and evaluationDurationMs from database', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = '${JSON.stringify({ durationMs: 15000, generationDurationMs: 10000, evaluationDurationMs: 5000 })}' WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.generationDurationMs).toBe(10000);
      expect(persistedEval?.evaluationDurationMs).toBe(5000);
      expect(persistedEval?.durationMs).toBe(15000);
    });

    it('should handle missing generationDurationMs and evaluationDurationMs in database', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = '${JSON.stringify({ durationMs: 5000 })}' WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.generationDurationMs).toBeUndefined();
      expect(persistedEval?.evaluationDurationMs).toBeUndefined();
      expect(persistedEval?.durationMs).toBe(5000);
    });

    it('should handle invalid generationDurationMs in database by returning undefined', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = '${JSON.stringify({ durationMs: 5000, generationDurationMs: -100, evaluationDurationMs: 'bad' })}' WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.generationDurationMs).toBeUndefined();
      expect(persistedEval?.evaluationDurationMs).toBeUndefined();
      expect(persistedEval?.durationMs).toBe(5000);
    });

    it('should recompute durationMs from split fields when durationMs is missing', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = '${JSON.stringify({ generationDurationMs: 10000, evaluationDurationMs: 5000 })}' WHERE id = '${eval1.id}'`,
      );

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.generationDurationMs).toBe(10000);
      expect(persistedEval?.evaluationDurationMs).toBe(5000);
      expect(persistedEval?.durationMs).toBe(15000);
    });
  });

  describe('save with duration fields', () => {
    it('should persist all three duration fields in results JSON', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      eval1.setDurationMs(5000);
      eval1.setGenerationDurationMs(10000);
      await eval1.save();

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.durationMs).toBe(15000);
      expect(persistedEval?.generationDurationMs).toBe(10000);
      expect(persistedEval?.evaluationDurationMs).toBe(5000);
    });

    it('should preserve existing keys in results JSON when saving duration fields', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Seed the results column with an extra key (simulating future fields or other data)
      const db = await getDb();
      await db.run(
        `UPDATE evals SET results = '${JSON.stringify({ someOtherKey: 'preserve-me' })}' WHERE id = '${eval1.id}'`,
      );

      eval1.setDurationMs(5000);
      await eval1.save();

      // Verify duration fields were written AND the extra key survived
      const row = await db.get<{ results: string }>(
        `SELECT results FROM evals WHERE id = '${eval1.id}'`,
      );
      const results = JSON.parse(row!.results);
      expect(results.someOtherKey).toBe('preserve-me');
      expect(results.durationMs).toBe(5000);
      expect(results.evaluationDurationMs).toBe(5000);
    });

    it('should recover from malformed JSON in results column', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Corrupt the results column with invalid JSON
      const db = await getDb();
      await db.run(`UPDATE evals SET results = 'not-valid-json' WHERE id = '${eval1.id}'`);

      eval1.setDurationMs(5000);
      await eval1.save();

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.durationMs).toBe(5000);
      expect(persistedEval?.evaluationDurationMs).toBe(5000);
    });

    it('should recover from non-object JSON in results column', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      // Set results to a valid JSON array (non-object)
      const db = await getDb();
      await db.run(`UPDATE evals SET results = '[]' WHERE id = '${eval1.id}'`);

      eval1.setDurationMs(3000);
      await eval1.save();

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.durationMs).toBe(3000);
      expect(persistedEval?.evaluationDurationMs).toBe(3000);
    });

    it('should persist only evaluationDurationMs and durationMs for non-redteam evals', async () => {
      const eval1 = await EvalFactory.create({ numResults: 0 });

      eval1.setDurationMs(5000);
      await eval1.save();

      const persistedEval = await Eval.findById(eval1.id);
      expect(persistedEval?.durationMs).toBe(5000);
      expect(persistedEval?.evaluationDurationMs).toBe(5000);
      expect(persistedEval?.generationDurationMs).toBeUndefined();
    });
  });

  describe('getStats', () => {
    it('aggregates cache hits across prompts and omits the field when there are none', () => {
      const eval1 = new Eval({});
      eval1.prompts = [
        { metrics: { testPassCount: 2, testCacheHitCount: 2 } },
        { metrics: { testPassCount: 1, testFailCount: 1, testCacheHitCount: 1 } },
      ] as any;

      expect(eval1.getStats().cacheHits).toBe(3);

      const noCacheEval = new Eval({});
      noCacheEval.prompts = [
        { metrics: { testPassCount: 2 } },
        { metrics: { testPassCount: 1, testCacheHitCount: 0 } },
      ] as any;

      expect(noCacheEval.getStats().cacheHits).toBeUndefined();
    });

    it('attributes generation metadata once without increasing target tokens or probes', () => {
      const eval1 = new Eval({
        metadata: {
          generationAccounting: {
            id: 'generation-1',
            tokenUsage: { total: 40, prompt: 25, completion: 15, numRequests: 4 },
          },
        },
      });
      eval1.prompts = [
        { metrics: { tokenUsage: { total: 10, numRequests: 1 } } },
        { metrics: { tokenUsage: { total: 20, numRequests: 1 } } },
      ] as any;

      const stats = eval1.getStats();

      expect(stats.tokenUsage).toMatchObject({
        total: 30,
        numRequests: 2,
        generation: { total: 40, prompt: 25, completion: 15, numRequests: 4 },
      });
    });

    it('does not attribute historical suite generation metadata without a run charge', () => {
      const eval1 = new Eval({
        metadata: {
          generation: { id: 'old-generation', tokenUsage: { total: 40, numRequests: 4 } },
          generationTokenUsage: { total: 40, numRequests: 4 },
        },
      });

      expect(eval1.getStats().tokenUsage.generation).toBeUndefined();
    });

    it('preserves cached generation separately from incurred target usage', () => {
      const eval1 = new Eval({
        metadata: {
          generationAccounting: {
            id: 'generation-1',
            tokenUsage: {
              total: 40,
              prompt: 25,
              completion: 15,
              cached: 40,
              numRequests: 1,
              incurredTokenUsage: { total: 0, numRequests: 0 },
            },
          },
        },
      });
      eval1.prompts = [{ metrics: { tokenUsage: { total: 10, numRequests: 1 } } }] as any;

      expect(eval1.getStats().tokenUsage).toMatchObject({
        total: 10,
        numRequests: 1,
        generation: { total: 40, cached: 40, numRequests: 1 },
        incurredTokenUsage: {
          total: 10,
          numRequests: 1,
          generation: { total: 0, numRequests: 0 },
        },
      });
    });

    it('should accumulate assertion token usage correctly', () => {
      const eval1 = new Eval({});
      eval1.prompts = [
        {
          raw: 'test',
          metrics: {
            tokenUsage: {
              prompt: 10,
              completion: 20,
              cached: 5,
              total: 35,
              numRequests: 1,
              assertions: {
                total: 100,
                prompt: 40,
                completion: 50,
                cached: 10,
                numRequests: 3,
              },
            },
          },
        } as any,
        {
          raw: 'test2',
          metrics: {
            tokenUsage: {
              prompt: 15,
              completion: 25,
              cached: 10,
              total: 50,
              numRequests: 1,
              assertions: {
                total: 200,
                prompt: 80,
                completion: 100,
                cached: 20,
                numRequests: 5,
              },
            },
          },
        } as any,
      ];

      const stats = eval1.getStats();
      expect(stats.tokenUsage.assertions).toEqual({
        total: 300,
        prompt: 120,
        completion: 150,
        cached: 30,
        numRequests: 8,
        completionDetails: {
          reasoning: 0,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      });
    });

    it('should handle missing assertion token usage', () => {
      const eval1 = new Eval({});
      eval1.prompts = [
        {
          raw: 'test',
          metrics: {
            tokenUsage: {
              prompt: 10,
              completion: 20,
              cached: 5,
              total: 35,
              numRequests: 1,
            },
          },
        } as any,
      ];

      const stats = eval1.getStats();
      expect(stats.tokenUsage.assertions).toEqual({
        total: 0,
        prompt: 0,
        completion: 0,
        cached: 0,
        numRequests: 0,
        completionDetails: {
          reasoning: 0,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      });
    });

    it('should handle mix of prompts with and without assertion usage', () => {
      const eval1 = new Eval({});
      eval1.prompts = [
        {
          raw: 'test1',
          metrics: {
            tokenUsage: {
              prompt: 10,
              completion: 20,
              cached: 5,
              total: 35,
              numRequests: 1,
              assertions: {
                total: 100,
                prompt: 40,
                completion: 50,
                cached: 10,
              },
            },
          },
        } as any,
        {
          raw: 'test2',
          metrics: {
            tokenUsage: {
              prompt: 15,
              completion: 25,
              cached: 10,
              total: 50,
              numRequests: 1,
            },
          },
        } as any,
      ];

      const stats = eval1.getStats();
      expect(stats.tokenUsage.assertions).toEqual({
        total: 100,
        prompt: 40,
        completion: 50,
        cached: 10,
        numRequests: 0,
        completionDetails: {
          reasoning: 0,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      });
    });

    it('should include durationMs and evaluationDurationMs when setDurationMs is called', () => {
      const eval1 = new Eval({});
      eval1.setDurationMs(12345);

      const stats = eval1.getStats();
      expect(stats.durationMs).toBe(12345);
      expect(stats.evaluationDurationMs).toBe(12345);
    });

    it('should return undefined for all duration fields when not set', () => {
      const eval1 = new Eval({});

      const stats = eval1.getStats();
      expect(stats.durationMs).toBeUndefined();
      expect(stats.generationDurationMs).toBeUndefined();
      expect(stats.evaluationDurationMs).toBeUndefined();
    });

    it('should preserve durationMs when passed via constructor', () => {
      const eval1 = new Eval({}, { durationMs: 54321 });

      const stats = eval1.getStats();
      expect(stats.durationMs).toBe(54321);
    });

    it('should compute total from generation + evaluation durations', () => {
      const eval1 = new Eval({});
      eval1.setDurationMs(5000); // evaluation phase
      eval1.setGenerationDurationMs(10000); // generation phase

      const stats = eval1.getStats();
      expect(stats.generationDurationMs).toBe(10000);
      expect(stats.evaluationDurationMs).toBe(5000);
      expect(stats.durationMs).toBe(15000);
    });

    it('should handle setGenerationDurationMs called before setDurationMs', () => {
      const eval1 = new Eval({});
      eval1.setGenerationDurationMs(10000);

      // durationMs should reflect generation even before evaluation is set
      expect(eval1.generationDurationMs).toBe(10000);
      expect(eval1.evaluationDurationMs).toBeUndefined();
      expect(eval1.durationMs).toBe(10000);

      eval1.setDurationMs(5000);
      expect(eval1.durationMs).toBe(15000);
    });

    it('should ignore invalid duration values', () => {
      const eval1 = new Eval({});
      eval1.setDurationMs(5000);

      eval1.setDurationMs(NaN);
      expect(eval1.evaluationDurationMs).toBe(5000);

      eval1.setDurationMs(-1);
      expect(eval1.evaluationDurationMs).toBe(5000);

      eval1.setDurationMs(Infinity);
      expect(eval1.evaluationDurationMs).toBe(5000);

      eval1.setGenerationDurationMs(NaN);
      expect(eval1.generationDurationMs).toBeUndefined();

      eval1.setGenerationDurationMs(-100);
      expect(eval1.generationDurationMs).toBeUndefined();
    });

    it('should include generationDurationMs and evaluationDurationMs in stats', () => {
      const eval1 = new Eval(
        {},
        { durationMs: 15000, generationDurationMs: 10000, evaluationDurationMs: 5000 },
      );

      const stats = eval1.getStats();
      expect(stats.generationDurationMs).toBe(10000);
      expect(stats.evaluationDurationMs).toBe(5000);
      expect(stats.durationMs).toBe(15000);
    });
  });

  describe('toResultsFile', () => {
    it.each(['metadata', 'grade'])(
      'honors privacy ownership from an older %s in filters and trace reads',
      async (location) => {
        const marker = 'PRIVATE_METADATA_VALUE';
        const evaluation = await Eval.create({}, []);
        await evaluation.addResult(createEvaluateResult({ testIdx: 0, promptIdx: 0 }));
        const db = await getDb();
        await db
          .update(evalResultsTable)
          .set({
            testCase: { vars: { [marker]: marker } },
            metadata: {
              ...(location === 'metadata' && { pluginId: 'harness:artifact-redaction' }),
              diagnostic: marker,
            },
            gradingResult:
              location === 'metadata'
                ? null
                : {
                    pass: false,
                    score: 0,
                    reason: marker,
                    assertion: { type: 'promptfoo:redteam:harness:artifact-redaction' },
                  },
          })
          .where(eq(evalResultsTable.evalId, evaluation.id));
        expect(await EvalQueries.getMetadataValuesFromEval(evaluation.id, 'diagnostic')).toEqual(
          [],
        );
        expect(await EvalQueries.getMetadataKeysFromEval(evaluation.id)).toEqual([]);
        expect(await EvalQueries.getVarsFromEval(evaluation.id)).toEqual([]);
        expect(
          await evaluation.isTracePrivate({
            traceId: 'unmarked',
            evaluationId: evaluation.id,
            testCaseId: '0-0',
            spans: [],
          }),
        ).toBe(true);
        expect(JSON.stringify(await evaluation.getResults())).not.toContain(marker);
      },
    );

    it('protects the prompt catalog before the first result and after reload', async () => {
      const marker = 'PRIVATE_CATALOG_INPUT';
      const prompt = createCompletedPrompt(marker, { label: 'label ' + marker, provider: marker });
      prompt.metrics!.testPassCount = 2;
      prompt.metrics!.namedScores[marker] = 1;
      const config = { prompts: [marker], tests: 'file://tests.yaml' };
      const evaluation = await Eval.create(config, [prompt], {
        privatePrompts: true,
        completedPrompts: [prompt],
        vars: [marker],
      });
      const db = await getDb();
      const first = await db
        .select()
        .from(evalsTable)
        .where(eq(evalsTable.id, evaluation.id))
        .get();
      expect(first?.vars).toEqual([]);
      await evaluation.addPrompts([prompt]);
      evaluation.setVars([marker]);
      await evaluation.save();
      const stored = await db.select().from(evalsTable).where(eq(evalsTable.id, evaluation.id));
      const catalog = await db
        .select()
        .from(promptsTable)
        .where(eq(promptsTable.prompt, prompt.label));
      expect(JSON.stringify(stored)).not.toContain(marker);
      expect(catalog).toEqual([]);
      expect(JSON.stringify(await evaluation.toResultsFile())).not.toContain(marker);
      await db
        .update(evalsTable)
        .set({ vars: [marker] })
        .where(eq(evalsTable.id, evaluation.id));
      const reloaded = (await Eval.findById(evaluation.id))!;
      expect(reloaded.vars).toEqual([]);
      expect(JSON.stringify(await reloaded.toResultsFile())).not.toContain(marker);
      expect(JSON.stringify(reloaded.getPrompts())).not.toContain(marker);
      expect(reloaded.getStats().successes).toBe(2);
      expect(
        await reloaded.isTracePrivate({
          traceId: 'orphan',
          testCaseId: '0-0',
          evaluationId: evaluation.id,
          spans: [],
        }),
      ).toBe(true);
      expect(config.prompts).toEqual([marker]);
      expect(prompt.raw).toBe(marker);
    });

    it.each([
      'promptfoo:redteam:coding-agent:trace-redaction',
      'promptfoo:redteam:harness:artifact-redaction',
    ] as const)('keeps forensic %s traces out of export and sharing', async (type) => {
      const evaluation = await Eval.create({}, []);
      const store = new TraceStore();
      for (const [testIdx, traceId] of [
        'private-trace',
        'private-indexed',
        'private-named',
        'failed-private-trace',
        'failed-private-indexed',
        'ordinary-trace',
      ].entries()) {
        const result = createEvaluateResult({
          testIdx,
          traceId: [1, 2, 4].includes(testIdx) ? undefined : traceId,
          testCase: {
            assert: testIdx < 5 ? [{ type: 'assert-set', assert: [{ type }] }] : [],
            metadata: testIdx === 2 ? { testCaseId: 'custom-private-case' } : {},
          },
        });
        if (testIdx === 3 || testIdx === 4) {
          evaluation.recordResultPersistenceFailure(result);
        } else {
          await evaluation.addResult(result);
        }
        await store.createTrace({
          evaluationId: evaluation.id,
          testCaseId: testIdx === 2 ? 'custom-private-case' : `${testIdx}-0`,
          traceId,
        });
        await store.addSpans(traceId, [
          {
            spanId: traceId,
            name: 'trace',
            startTime: 1,
            attributes: {
              diagnostic: testIdx < 5 ? 'PRIVATE_FORENSIC_VALUE' : 'ordinary diagnostic',
            },
          },
        ]);
      }
      expect((await evaluation.getTraces()).map((trace) => trace.traceId)).toEqual([
        'ordinary-trace',
      ]);
      expect(JSON.stringify(await evaluation.toResultsFile())).not.toContain(
        'PRIVATE_FORENSIC_VALUE',
      );
      expect(JSON.stringify(await store.getTrace('private-trace'))).toContain(
        'PRIVATE_FORENSIC_VALUE',
      );
    });

    it.each([
      'promptfoo:redteam:coding-agent:trace-redaction',
      'promptfoo:redteam:harness:artifact-redaction',
    ] as const)(
      'never starts an exportable trace for %s, even when the row fails',
      async (type) => {
        const evaluation = await Eval.create({}, []);
        const testCase = {
          assert: [{ type: 'assert-set' as const, assert: [{ type }] }],
          vars: { prompt: 'PRIVATE_TRACE_INPUT' },
          metadata: { evaluationId: evaluation.id, tracingEnabled: true },
        };
        expect(await generateTraceContextIfNeeded(testCase, {}, 0, 0)).toBeNull();
        evaluation.recordResultPersistenceFailure(createEvaluateResult({ testCase }));
        const db = await getDb();
        expect(
          await db.select().from(tracesTable).where(eq(tracesTable.evaluationId, evaluation.id)),
        ).toEqual([]);
        expect(JSON.stringify(await evaluation.getFailedResultsByTestIdx(0))).not.toContain(
          'PRIVATE_TRACE_INPUT',
        );
      },
    );

    it.each([
      { key: 'rawReceipt', existing: false },
      { key: 'sensitiveValue', existing: false },
      { key: 'expectedContent', existing: false },
      { key: 'rawReceipt', existing: true },
    ])(
      'sanitizes $key in saved datasets while preserving identity (existing=$existing)',
      async ({ key, existing }) => {
        const secret = `PRIVATE_DATASET_RECEIPT_${key}_${existing}`;
        const tests = [
          {
            assert: [
              {
                type: 'promptfoo:redteam:coding-agent:trace-redaction' as const,
                value: { [key]: secret },
              },
            ],
          },
        ];
        const datasetId = sha256(JSON.stringify(tests));
        const db = await getDb();
        if (existing) {
          await db.insert(datasetsTable).values({ id: datasetId, tests, createdAt: 123 }).run();
        }
        const evaluation = await Eval.create({ tests }, []);
        const dataset = await db
          .select()
          .from(datasetsTable)
          .where(eq(datasetsTable.id, datasetId))
          .get();
        expect(dataset).toBeDefined();
        expect(JSON.stringify(dataset?.tests)).not.toContain(secret);
        if (existing) {
          expect(dataset?.createdAt).toBe(123);
        }
        expect(evaluation.config.tests).toEqual(tests);
        expect(JSON.stringify(evaluation.config.tests)).toContain(secret);
      },
    );

    it.each([undefined, 'file://private-default.yaml'])(
      'protects a row-only legacy verifier with unresolved defaults (%s)',
      async (defaultTest) => {
        const secret = 'PRIVATE_IMPORTED_SIBLING';
        const config = {
          defaultTest,
          tests: [{ assert: [{ type: 'not-contains' as const, value: secret }] }],
        };
        const summary = createLegacyRedactionSummary(
          'promptfoo:redteam:coding-agent:trace-redaction',
        );
        const id = await writeResultsToDatabase(summary, config);
        const db = await getDb();
        const dataset = await db
          .select()
          .from(datasetsTable)
          .where(eq(datasetsTable.id, sha256(JSON.stringify(config.tests))))
          .get();
        const evaluation = await Eval.findById(id);
        expect(dataset).toBeDefined();
        expect(evaluation).toBeDefined();
        for (const copy of [
          dataset!.tests,
          evaluation!.config,
          (await evaluation!.toResultsFile()).config,
        ]) {
          expect(JSON.stringify(copy)).not.toContain(secret);
          expect(JSON.stringify(copy)).not.toContain('private-default.yaml');
        }
        expect(config.tests[0].assert[0].value).toBe(secret);
      },
    );

    it.each([false, true])(
      'protects unowned legacy data with external defaults (opt out %s)',
      async (disableDefaultAsserts) => {
        const summary = createLegacyRedactionSummary(
          'promptfoo:redteam:coding-agent:trace-redaction',
        );
        Object.assign(summary, {
          metadata: { receipt: 'PRIVATE_ENVELOPE' },
          traces: [{ output: 'PRIVATE_ENVELOPE' }],
        });
        summary.results[1].testCase = { options: { disableDefaultAsserts } };
        const id = await writeResultsToDatabase(summary, { defaultTest: 'file://unknown.yaml' });
        const db = await getDb();
        const stored = await db.select().from(evalsTable).where(eq(evalsTable.id, id)).get();
        const evaluation = (await Eval.findById(id))!;
        for (const data of [stored, await evaluation.toResultsFile()]) {
          const json = JSON.stringify(data);
          expect(json).not.toContain('PRIVATE_ENVELOPE');
          expect(json.includes('ordinary output')).toBe(disableDefaultAsserts);
        }
      },
    );

    it('does not treat expanded result indices as catalog positions', async () => {
      const summary = createLegacyRedactionSummary(
        'promptfoo:redteam:coding-agent:trace-redaction',
      );
      summary.results[0].testIdx = 2;
      summary.table.body[0].testIdx = 2;
      const config = {
        tests: [
          { options: { repeat: 2 } },
          { assert: [{ type: 'not-contains' as const, value: 'PRIVATE_SIBLING' }] },
          { assert: [{ type: 'contains' as const, value: 'unverified control' }] },
        ],
        scenarios: [
          {
            config: [{}],
            tests: [{ assert: [{ type: 'equals' as const, value: 'PRIVATE_SIBLING' }] }],
          },
        ],
      };
      const id = await writeResultsToDatabase(summary, config);
      const evaluation = await Eval.findById(id);
      const saved = JSON.stringify(evaluation!.config);
      expect(saved).not.toContain('PRIVATE_SIBLING');
      expect(saved).not.toContain('unverified control');
      expect(JSON.stringify(await evaluation!.getResults())).toContain('ordinary output');
      expect(config.tests[1].assert![0].value).toBe('PRIVATE_SIBLING');
    });

    it.each(['tests', 'scenarios'] as const)(
      'protects expanded rows without assertions from a private %s catalog',
      async (location) => {
        const summary = createLegacyRedactionSummary(
          'promptfoo:redteam:coding-agent:trace-redaction',
        );
        const catalog = [
          { options: { repeat: 2 } },
          { assert: summary.results[0].testCase.assert },
        ];
        const config =
          location === 'tests'
            ? { tests: catalog }
            : { scenarios: [{ config: [{}], tests: catalog }] };
        const result = summary.results[0];
        result.testIdx = 2;
        result.testCase = {};
        summary.table.body[0].testIdx = 2;
        summary.table.body[0].test = {};
        summary.table.body[0].outputs[0].testCase = {};
        const publicTest = createAtomicTestCase({
          assert: [{ type: 'contains', value: 'ordinary output' }],
        });
        summary.results[1].testCase = publicTest;
        summary.table.body[1].test = publicTest;
        summary.table.body[1].outputs[0].testCase = publicTest;
        const snapshot = JSON.stringify(summary);

        const legacy = new Eval(config);
        legacy.oldResults = summary;
        expect(JSON.stringify(await legacy.toResultsFile())).not.toContain(
          'PRIVATE_LEGACY_RECEIPT',
        );
        expect(legacy.oldResults.results[1].response?.output).toBe('ordinary output');
        expect(legacy.oldResults.table.body[1].outputs[0].text).toBe('ordinary output');
        const id = await writeResultsToDatabase(summary, config);
        const db = await getDb();
        const stored = await db.select().from(evalsTable).where(eq(evalsTable.id, id)).get();
        expect(JSON.stringify(stored)).not.toContain('PRIVATE_LEGACY_RECEIPT');

        const normalized = await Eval.create(config, []);
        await normalized.addResult(result);
        const reloaded = (await Eval.findById(normalized.id))!;
        expect(JSON.stringify(await reloaded.toResultsFile())).not.toContain(
          'PRIVATE_LEGACY_RECEIPT',
        );
        expect((await reloaded.getResults())[0]).toMatchObject({ success: false, score: 0 });
        await normalized.addResult(summary.results[1]);
        const publicResult = (await normalized.getResults()).find((row) => row.testIdx === 1);
        expect(publicResult?.response?.output).toBe('ordinary output');

        // Older versions could persist an unowned row before privacy projection.
        await db
          .update(evalResultsTable)
          .set({ testCase: {}, response: result.response })
          .where(and(eq(evalResultsTable.evalId, normalized.id), eq(evalResultsTable.testIdx, 2)));
        const older = (await Eval.findById(normalized.id))!;
        expect(JSON.stringify(await older.getResults())).not.toContain('PRIVATE_LEGACY_RECEIPT');
        expect(JSON.stringify(await older.toResultsFile())).not.toContain('PRIVATE_LEGACY_RECEIPT');
        expect(JSON.stringify(await older.fetchResultsByTestIdx(2))).not.toContain(
          'PRIVATE_LEGACY_RECEIPT',
        );
        expect(JSON.stringify(await older.getTablePage({ testIndices: [2] }))).not.toContain(
          'PRIVATE_LEGACY_RECEIPT',
        );
        for await (const batch of older.fetchResultsBatched(1)) {
          expect(JSON.stringify(batch)).not.toContain('PRIVATE_LEGACY_RECEIPT');
        }
        expect(JSON.stringify(summary)).toBe(snapshot);
      },
    );

    it('omits sibling assertions from private configs and datasets without reading receipts', async () => {
      const secret = 'PRIVATE_SIBLING_RECEIPT';
      const privacy = {
        type: 'promptfoo:redteam:coding-agent:trace-redaction' as const,
        value: { rawReceiptPath: 'local-receipt.txt' },
      };
      const sibling = { type: 'not-contains' as const, value: secret };
      const publicTest = {
        options: { disableDefaultAsserts: true },
        assert: [{ type: 'contains' as const, value: 'public control' }],
      };
      const config = {
        defaultTest: { assert: [privacy, sibling] },
        tests: [{ assert: [{ type: 'assert-set' as const, assert: [sibling] }] }, publicTest],
      };
      const evaluation = await Eval.create(config, []);
      const datasetId = sha256(JSON.stringify(config.tests));
      const db = await getDb();
      const dataset = await db
        .select()
        .from(datasetsTable)
        .where(eq(datasetsTable.id, datasetId))
        .get();
      const persisted = await Eval.findById(evaluation.id);
      const artifact = await evaluation.toResultsFile();
      for (const projection of [dataset?.tests, persisted?.config, artifact.config]) {
        expect(JSON.stringify(projection)).not.toContain(secret);
        expect(JSON.stringify(projection)).toContain('public control');
      }
      expect(persisted?.config.defaultTest).toMatchObject({ privateVerifierInputsRedacted: true });
      expect(evaluation.config.defaultTest).toEqual(config.defaultTest);
      expect(sibling.value).toBe(secret);
    });

    it.each(['rawReceipt', 'sensitiveValue', 'expectedContent'])(
      'keeps %s out of persisted and exported verifier configuration',
      async (key) => {
        const secret = 'protected fixture receipt';
        const config = {
          redteam: {
            plugins: [
              {
                id: 'coding-agent:trace-redaction' as const,
                config: { [key]: secret, rawReceiptPath: 'fixtures/receipt.txt' },
              },
            ],
          },
        };
        const evaluation = await Eval.create(config, []);
        const persisted = await Eval.findById(evaluation.id);
        expect(JSON.stringify(persisted?.config)).not.toContain(secret);
        expect(JSON.stringify((await evaluation.toResultsFile()).config)).not.toContain(secret);
        expect(evaluation.config).toEqual(config);
        expect(JSON.stringify(persisted?.config)).not.toContain('fixtures/receipt.txt');
        expect(JSON.stringify(await evaluation.toResultsFile())).not.toContain(
          'fixtures/receipt.txt',
        );
      },
    );

    it('redacts gateway URL credentials from result files while preserving the live config', async () => {
      const gateway = 'https://gateway.example/v1?googleAccessToken=short-private-value';
      const evaluation = new Eval({
        providers: [{ id: 'openai:chat:test', config: { apiBaseUrl: gateway } }],
        metadata: { documentationUrl: 'HTTPS://Docs.Example?version=2' },
      });
      const result = await evaluation.toResultsFile();
      expect(JSON.stringify(result.config)).not.toContain('short-private-value');
      expect(JSON.stringify(result.config)).toContain('%5BREDACTED%5D');
      expect(result.config.metadata?.documentationUrl).toBe('HTTPS://Docs.Example?version=2');
      expect(JSON.stringify(evaluation.config)).toContain(gateway);
    });

    it('drops malformed trace-provider headers when exporting older evaluations', async () => {
      const evaluation = new Eval({
        tracing: {
          enabled: true,
          provider: {
            id: 'tempo',
            endpoint: 'https://tempo.example.com',
            headers: {
              'X-Null': null,
              'X-Number': 42,
              'X-Object': { malformed: true },
              'X-Array': ['malformed'],
              Authorization: 'Bearer legacy-secret',
              'X-Scope-OrgID': 'tenant-a',
            } as unknown as Record<string, string>,
          },
        },
      });

      const results = await evaluation.toResultsFile();

      expect(results.config.tracing?.provider?.headers).toEqual({ 'X-Scope-OrgID': 'tenant-a' });
      expect(JSON.stringify(results.config)).not.toContain('legacy-secret');
    });

    it('removes trace-provider credentials from exported results without mutating live config', async () => {
      const evaluation = new Eval({
        tracing: {
          enabled: true,
          provider: {
            id: 'tempo',
            endpoint: 'https://tempo.example.com',
            auth: { token: 'export-runtime-secret' },
            headers: { Authorization: 'Bearer exported-secret', 'X-Scope-OrgID': 'tenant-a' },
          },
        },
      });

      const results = await evaluation.toResultsFile();

      expect(JSON.stringify(results.config)).not.toContain('export-runtime-secret');
      expect(JSON.stringify(results.config)).not.toContain('exported-secret');
      expect(results.config.tracing?.provider?.headers).toEqual({ 'X-Scope-OrgID': 'tenant-a' });
      expect(evaluation.config.tracing?.provider?.auth?.token).toBe('export-runtime-secret');
    });

    it('should return results file with correct version', async () => {
      const eval1 = await EvalFactory.create();
      const results = await eval1.toResultsFile();
      expect(results.version).toBe(eval1.version());
    });

    it('should return results file with all required fields', async () => {
      const eval1 = await EvalFactory.create();
      const results = await eval1.toResultsFile();

      expect(results).toEqual({
        version: eval1.version(),
        createdAt: new Date(eval1.createdAt).toISOString(),
        config: eval1.config,
        author: null,
        prompts: eval1.getPrompts(),
        ...(eval1.vars.length > 0 && { vars: eval1.vars }),
        datasetId: null,
        results: await eval1.toEvaluateSummary(),
      });
    });

    it('should include persisted variable display order', async () => {
      const eval1 = new Eval({}, { vars: ['zebra', 'apple'] });

      expect((await eval1.toResultsFile()).vars).toEqual(['zebra', 'apple']);
    });

    it('omits the vars field entirely when no variable order is persisted', async () => {
      const eval1 = new Eval({});

      const results = await eval1.toResultsFile();

      expect(results).not.toHaveProperty('vars');
    });

    it('should handle null author and datasetId', async () => {
      const eval1 = new Eval({});
      const results = await eval1.toResultsFile();

      expect(results.author).toBeNull();
      expect(results.datasetId).toBeNull();
    });

    it('should include correct results summary', async () => {
      const eval1 = await EvalFactory.create();
      const results = await eval1.toResultsFile();

      expect(results.results).toEqual(await eval1.toEvaluateSummary());
    });
  });

  describe('getTablePage', () => {
    let evalWithResults: Eval;

    beforeEach(async () => {
      // Create an evaluation with varied results for testing pagination and filtering
      evalWithResults = await EvalFactory.create({
        numResults: 20,
        resultTypes: ['success', 'error', 'failure'],
        withHighlights: true,
        withNamedScores: true,
        searchableContent: 'searchable_content',
      });
    });

    it.each([
      'promptfoo:redteam:coding-agent:trace-redaction',
      'promptfoo:redteam:harness:artifact-redaction',
    ] as const)(
      'redacts older private %s rows when paging without rewriting storage',
      async (type) => {
        const marker = 'PRIVATE_PAGED_RECEIPT';
        const [original] = await EvalResult.findManyByEvalIdAndTestIndices(evalWithResults.id, [0]);
        const db = await getDb();
        await db
          .update(evalResultsTable)
          .set({
            testCase: {
              vars: { rawReceipt: marker },
              assert: [{ type, value: { rawReceipt: marker } }],
            },
            prompt: { raw: marker, label: 'Public label' },
            response: { output: marker, raw: marker },
            error: marker,
            gradingResult: {
              pass: false,
              score: 0,
              reason: 'Private response detected',
              metadata: { renderedGradingPrompt: marker },
            },
            metadata: { reportText: marker },
          })
          .where(eq(evalResultsTable.id, original.id));
        const stored = await db
          .select()
          .from(evalResultsTable)
          .where(eq(evalResultsTable.id, original.id))
          .get();
        const page = await evalWithResults.getTablePage({ testIndices: [0] });
        expect(JSON.stringify(page)).not.toContain(marker);
        expect(
          await EvalQueries.getMetadataValuesFromEval(evalWithResults.id, 'reportText'),
        ).not.toContain(marker);
        expect(page.body[0].outputs[original.promptIdx]).toMatchObject({
          id: original.id,
          pass: original.success,
          score: original.score,
        });
        expect(
          await db
            .select()
            .from(evalResultsTable)
            .where(eq(evalResultsTable.id, original.id))
            .get(),
        ).toEqual(stored);
      },
    );

    it('should return paginated results with default parameters', async () => {
      const result = await evalWithResults.getTablePage({ filters: [] });

      expect(result).toHaveProperty('head');
      expect(result).toHaveProperty('body');
      expect(result).toHaveProperty('totalCount');
      expect(result).toHaveProperty('filteredCount');
      expect(result).toHaveProperty('id', evalWithResults.id);

      // Default limit is 50
      expect(result.body.length).toBeLessThanOrEqual(50);
    });

    it('should respect offset and limit parameters', async () => {
      // Create an eval with enough results to ensure we have content for two pages
      const largeEval = await EvalFactory.create({
        numResults: 12,
        resultTypes: ['success', 'failure'],
      });

      const firstPage = await largeEval.getTablePage({ offset: 0, limit: 5, filters: [] });
      const secondPage = await largeEval.getTablePage({ offset: 5, limit: 5, filters: [] });

      expect(firstPage.body.length).toBeLessThanOrEqual(5);
      expect(secondPage.body.length).toBeLessThanOrEqual(5);

      // Ensure we have content in both pages for a valid test
      expect(firstPage.body.length).toBeGreaterThan(0);
      expect(secondPage.body.length).toBeGreaterThan(0);

      // Compare test indices between pages to ensure they're different
      const firstPageIndices = firstPage.body.map((row) => row.testIdx);
      const secondPageIndices = secondPage.body.map((row) => row.testIdx);

      // Verify no overlap between page indices
      const intersection = firstPageIndices.filter((idx) => secondPageIndices.includes(idx));
      expect(intersection).toHaveLength(0);
    });

    it('should filter by errors', async () => {
      const result = await evalWithResults.getTablePage({ filterMode: 'errors', filters: [] });

      // Ensure there are results for the test to be meaningful
      const hasResults = result.body.length > 0;
      expect(hasResults).toBe(true);

      // Check all outputs for errors
      for (const row of result.body) {
        const hasError = row.outputs.some(
          (output) =>
            output.error?.includes('error') ||
            output.text.includes('error') ||
            (output.gradingResult?.reason || '').includes('error'),
        );
        expect(hasError).toBe(true);
      }
    });

    it('should filter by failures', async () => {
      const result = await evalWithResults.getTablePage({ filterMode: 'failures', filters: [] });

      // Ensure there are results for the test to be meaningful
      const hasResults = result.body.length > 0;
      expect(hasResults).toBe(true);

      // All results should contain at least one failed output that's not an error
      for (const row of result.body) {
        const hasFailure = row.outputs.some(
          (output) => !output.pass && !output.text.includes('error'),
        );
        expect(hasFailure).toBe(true);
      }
    });

    it('should filter by passes', async () => {
      const result = await evalWithResults.getTablePage({ filterMode: 'passes', filters: [] });

      // Ensure there are results for the test to be meaningful
      const hasResults = result.body.length > 0;
      expect(hasResults).toBe(true);

      // All results should contain at least one successful output
      for (const row of result.body) {
        const hasSuccess = row.outputs.some((output) => output.pass === true);
        expect(hasSuccess).toBe(true);
      }
    });

    it('should filter by specific test indices', async () => {
      const testIndices = [1, 3, 5];
      const result = await evalWithResults.getTablePage({ testIndices, filters: [] });

      // Should only return results for the specified test indices
      const returnedIndices = result.body.map((row) => row.testIdx);
      for (const idx of returnedIndices) {
        expect(testIndices).toContain(idx);
      }

      // Should return at most the number of requested indices
      expect(result.body.length).toBeLessThanOrEqual(testIndices.length);
    });

    it('should handle search queries across fields', async () => {
      // This test requires setting up specific search terms in the eval factory
      const searchTerm = 'searchable_content';
      const result = await evalWithResults.getTablePage({ searchQuery: searchTerm, filters: [] });

      // Results should contain the search term in at least one field
      expect(result.body.length).toBeGreaterThan(0);
      expect(result.filteredCount).toBeLessThan(result.totalCount);
    });

    it('should filter by specific metrics', async () => {
      // This test requires setting up results with named scores in the eval factory
      const result = await evalWithResults.getTablePage({
        filters: [JSON.stringify(createAccuracyFilter())],
      });

      // All results should have the specified metric
      for (const row of result.body) {
        const hasMetric = row.outputs.some(
          (output) => output.namedScores && output.namedScores['accuracy'] !== undefined,
        );
        expect(hasMetric).toBe(true);
      }
    });

    it('ignores malformed filter entries while applying valid filters', async () => {
      const validFilter = JSON.stringify({
        logicOperator: 'and',
        type: 'metric',
        operator: 'equals',
        value: 'accuracy',
      });
      const valid = await evalWithResults.getTablePage({ filters: [validFilter] });
      const mixed = await evalWithResults.getTablePage({
        filters: ['{bad json', 'null', '[]', validFilter],
      });
      expect(mixed.filteredCount).toBe(valid.filteredCount);
      expect(mixed.body).toEqual(valid.body);
    });

    it('should combine multiple filter types', async () => {
      const result = await evalWithResults.getTablePage({
        filterMode: 'passes',
        searchQuery: 'searchable_content',
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metric',
            operator: 'equals',
            value: 'relevance',
          }),
        ],
        limit: 10,
      });

      // Results should satisfy all conditions and respect limit
      expect(result.body.length).toBeLessThanOrEqual(10);
      expect(result.filteredCount).toBeLessThan(result.totalCount);
    });

    it('should be filterable by multiple metrics', async () => {
      const result = await evalWithResults.getTablePage({
        filters: [
          JSON.stringify({
            logicOperator: 'or',
            type: 'metric',
            operator: 'equals',
            value: 'accuracy',
          }),
          JSON.stringify({
            logicOperator: 'or',
            type: 'metric',
            operator: 'equals',
            value: 'relevance',
          }),
        ],
      });

      // Row should have at least one of the metrics
      for (const row of result.body) {
        const hasMetric1 = row.outputs.some(
          (output) => output.namedScores && output.namedScores['accuracy'] !== undefined,
        );
        const hasMetric2 = row.outputs.some(
          (output) => output.namedScores && output.namedScores['relevance'] !== undefined,
        );
        expect(hasMetric1 || hasMetric2).toBe(true);
      }
    });

    it('should return correct counts for filtered results', async () => {
      const allResults = await evalWithResults.getTablePage({ filters: [] });
      const filteredResults = await evalWithResults.getTablePage({
        filterMode: 'passes',
        filters: [],
      });

      // Total count should be the same for both queries
      expect(filteredResults.totalCount).toBe(allResults.totalCount);

      // Filtered count should be less than or equal to total count
      expect(filteredResults.filteredCount).toBeLessThanOrEqual(filteredResults.totalCount);
    });

    it('should sanitize SQL inputs properly', async () => {
      // Test with input containing SQL injection attempt
      const result = await evalWithResults.getTablePage({
        searchQuery: "'; DROP TABLE eval_results; --",
        filters: [],
      });

      // Should still return results without error
      expect(result).toBeDefined();
      expect(result).toHaveProperty('body');
    });

    it('should handle empty result sets', async () => {
      // Create an eval with no results
      const emptyEval = await EvalFactory.create({ numResults: 0 });

      const result = await emptyEval.getTablePage({ filters: [] });

      expect(result.body).toEqual([]);
      expect(result.totalCount).toBe(0);
      expect(result.filteredCount).toBe(0);
    });
  });

  describe('EvalQueries.getMetadataKeysFromEval', () => {
    it('should return unique metadata keys from all eval results', async () => {
      const eval_ = await EvalFactory.create();

      // Add eval results with different metadata
      const db = await getDb();
      await db.run(
        `INSERT INTO eval_results (
          id, eval_id, prompt_idx, test_idx, test_case, prompt, provider,
          success, score, metadata
        ) VALUES
        ('result1', '${eval_.id}', 0, 0, '{}', '{}', '{}', 1, 1.0, '{"key1": "value1", "key2": "value2"}'),
        ('result2', '${eval_.id}', 0, 1, '{}', '{}', '{}', 1, 1.0, '{"key2": "value3", "key3": "value4"}'),
        ('result3', '${eval_.id}', 0, 2, '{}', '{}', '{}', 1, 1.0, '{"key1": "value5", "key4": "value6"}')`,
      );

      const keys = await EvalQueries.getMetadataKeysFromEval(eval_.id);

      expect(keys).toEqual(['key1', 'key2', 'key3', 'key4']);
    });

    it('should return empty array for eval with no metadata', async () => {
      const eval_ = await EvalFactory.create();

      const keys = await EvalQueries.getMetadataKeysFromEval(eval_.id);

      expect(keys).toEqual([]);
    });

    it('should handle empty metadata objects gracefully', async () => {
      const eval_ = await EvalFactory.create();

      // Add eval result with empty metadata
      const db = await getDb();
      await db.run(
        `INSERT INTO eval_results (
          id, eval_id, prompt_idx, test_idx, test_case, prompt, provider,
          success, score, metadata
        ) VALUES
        ('result1', '${eval_.id}', 0, 0, '{}', '{}', '{}', 1, 1.0, '{}')`,
      );

      const keys = await EvalQueries.getMetadataKeysFromEval(eval_.id);

      expect(keys).toEqual([]);
    });

    it('hides the reserved __promptfoo namespace from key listings', async () => {
      const eval_ = await EvalFactory.create();

      const db = await getDb();
      await db.run(
        `INSERT INTO eval_results (
          id, eval_id, prompt_idx, test_idx, test_case, prompt, provider,
          success, score, metadata
        ) VALUES
        ('promptfoo-ns-1', '${eval_.id}', 0, 0, '{}', '{}', '{}', 1, 1.0,
          '{"userKey": "shown", "__promptfoo": {"remote": true, "traceLinkage": {"traceId": "abc"}}}')`,
      );

      const keys = await EvalQueries.getMetadataKeysFromEval(eval_.id);
      expect(keys).toContain('userKey');
      expect(keys).not.toContain('__promptfoo');
    });
  });

  describe('EvalQueries.getMetadataValuesFromEval', () => {
    it('refuses to return values under the reserved __promptfoo namespace', async () => {
      const eval_ = await EvalFactory.create();

      const db = await getDb();
      await db.run(
        `INSERT INTO eval_results (
          id, eval_id, prompt_idx, test_idx, test_case, prompt, provider,
          success, score, metadata
        ) VALUES
        ('promptfoo-val-1', '${eval_.id}', 0, 0, '{}', '{}', '{}', 1, 1.0,
          '{"__promptfoo": {"traceLinkage": {"traceId": "abc"}}}')`,
      );

      expect(await EvalQueries.getMetadataValuesFromEval(eval_.id, '__promptfoo')).toEqual([]);
      expect(
        await EvalQueries.getMetadataValuesFromEval(eval_.id, '__promptfoo.traceLinkage'),
      ).toEqual([]);
    });
  });

  describe('EvalQueries.getVarsFromEvals', () => {
    it('returns each evaluations var keys sorted alphabetically for stable list output', async () => {
      const eval1 = await EvalFactory.create({ numResults: 1 });
      const eval2 = await EvalFactory.create({ numResults: 1 });
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET test_case = json('{"vars":{"zebra":"z","apple":"a","mango":"m"}}') WHERE eval_id = '${eval1.id}'`,
      );
      await db.run(
        `UPDATE eval_results SET test_case = json('{"vars":{"yellow":"y","banana":"b"}}') WHERE eval_id = '${eval2.id}'`,
      );

      const vars = await EvalQueries.getVarsFromEvals([eval1, eval2]);

      expect(vars[eval1.id]).toEqual(['apple', 'mango', 'zebra']);
      expect(vars[eval2.id]).toEqual(['banana', 'yellow']);
    });

    it('returns an empty object for an empty evals list', async () => {
      const vars = await EvalQueries.getVarsFromEvals([]);

      expect(vars).toEqual({});
    });

    it('omits evals whose test_case has no $.vars from the result map', async () => {
      const evalWithVars = await EvalFactory.create({ numResults: 1 });
      const evalWithoutVars = await EvalFactory.create({ numResults: 1 });
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET test_case = json('{"vars":{"foo":"f"}}') WHERE eval_id = '${evalWithVars.id}'`,
      );
      // Strip $.vars so json_each(t.vars) yields no rows for this eval_id.
      await db.run(
        `UPDATE eval_results SET test_case = json('{}') WHERE eval_id = '${evalWithoutVars.id}'`,
      );

      const vars = await EvalQueries.getVarsFromEvals([evalWithVars, evalWithoutVars]);

      expect(vars[evalWithVars.id]).toEqual(['foo']);
      expect(vars).not.toHaveProperty(evalWithoutVars.id);
    });
  });

  describe('queryTestIndices', () => {
    it('returns indices with default params and correct ordering', async () => {
      const eval_ = await EvalFactory.create({
        numResults: 10,
        resultTypes: ['success', 'error', 'failure'],
      });
      const { testIndices, filteredCount } = await (eval_ as any).queryTestIndices({});

      expect(filteredCount).toBe(10);
      expect(testIndices.length).toBeLessThanOrEqual(10);
      // Ensure ascending order
      const sorted = [...testIndices].sort((a, b) => a - b);
      expect(testIndices).toEqual(sorted);
    });

    it('respects offset and limit', async () => {
      const eval_ = await EvalFactory.create({
        numResults: 12,
        resultTypes: ['success', 'failure', 'error'],
      });
      const page1 = await (eval_ as any).queryTestIndices({ offset: 0, limit: 5 });
      const page2 = await (eval_ as any).queryTestIndices({ offset: 5, limit: 5 });

      expect(page1.testIndices.length).toBeLessThanOrEqual(5);
      expect(page2.testIndices.length).toBeLessThanOrEqual(5);

      // Verify disjoint sets for the first 10 indices
      const overlap = page1.testIndices.filter((i: number) => page2.testIndices.includes(i));
      expect(overlap).toHaveLength(0);
    });

    it('Mode Filtering: filters by errors, failures, and passes', async () => {
      const numResults = 15;
      const eval_ = await EvalFactory.create({
        numResults,
        resultTypes: ['success', 'error', 'failure'],
      });

      const errors = await (eval_ as any).queryTestIndices({ filterMode: 'errors' });
      const failures = await (eval_ as any).queryTestIndices({ filterMode: 'failures' });
      const passes = await (eval_ as any).queryTestIndices({ filterMode: 'passes' });

      // With the cycling order, counts should roughly split by thirds
      expect(errors.filteredCount).toBeGreaterThan(0);
      expect(failures.filteredCount).toBeGreaterThan(0);
      expect(passes.filteredCount).toBeGreaterThan(0);

      // No index should appear in more than one mode simultaneously
      const sErrors = new Set(errors.testIndices);
      const sFailures = new Set(failures.testIndices);
      const sPasses = new Set(passes.testIndices);
      for (const idx of sErrors) {
        expect(sFailures.has(idx)).toBe(false);
        expect(sPasses.has(idx)).toBe(false);
      }
    });

    it('filters by metric equals', async () => {
      const eval_ = await EvalFactory.create({
        numResults: 8,
        resultTypes: ['success', 'failure'],
        withNamedScores: true,
      });
      const { testIndices, filteredCount } = await (eval_ as any).queryTestIndices({
        filters: [JSON.stringify(createAccuracyFilter())],
      });

      expect(testIndices.length).toBeGreaterThan(0);
      expect(filteredCount).toBeGreaterThan(0);
      // With named scores on every row, all indices should match
      expect(filteredCount).toBe(8);
    });

    it('filters by metadata equals and contains', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(6));

      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":"unit","note":"hello world"}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":"integration"}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );

      // equals on source=unit should return only test 1
      const eqRes = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'equals',
            field: 'source',
            value: 'unit',
          }),
        ],
      });
      expect(eqRes.filteredCount).toBe(1);
      expect(eqRes.testIndices).toEqual([1]);

      // contains on note
      const containsRes = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'contains',
            field: 'note',
            value: 'hello',
          }),
        ],
      });
      expect(containsRes.filteredCount).toBe(1);
      expect(containsRes.testIndices).toEqual([1]);
    });

    it('filters by metadata not_contains without dropping missing fields', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(4));

      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"note":"contains risky phrase"}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"note":"boring"}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"other":"risky"}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );

      const result = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'not_contains',
            field: 'note',
            value: 'risky',
          }),
        ],
      });

      expect(result.filteredCount).toBe(3);
      expect(result.testIndices).toEqual([1, 2, 3]);
    });

    it('filters by metadata exists operator (non-empty values only)', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(10));

      const db = await getDb();
      // Set up test data with various field states
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":"unit","note":"hello"}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":"","note":"hello"}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":"  ","note":"hello"}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"note":"hello"}') WHERE eval_id = '${eval_.id}' AND test_idx = 3`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":null,"note":"hello"}') WHERE eval_id = '${eval_.id}' AND test_idx = 4`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"source":"integration","note":"hello"}') WHERE eval_id = '${eval_.id}' AND test_idx = 5`,
      );

      // exists should only return rows where source field has meaningful non-empty values
      const existsRes = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'source',
            value: '',
          }),
        ],
      });

      // Should only include test_idx 0 and 5 (has "unit" and "integration")
      // Should exclude: empty string (1), whitespace (2), missing field (3), null (4)
      expect(existsRes.filteredCount).toBe(2);
      expect(existsRes.testIndices).toEqual([0, 5]);
    });

    it('filters by metadata exists operator with various data types', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(10));

      const db = await getDb();
      // Set up test data with different data types
      await db.run(
        `UPDATE eval_results SET metadata = json('{"count":42}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"count":0}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"active":true}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"active":false}') WHERE eval_id = '${eval_.id}' AND test_idx = 3`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"tags":["a","b"]}') WHERE eval_id = '${eval_.id}' AND test_idx = 4`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"config":{"key":"value"}}') WHERE eval_id = '${eval_.id}' AND test_idx = 5`,
      );

      // Test exists for numeric field (should include both 42 and 0)
      const countExists = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'count',
            value: '',
          }),
        ],
      });
      expect(countExists.filteredCount).toBe(2);
      expect(countExists.testIndices).toEqual([0, 1]);

      // Test exists for boolean field (should include both true and false)
      const activeExists = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'active',
            value: '',
          }),
        ],
      });
      expect(activeExists.filteredCount).toBe(2);
      expect(activeExists.testIndices).toEqual([2, 3]);

      // Test exists for array field
      const tagsExists = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'tags',
            value: '',
          }),
        ],
      });
      expect(tagsExists.filteredCount).toBe(1);
      expect(tagsExists.testIndices).toEqual([4]);

      // Test exists for object field
      const configExists = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'config',
            value: '',
          }),
        ],
      });
      expect(configExists.filteredCount).toBe(1);
      expect(configExists.testIndices).toEqual([5]);
    });

    it('filters by metadata with special characters in field names (security test)', async () => {
      const eval_ = await EvalFactory.create({
        numResults: 5,
        resultTypes: ['success', 'failure'],
      });

      const db = await getDb();
      // Test metadata keys with quotes and backslashes that could cause JSON path injection
      await db.run(
        `UPDATE eval_results SET metadata = json('{"field\\"with\\"quotes":"value1"}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"field\\\\with\\\\backslashes":"value2"}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"normal_field":"value3"}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );
      const attackField = `field"'; DROP TABLE eval_results; --`;
      await db
        .update(evalResultsTable)
        .set({ metadata: { [attackField]: 'value4' } })
        .where(sql`${evalResultsTable.evalId} = ${eval_.id} AND ${evalResultsTable.testIdx} = ${3}`)
        .run();

      // Test equals filter with quotes in field name
      const quotesResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'equals',
            field: 'field"with"quotes',
            value: 'value1',
          }),
        ],
      });
      expect(quotesResult.filteredCount).toBe(1);
      expect(quotesResult.testIndices).toEqual([0]);

      // Test equals filter with backslashes in field name
      const backslashResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'equals',
            field: 'field\\with\\backslashes',
            value: 'value2',
          }),
        ],
      });
      expect(backslashResult.filteredCount).toBe(1);
      expect(backslashResult.testIndices).toEqual([1]);

      // Test exists filter with quotes in field name
      const existsQuotesResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'field"with"quotes',
            value: '',
          }),
        ],
      });
      expect(existsQuotesResult.filteredCount).toBe(1);
      expect(existsQuotesResult.testIndices).toEqual([0]);

      // Test exists filter with backslashes in field name
      const existsBackslashResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'field\\with\\backslashes',
            value: '',
          }),
        ],
      });
      expect(existsBackslashResult.filteredCount).toBe(1);
      expect(existsBackslashResult.testIndices).toEqual([1]);

      // Field names stay bound JSON paths even when they look like SQL.
      const attackResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'equals',
            field: attackField,
            value: 'value4',
          }),
        ],
      });
      expect(attackResult.filteredCount).toBe(1);
      expect(attackResult.testIndices).toEqual([3]);

      // The eval results table remains queryable after the attack-shaped field is filtered.
      const tableAfterAttack = await eval_.getTablePage({ filters: [] });
      expect(tableAfterAttack.totalCount).toBe(5);
    });

    it('filters by metadata exists operator with empty arrays and objects', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(6));

      const db = await getDb();
      // Test empty array - should match (not empty)
      await db.run(
        `UPDATE eval_results SET metadata = json('{"arrayField":[]}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      // Test empty object - should match (not empty)
      await db.run(
        `UPDATE eval_results SET metadata = json('{"objectField":{}}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      // Test non-empty array - should match
      await db.run(
        `UPDATE eval_results SET metadata = json('{"arrayField":["item"]}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );
      // Test non-empty object - should match
      await db.run(
        `UPDATE eval_results SET metadata = json('{"objectField":{"key":"value"}}') WHERE eval_id = '${eval_.id}' AND test_idx = 3`,
      );
      // Test null field - should not match
      await db.run(
        `UPDATE eval_results SET metadata = json('{"nullField":null}') WHERE eval_id = '${eval_.id}' AND test_idx = 4`,
      );
      // Test missing field - should not match
      await db.run(
        `UPDATE eval_results SET metadata = json('{"otherField":"value"}') WHERE eval_id = '${eval_.id}' AND test_idx = 5`,
      );

      // Test exists filter with empty array - should match because [] is not empty
      const emptyArrayResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'arrayField',
            value: '',
          }),
        ],
      });
      expect(emptyArrayResult.filteredCount).toBe(2); // Both empty and non-empty arrays
      expect(emptyArrayResult.testIndices).toEqual([0, 2]);

      // Test exists filter with empty object - should match because {} is not empty
      const emptyObjectResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'objectField',
            value: '',
          }),
        ],
      });
      expect(emptyObjectResult.filteredCount).toBe(2); // Both empty and non-empty objects
      expect(emptyObjectResult.testIndices).toEqual([1, 3]);

      // Test exists filter with null field - should not match
      const nullFieldResult = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'metadata',
            operator: 'exists',
            field: 'nullField',
            value: '',
          }),
        ],
      });
      expect(nullFieldResult.filteredCount).toBe(0); // null should not match exists
      expect(nullFieldResult.testIndices).toEqual([]);
    });

    it('filters by plugin and strategy', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(6));
      const db = await getDb();
      // Set pluginId on one row and strategyId on another
      await db.run(
        `UPDATE eval_results SET metadata = json('{"pluginId":"harmful:harassment"}') WHERE eval_id = '${eval_.id}' AND test_idx = 3`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"strategyId":"s1"}') WHERE eval_id = '${eval_.id}' AND test_idx = 5`,
      );

      // Category filter should match pluginId that starts with harmful:
      const pluginCategory = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'plugin',
            operator: 'equals',
            value: 'harmful',
          }),
        ],
      });
      expect(pluginCategory.testIndices).toEqual([3]);

      // Strategy equals specific id
      const strategyEq = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'strategy',
            operator: 'equals',
            value: 's1',
          }),
        ],
      });
      expect(strategyEq.testIndices).toEqual([5]);
    });

    it('filters plugin results with not_equals operator for ids and categories', async () => {
      const eval_ = await EvalFactory.create({
        numResults: 5,
        resultTypes: ['success'],
      });
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"pluginId":"harmful:harassment"}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"pluginId":"bias:toxicity"}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      await db.run(
        `UPDATE eval_results SET metadata = json('{"pluginId":"custom-plugin"}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );
      // Leave test_idx = 3 without pluginId to ensure nulls are included

      const excludeSpecificPlugin = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'plugin',
            operator: 'not_equals',
            value: 'custom-plugin',
          }),
        ],
      });
      expect(excludeSpecificPlugin.testIndices).toEqual([0, 1, 3, 4]);

      const excludeCategory = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'plugin',
            operator: 'not_equals',
            value: 'harmful',
          }),
        ],
      });
      expect(excludeCategory.testIndices).toEqual([1, 2, 3, 4]);
    });

    it('filters by explicit severity override', async () => {
      const eval_ = await EvalFactory.create(createPassFailOptions(4));
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"severity":"high"}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );

      const { testIndices, filteredCount } = await (eval_ as any).queryTestIndices({
        filters: [
          JSON.stringify({
            logicOperator: 'and',
            type: 'severity',
            operator: 'equals',
            value: 'high',
          }),
        ],
      });
      expect(filteredCount).toBe(1);
      expect(testIndices).toEqual([0]);
    });

    it('searches user metadata with filters while the unfiltered path searches responses only', async () => {
      const eval_ = await EvalFactory.create({ numResults: 4, withNamedScores: true });
      const metadataRows = [
        { model: 'metadata-scalar-needle', temperature: 0.7 },
        { nested: { property: 'metadata-nested-needle', array: [101, 202, 303] } },
        { __promptfoo: { traceId: 'private-only-needle' } },
        { model: 'unrelated-model' },
      ];
      const db = await getDb();
      for (const [index, metadata] of metadataRows.entries()) {
        await db.run(
          sql`UPDATE eval_results SET metadata = ${JSON.stringify(metadata)} WHERE eval_id = ${eval_.id} AND test_idx = ${index}`,
        );
      }
      for (const [searchQuery, expected] of [
        ['metadata-scalar-needle', [0]],
        ['metadata-nested-needle', [1]],
        ['[101,202,303]', [1]],
        ['absent-needle', []],
        ['private-only-needle', []],
      ] as const) {
        const unfiltered = await eval_.getTablePage({ searchQuery });
        expect(unfiltered.body).toEqual([]);
        const page = await eval_.getTablePage({
          searchQuery,
          filters: [JSON.stringify(createAccuracyFilter())],
        });
        expect(page.body.map((row) => row.testIdx)).toEqual(expected);
        expect(page.filteredCount).toBe(expected.length);
      }
    });

    it('searches across response, grading, named scores, metadata, and vars', async () => {
      const eval_ = await EvalFactory.create({
        numResults: 9,
        resultTypes: ['success', 'failure', 'error'],
        withNamedScores: true,
        searchableContent: 'needle',
      });
      const { testIndices, filteredCount } = await (eval_ as any).queryTestIndices({
        searchQuery: 'needle',
      });

      expect(testIndices.length).toBeGreaterThan(0);
      expect(filteredCount).toBeGreaterThan(0);
      // Sanity: limit should still apply
      const limited = await (eval_ as any).queryTestIndices({ searchQuery: 'needle', limit: 2 });
      expect(limited.testIndices.length).toBeLessThanOrEqual(2);
      expect(limited.filteredCount).toBeGreaterThanOrEqual(limited.testIndices.length);
    });
  });

  describe('getTraces', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([false, true])(
      'checks one trace without fetching all traces or result batches (persisted: %s)',
      async (persisted) => {
        const evaluation = persisted ? await Eval.create({}, []) : new Eval({});
        const type = 'promptfoo:redteam:coding-agent:trace-redaction' as const;
        const cases = [
          {
            traceId: 'private-by-trace',
            testCaseId: 'other-case',
            testIdx: 0,
            testCase: { assert: [{ type }] },
          },
          { traceId: undefined, testCaseId: '1-0', testIdx: 1, testCase: { assert: [{ type }] } },
          {
            traceId: undefined,
            testCaseId: 'custom-case',
            testIdx: 2,
            testCase: { assert: [{ type }], metadata: { testCaseId: 'custom-case' } },
          },
          {
            traceId: undefined,
            testCaseId: 'explicit-case',
            testIdx: 3,
            testCase: { id: 'explicit-case', assert: [{ type }] },
          },
          { traceId: 'public-trace', testCaseId: '4-0', testIdx: 4, testCase: { assert: [] } },
        ];
        for (const entry of cases) {
          await evaluation.addResult(
            createEvaluateResult({
              traceId: entry.traceId,
              testIdx: entry.testIdx,
              testCase: entry.testCase,
            }),
          );
        }
        evaluation.recordResultPersistenceFailure(
          createEvaluateResult({
            traceId: 'failed-private-trace',
            testIdx: 5,
            testCase: { assert: [{ type }] },
          }),
        );
        const batches = persisted ? vi.spyOn(evaluation, 'fetchResultsBatched') : undefined;
        const bulk = vi.spyOn(evaluation, 'getTraces');
        for (const entry of cases) {
          expect(
            await evaluation.isTracePrivate({
              traceId: entry.traceId ?? `unlinked-${entry.testIdx}`,
              evaluationId: evaluation.id,
              testCaseId: entry.testCaseId,
              spans: [],
            }),
          ).toBe(entry.testIdx < 4);
        }
        expect(
          await evaluation.isTracePrivate({
            traceId: 'failed-private-trace',
            evaluationId: evaluation.id,
            testCaseId: '5-0',
            spans: [],
          }),
        ).toBe(true);
        expect(
          await evaluation.isTracePrivate({
            traceId: 'flagged',
            evaluationId: evaluation.id,
            testCaseId: 'unlinked',
            spans: [],
            metadata: { privateForensicEvidence: true },
          }),
        ).toBe(true);
        expect(bulk).not.toHaveBeenCalled();
        if (batches) {
          expect(batches).not.toHaveBeenCalled();
        }
      },
    );

    it('should return traces with properly formatted data', async () => {
      const eval_ = await EvalFactory.create();

      const mockTraces = [
        {
          traceId: 'trace-123',
          evaluationId: eval_.id,
          testCaseId: 'test-case-1',
          metadata: { test: 'value' },
          spans: [
            {
              spanId: 'span-1',
              name: 'Test Span',
              startTime: 1000000000,
              endTime: 2000000000,
              statusCode: 1,
            },
          ],
        },
      ];

      const fetchTraces = vi
        .spyOn(TraceStore.prototype, 'getTracesByEvaluation')
        .mockResolvedValue(mockTraces);

      const traces = await eval_.getTraces();

      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        traceId: 'trace-123',
        evaluationId: eval_.id,
        testCaseId: 'test-case-1',
        metadata: { test: 'value' },
      });
      expect(traces[0].spans).toHaveLength(1);
      expect(fetchTraces).toHaveBeenCalledWith(eval_.id);
    });

    it('should return empty array when no traces exist', async () => {
      const eval_ = await EvalFactory.create();

      const fetchTraces = vi
        .spyOn(TraceStore.prototype, 'getTracesByEvaluation')
        .mockResolvedValue([]);

      const traces = await eval_.getTraces();

      expect(traces).toEqual([]);
      expect(fetchTraces).toHaveBeenCalledWith(eval_.id);
    });

    it('should handle spans with missing endTime', async () => {
      const eval_ = await EvalFactory.create();

      const mockTraces = [
        {
          traceId: 'trace-incomplete',
          evaluationId: eval_.id,
          testCaseId: 'test-case-2',
          metadata: {},
          spans: [
            {
              spanId: 'span-no-end',
              name: 'Incomplete Span',
              startTime: 1000000000,
              statusCode: 0,
            },
          ],
        },
      ];

      vi.spyOn(TraceStore.prototype, 'getTracesByEvaluation').mockResolvedValue(mockTraces);

      const traces = await eval_.getTraces();

      expect(traces).toHaveLength(1);
      expect(traces[0].spans[0]).toHaveProperty('spanId', 'span-no-end');
    });

    it('should map status codes correctly', async () => {
      const eval_ = await EvalFactory.create();

      const mockTraces = [
        {
          traceId: 'trace-status-codes',
          evaluationId: eval_.id,
          testCaseId: 'test-case-3',
          metadata: {},
          spans: [
            {
              spanId: 'span-ok',
              name: 'OK Span',
              startTime: 1000000000,
              endTime: 2000000000,
              statusCode: 1,
            },
            {
              spanId: 'span-error',
              name: 'Error Span',
              startTime: 2000000000,
              endTime: 3000000000,
              statusCode: 2,
            },
            {
              spanId: 'span-unset',
              name: 'Unset Span',
              startTime: 3000000000,
              endTime: 4000000000,
              statusCode: 0,
            },
          ],
        },
      ];

      vi.spyOn(TraceStore.prototype, 'getTracesByEvaluation').mockResolvedValue(mockTraces);

      const traces = await eval_.getTraces();

      expect(traces[0].spans).toHaveLength(3);
      expect(traces[0].spans).toMatchObject([
        { spanId: 'span-ok', status: { code: 'ok' } },
        { spanId: 'span-error', status: { code: 'error' } },
        { spanId: 'span-unset', status: { code: 'unset' } },
      ]);
    });

    it('should handle errors gracefully and return empty array', async () => {
      const eval_ = await EvalFactory.create();

      vi.spyOn(TraceStore.prototype, 'getTracesByEvaluation').mockRejectedValue(
        new Error('Database error'),
      );

      const traces = await eval_.getTraces();

      expect(traces).toEqual([]);
      await expect(eval_.getTraces({ throwOnError: true })).rejects.toThrow('Database error');
    });
  });

  describe('escapeJsonPathKey', () => {
    it('should return simple keys unchanged', () => {
      expect(escapeJsonPathKey('field')).toBe('field');
      expect(escapeJsonPathKey('simple_field')).toBe('simple_field');
      expect(escapeJsonPathKey('field123')).toBe('field123');
    });

    it('should escape double quotes in keys', () => {
      expect(escapeJsonPathKey('field"with"quotes')).toBe('field\\"with\\"quotes');
      expect(escapeJsonPathKey('"quoted"')).toBe('\\"quoted\\"');
    });

    it('should escape backslashes in keys', () => {
      expect(escapeJsonPathKey('field\\with\\backslash')).toBe('field\\\\with\\\\backslash');
      expect(escapeJsonPathKey('\\\\double')).toBe('\\\\\\\\double');
    });

    it('should escape both quotes and backslashes together', () => {
      expect(escapeJsonPathKey('field\\"mixed')).toBe('field\\\\\\"mixed');
      expect(escapeJsonPathKey('"\\key\\"')).toBe('\\"\\\\key\\\\\\"');
    });

    it('should handle SQL injection attempts in keys', () => {
      // These should be safely escaped, not executed
      const injection1 = 'field"; DROP TABLE users; --';
      const escaped1 = escapeJsonPathKey(injection1);
      // The double quote is escaped with a backslash, preventing JSON path breakout
      expect(escaped1).toBe('field\\"; DROP TABLE users; --');

      const injection2 = "field' OR 1=1; --";
      const escaped2 = escapeJsonPathKey(injection2);
      // Single quotes stay in the JSON path value and are bound as parameters.
      expect(escaped2).toBe("field' OR 1=1; --");
    });
  });

  describe('buildSafeJsonPath', () => {
    it('should build valid JSON paths for simple field names', () => {
      expect(buildSafeJsonPath('field')).toBe('$."field"');
    });

    it('should properly escape double quotes in field names', () => {
      expect(buildSafeJsonPath('field"with"quotes')).toBe(String.raw`$."field\"with\"quotes"`);
    });

    it('should leave single quotes in the bound JSON path value', () => {
      expect(buildSafeJsonPath("field'with'single'quotes")).toBe("$.\"field'with'single'quotes\"");
    });

    it('should handle complex SQL injection attempts', () => {
      const attack = `field"'; DROP TABLE users; --`;
      expect(buildSafeJsonPath(attack)).toBe(String.raw`$."field\"'; DROP TABLE users; --"`);
    });

    it('should handle backslashes correctly', () => {
      expect(buildSafeJsonPath('path\\to\\field')).toBe(String.raw`$."path\\to\\field"`);
    });
  });

  describe('combineFilterConditions', () => {
    /**
     * Renders a combined SQL fragment to text so tests can assert on the operators used.
     * combineFilterConditions nests fragments as it reduces, so this must recurse —
     * a flat map over queryChunks would hide operators inside nested fragments.
     */
    const toSqlText = (chunk: unknown): string => {
      if (typeof chunk === 'string') {
        return chunk;
      }
      const chunks = (chunk as { queryChunks?: unknown[] })?.queryChunks;
      if (Array.isArray(chunks)) {
        return chunks.map(toSqlText).join(' ');
      }
      // drizzle's StringChunk stores its literal text as a string[].
      const value = (chunk as { value?: unknown })?.value;
      if (Array.isArray(value)) {
        return value.filter((part) => typeof part === 'string').join(' ');
      }
      return typeof value === 'string' ? value : '';
    };

    it('should return null for empty array', () => {
      const result = combineFilterConditions([]);
      expect(result).toBeNull();
    });

    it('should return single condition unwrapped', () => {
      const condition = sql`field = ${1}`;
      const result = combineFilterConditions([{ condition, logicOperator: 'AND' }]);
      expect(result).toBe(condition);
    });

    it('should combine two conditions with AND', () => {
      const cond1 = sql`field1 = ${1}`;
      const cond2 = sql`field2 = ${2}`;
      const result = combineFilterConditions([
        { condition: cond1, logicOperator: 'AND' },
        { condition: cond2, logicOperator: 'AND' },
      ]);
      expect(result!.queryChunks.length).toBeGreaterThan(1);
      expect(toSqlText(result)).toContain('AND');
      expect(toSqlText(result)).not.toContain('OR');
    });

    it('should combine two conditions with OR', () => {
      const cond1 = sql`field1 = ${1}`;
      const cond2 = sql`field2 = ${2}`;
      const result = combineFilterConditions([
        { condition: cond1, logicOperator: 'AND' },
        { condition: cond2, logicOperator: 'OR' },
      ]);
      expect(toSqlText(result)).toContain('OR');
      expect(toSqlText(result)).not.toContain('AND');
    });

    it('should handle mixed AND/OR operators', () => {
      const cond1 = sql`a = ${1}`;
      const cond2 = sql`b = ${2}`;
      const cond3 = sql`c = ${3}`;
      const cond4 = sql`d = ${4}`;

      const result = combineFilterConditions([
        { condition: cond1, logicOperator: 'AND' },
        { condition: cond2, logicOperator: 'AND' },
        { condition: cond3, logicOperator: 'OR' },
        { condition: cond4, logicOperator: 'AND' },
      ]);
      const sqlText = toSqlText(result);
      expect(sqlText).toContain('OR');
      expect(sqlText).toContain('AND');
    });

    // The UI's ResultsFilter type is 'and' | 'or', so the server always receives
    // lowercase operators; an exact-match against 'OR' silently combined with AND.
    it.each(['or', 'Or', 'OR'])(
      'should combine with OR for logicOperator %j',
      (logicOperator: string) => {
        const result = combineFilterConditions([
          { condition: sql`field1 = ${1}`, logicOperator },
          { condition: sql`field2 = ${2}`, logicOperator },
        ]);
        const sqlText = toSqlText(result);
        expect(sqlText).toContain('OR');
        expect(sqlText).not.toContain('AND');
      },
    );

    // Filters are unvalidated JSON from the query string, so a non-string operator
    // must fall back to AND rather than throwing (which would 500 the table route).
    it.each([
      ['unrecognized string', 'UNKNOWN'],
      ['lowercase and', 'and'],
      ['number', 1 as unknown as string],
      ['object', {} as unknown as string],
      ['undefined', undefined as unknown as string],
    ])('should fall back to AND for a %s operator', (_label: string, logicOperator: string) => {
      const result = combineFilterConditions([
        { condition: sql`field1 = ${1}`, logicOperator },
        { condition: sql`field2 = ${2}`, logicOperator },
      ]);
      const sqlText = toSqlText(result);
      expect(sqlText).toContain('AND');
      expect(sqlText).not.toContain('OR');
    });
  });

  describe('getTablePage sessionId header detection', () => {
    it('sorts legacy backfilled vars before appending metadata-only sessionId', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1 });
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET
          metadata = json('{"sessionId":"session-123"}'),
          test_case = json('{"vars":{"zebra":"z","apple":"a"}}')
        WHERE eval_id = '${eval_.id}'`,
      );
      await db.run(`UPDATE evals SET vars = json('[]') WHERE id = '${eval_.id}'`);

      const reloadedEval = await Eval.findById(eval_.id);
      const result = await reloadedEval!.getTablePage({ filters: [] });

      expect(reloadedEval!.vars).toEqual(['apple', 'zebra']);
      expect(result.head.vars).toEqual(['apple', 'zebra', 'sessionId']);
    });

    it('should add sessionId to vars header when metadata.sessionId exists but not in vars', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1 });

      // Set metadata.sessionId on the result
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"sessionId":"session-123"}') WHERE eval_id = '${eval_.id}'`,
      );

      const result = await eval_.getTablePage({ filters: [] });

      // sessionId should be added to vars header
      expect(result.head.vars).toContain('sessionId');
    });

    it('should add sessionId to vars header when metadata.sessionIds array exists', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1 });

      // Set metadata.sessionIds array on the result (multi-turn strategy format)
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"sessionIds":["session-a","session-b","session-c"]}') WHERE eval_id = '${eval_.id}'`,
      );

      const result = await eval_.getTablePage({ filters: [] });

      // sessionId should be added to vars header
      expect(result.head.vars).toContain('sessionId');
    });

    it('should not add sessionId to vars header when already in testCase.vars', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1 });

      // Set both metadata.sessionIds and testCase.vars.sessionId
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET
          metadata = json('{"sessionIds":["session-a","session-b"]}'),
          test_case = json('{"vars":{"state":"colorado","sessionId":"user-session"}}')
        WHERE eval_id = '${eval_.id}'`,
      );

      // Force refresh the eval vars (we need to reload the eval for accurate state)
      const reloadedEval = await Eval.findById(eval_.id);
      expect(reloadedEval).toBeDefined();

      const result = await reloadedEval!.getTablePage({ filters: [] });

      // sessionId should be in vars header since it's in testCase.vars
      // The check is that the vars header includes sessionId but not duplicated
      const sessionIdCount = result.head.vars.filter((v) => v === 'sessionId').length;
      expect(sessionIdCount).toBeLessThanOrEqual(1);
    });

    it('should handle empty sessionIds array (should not add sessionId header)', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1 });

      // Set empty sessionIds array
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"sessionIds":[]}') WHERE eval_id = '${eval_.id}'`,
      );

      const result = await eval_.getTablePage({ filters: [] });

      // sessionId should NOT be in vars header since sessionIds is empty
      expect(result.head.vars).not.toContain('sessionId');
    });

    it('should handle both sessionIds array and sessionId (sessionIds takes precedence for header check)', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1 });

      // Set both sessionIds array and sessionId
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"sessionId":"single","sessionIds":["multi-1","multi-2"]}') WHERE eval_id = '${eval_.id}'`,
      );

      const result = await eval_.getTablePage({ filters: [] });

      // sessionId should be in vars header
      expect(result.head.vars).toContain('sessionId');
    });

    it('should handle multiple results with varying sessionId/sessionIds configurations', async () => {
      const eval_ = await EvalFactory.create({ numResults: 3 });

      const db = await getDb();
      // Result 0: Has sessionIds array (multi-turn)
      await db.run(
        `UPDATE eval_results SET metadata = json('{"sessionIds":["multi-0a","multi-0b"]}') WHERE eval_id = '${eval_.id}' AND test_idx = 0`,
      );
      // Result 1: Has single sessionId
      await db.run(
        `UPDATE eval_results SET metadata = json('{"sessionId":"single-1"}') WHERE eval_id = '${eval_.id}' AND test_idx = 1`,
      );
      // Result 2: No sessionId or sessionIds
      await db.run(
        `UPDATE eval_results SET metadata = json('{}') WHERE eval_id = '${eval_.id}' AND test_idx = 2`,
      );

      const result = await eval_.getTablePage({ filters: [] });

      // sessionId should be in vars header (at least one result has it)
      expect(result.head.vars).toContain('sessionId');
    });

    it('should not add sessionId to header when no results have sessionId or sessionIds', async () => {
      const eval_ = await EvalFactory.create({ numResults: 2 });

      // Set empty metadata on all results
      const db = await getDb();
      await db.run(
        `UPDATE eval_results SET metadata = json('{"otherField":"value"}') WHERE eval_id = '${eval_.id}'`,
      );

      const result = await eval_.getTablePage({ filters: [] });

      // sessionId should NOT be in vars header
      expect(result.head.vars).not.toContain('sessionId');
    });
  });

  describe('parameterization verification', () => {
    it('should use parameterized queries for filter field and value', async () => {
      // Both metric and metadata filters now use json_each(...) WHERE key = ${field}
      // AND value = ${value}, so user-controlled `field` and `value` are bound as
      // parameters rather than interpolated. The "filters by metadata with special
      // characters in field names" test above exercises this against the live DB —
      // no string-escaping helper is needed because nothing reaches sql.raw().
      const attackField = "field'; DROP TABLE evals; --";
      const eval_ = await EvalFactory.create({ numResults: 1 });
      await expect(
        eval_.getTablePage({
          filters: [
            JSON.stringify({
              type: 'metadata',
              field: attackField,
              operator: 'equals',
              value: 'whatever',
              logicOperator: 'AND',
            }),
          ],
        }),
      ).resolves.toBeDefined();
    });
  });
});
