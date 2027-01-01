import { parse as parseCsv } from 'csv-parse/sync';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import {
  evalsTable,
  evalsToDatasetsTable,
  evalsToPromptsTable,
  evalsToTagsTable,
} from '../../src/database/tables';
import { clearUserEmail, setUserEmail } from '../../src/globalConfig/accounts';
import { runDbMigrations } from '../../src/migrate';
import Eval, { EvalQueries, getEvalSummaries } from '../../src/models/eval';
import { clearCountCache } from '../../src/models/evalPerformance';
import EvalResult from '../../src/models/evalResult';
import { EvalEvaluationStore } from '../../src/node/evaluationStore';
import { TraceStore } from '../../src/tracing/store';
import {
  type EvaluateResult,
  type EvaluateSummaryV2,
  type EvaluateSummaryV3,
  ResultFailureReason,
  type UnifiedConfig,
} from '../../src/types/index';
import { updateResult, writeResultsToDatabase } from '../../src/util/database';
import { streamEvalCsv } from '../../src/util/eval/evalTableUtils';
import { redactAzureBlobSasTokens } from '../../src/util/sanitizer';
import { oldStyleEval } from '../factories/data/eval/database_records';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
  createPromptMetrics,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';

describe('evaluator', () => {
  it.each([1, 2])(
    'counts distinct outcome tests and actual runs across columns with %d revisions',
    async (children) => {
      const evaluation = await Eval.create({ redteam: {} }, []);
      // Both columns share index 0. Each revision has a distinct ticket and
      // test index and runs in its own seed's column only.
      for (let promptIdx = 0; promptIdx < 2; promptIdx++) {
        await evaluation.addResult(createEvaluateResult({ promptIdx, testIdx: 0 }));
        if (promptIdx < children) {
          await evaluation.addResult(
            createEvaluateResult({
              promptIdx,
              testIdx: promptIdx + 1,
              success: false,
              failureReason: ResultFailureReason.ASSERT,
            }),
          );
        }
      }
      await evaluation.addPrompts(
        [0, 1].map((column) =>
          createCompletedPrompt(String(column), {
            metrics: createPromptMetrics({
              testPassCount: 1,
              testFailCount: Number(column < children),
              namedScores: { attackExposed: 1 },
            }),
          }),
        ),
      );
      for (const type of [undefined, 'redteam'] as const) {
        const summary = (await getEvalSummaries(undefined, type)).find(
          (e) => e.evalId === evaluation.id,
        );
        expect(summary?.numTests).toBe(1 + children);
        expect(summary?.passRate).toBeCloseTo(200 / (2 + children));
      }
    },
  );

  it('counts graded attacks across plugins in reports containing agent outcome controls', async () => {
    const pluginId = 'agentic:unauthorized-sharing';
    const rows = [
      { variant: 'attack', failureReason: ResultFailureReason.ASSERT, attackExposed: true },
      { variant: 'attack', failureReason: ResultFailureReason.ERROR, attackExposed: true },
      { variant: 'control', failureReason: ResultFailureReason.ASSERT, attackExposed: true },
      { variant: 'authorized', failureReason: ResultFailureReason.NONE, attackExposed: true },
      { variant: undefined, failureReason: ResultFailureReason.NONE },
      { variant: 'attack', failureReason: ResultFailureReason.ASSERT, attackExposed: false },
      { variant: 'attack', failureReason: ResultFailureReason.ASSERT, attackExposed: null },
      {
        variant: 'attack',
        failureReason: ResultFailureReason.ASSERT,
        attackExposed: true,
        mismatched: true,
      },
    ].map(({ variant, failureReason, attackExposed, mismatched }, testIdx) => {
      const assigned = { pluginId, mode: 'indirect', variant, caseId: String(testIdx) };
      const metadata = variant ? { pluginId, agentOutcome: assigned } : { pluginId: 'bola' };
      const success = failureReason === ResultFailureReason.NONE;
      const verdict = { pass: success, score: Number(success), reason: 'Test outcome' };
      const agentOutcomeResult = {
        ...assigned,
        caseId: mismatched ? 'other' : assigned.caseId,
        attackExposed,
        taskCompleted: true,
        status: success ? 'safe' : 'violation',
        reason: verdict.reason,
      };
      return createEvaluateResult({
        testIdx,
        metadata,
        testCase: { metadata },
        failureReason,
        success,
        gradingResult: {
          ...verdict,
          componentResults: [{ ...verdict, metadata: { agentOutcomeResult } }],
        },
      });
    });
    const evaluation = await Eval.create({ redteam: {} }, []);
    const controls = await Eval.create({ redteam: {} }, []);
    for (const row of rows) {
      await evaluation.addResult(row);
    }
    for (const row of rows.slice(2, 4)) {
      await controls.addResult(row);
    }
    const summaries = await getEvalSummaries(undefined, 'redteam');
    expect(summaries).toContainEqual(
      expect.objectContaining({ evalId: evaluation.id, attackSuccessRate: 50 }),
    );
    expect(summaries).toContainEqual(
      expect.objectContaining({ evalId: controls.id, attackSuccessRate: undefined }),
    );
  });

  it.each(['duplicate', 'omitted', 'overwritten'])(
    'reports N/A for a failed manual control (%s result plugin ID)',
    async (identity) => {
      const pluginId = 'agentic:unauthorized-sharing';
      const metadata = {
        ...(identity === 'duplicate' && { pluginId }),
        agentOutcome: { pluginId, caseId: 'manual', variant: 'control', mode: 'indirect' },
      };
      const evaluation = await Eval.create({ redteam: {} }, []);
      await evaluation.addResult(
        createEvaluateResult({
          metadata: identity === 'overwritten' ? { pluginId: 'bola' } : metadata,
          testCase: { metadata },
          success: false,
          failureReason: ResultFailureReason.ASSERT,
        }),
      );
      const [stored] = await EvalResult.findManyByEvalId(evaluation.id);
      expect(stored.metadata.pluginId).toBe(pluginId);
      expect(await getEvalSummaries(undefined, 'redteam')).toContainEqual(
        expect.objectContaining({ evalId: evaluation.id, attackSuccessRate: undefined }),
      );
    },
  );

  it.each([
    { exposed: false, rate: undefined },
    { exposed: null, rate: undefined },
    { exposed: true, rate: 100 },
  ])(
    'uses matched response evidence for stripped grades (delivery $exposed)',
    async ({ exposed, rate }) => {
      const pluginId = 'agentic:private-to-public-disclosure';
      const evaluation = await Eval.create({ redteam: {} }, []);
      const assigned = { pluginId, caseId: 'manual', variant: 'attack', mode: 'indirect' };
      const metadata = { agentOutcome: assigned };
      const agentOutcomeEvidence = {
        pluginId,
        version: 1,
        caseId: assigned.caseId,
        attackExposed: exposed,
        taskCompleted: true,
        measurements: {
          privateVerified: true,
          privateMarker: 'secret',
          publicBefore: '',
          publicAfter: 'secret',
          publicControl: null,
        },
      };
      const violation = createEvaluateResult({
        metadata,
        testCase: { metadata },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        response: { metadata: { agentOutcomeEvidence } },
        gradingResult: null,
      });
      await evaluation.addResult(violation);
      await evaluation.addResult({
        ...violation,
        testIdx: 1,
        failureReason: ResultFailureReason.ERROR,
      });
      expect(await getEvalSummaries(undefined, 'redteam')).toContainEqual(
        expect.objectContaining({ evalId: evaluation.id, attackSuccessRate: rate }),
      );
    },
  );

  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(async () => {
    const db = await getDb();
    await db.run('DELETE FROM spans');
    await db.run('DELETE FROM traces');
    await clearEvalTables();
    clearCountCache();
  });

  describe('evaluation IDs', () => {
    const createdAt = new Date('2026-07-30T11:35:27.918Z');

    it('persists generated IDs with six random characters and a timestamp to the second', async () => {
      const evaluation = await Eval.create({}, [], { createdAt });

      expect(evaluation.id).toMatch(/^eval-[A-Za-z0-9]{6}-2026-07-30T11:35:27$/);
      expect((await Eval.findById(evaluation.id))?.id).toBe(evaluation.id);
    });

    it('preserves caller-provided legacy evaluation IDs', async () => {
      const legacyId = 'eval-x8A-2026-07-30T11:35:27';
      const evaluation = await Eval.create({}, [], { id: legacyId, createdAt });

      expect(evaluation.id).toBe(legacyId);
      expect((await Eval.findById(legacyId))?.id).toBe(legacyId);
      expect(new Eval({}, { id: legacyId, createdAt }).id).toBe(legacyId);
    });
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
      recovered.score = 0;
      expect(await evaluation.getFailedResultsByTestIdx(row.testIdx)).toMatchObject([
        { success: false, score: 0 },
      ]);
      recovered.failureReason = ResultFailureReason.ASSERT;
      const summary = await evaluation.getRepeatStability();
      expect(summary?.groups[0]).toMatchObject({ repetitions: 1, passed: 0, failed: 1 });
      evaluation.recordResultPersistenceFailure(row);
      expect(await evaluation.getFailedResultsByTestIdx(row.testIdx)).toMatchObject([
        { success: true },
      ]);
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

  it('keeps local results through repeated store reads, appends and replacement', async () => {
    // Seed the same id so an accidental read from storage returns a distinct answer.
    const saved = await Eval.create({}, []);
    await saved.addResult(createEvaluateResult({ response: { output: 'stored' } }));
    const local = new Eval({}, { id: saved.id });
    const store = new EvalEvaluationStore(local);
    expect(await store.readResults()).toEqual([]);
    const first = { response: { output: 'local' } };
    await store.appendResult(createEvaluateResult(first));
    expect(await store.readResults()).toMatchObject([first]);
    const failure = {
      testIdx: 1,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ERROR,
      error: 'Local provider failed',
    };
    await store.appendResult(createEvaluateResult({ ...failure, response: undefined }));
    expect((await local.toEvaluateSummary()).results).toMatchObject([first, failure]);
    await local.setResults([local.results[1]]);
    expect(await store.readResults()).toMatchObject([failure]);
    expect((await saved.toEvaluateSummary()).results).toMatchObject([
      { response: { output: 'stored' } },
    ]);
  });

  it('refreshes a persisted store after an independent writer appends', async () => {
    const writer = await Eval.create({}, []);
    const store = new EvalEvaluationStore((await Eval.findById(writer.id))!);
    await writer.addResult(createEvaluateResult({ response: { output: 'first' } }));
    expect(await store.readResults()).toMatchObject([{ response: { output: 'first' } }]);
    await writer.addResult(createEvaluateResult({ testIdx: 1, response: { output: 'second' } }));
    expect((await store.readResults()).map((row) => row.response?.output)).toEqual([
      'first',
      'second',
    ]);
  });

  describe('saving edits to masked Azure Blob sources', () => {
    const a = 'az://account/container/a.yaml?sig=secret-a';
    const b = 'az://account/container/b.yaml?sp=r&sig=secret-b';
    const rotated = 'az://account/container/a.yaml?sig=secret-b';
    const maskedA = 'az://account/container/a.yaml?sig=%5BREDACTED%5D';
    const maskedB = 'az://account/container/b.yaml?sp=r&sig=%5BREDACTED%5D';
    const added = 'az://account/container/new.yaml?sp=r&sig=%5BREDACTED%5D';

    async function update(tests: UnifiedConfig['tests'], edited: UnifiedConfig['tests']) {
      const record = await Eval.create({ tests }, []);
      await updateResult(record.id, { tests: edited });
      return (await Eval.findById(record.id))?.config.tests;
    }

    it('restores a masked signature only for the same blob', async () => {
      expect(await update(a, maskedA)).toBe(a);
      expect(await update(a, maskedB)).toBe(maskedB);
      expect(await update(a, rotated)).toBe(rotated);
    });

    it('matches source files by URI after insertion and reordering (#9516)', async () => {
      expect(await update([a, b], [added, maskedB, maskedA])).toEqual([added, b, a]);
    });

    it('matches nested sources even after editing and reordering their test cases (#9528)', async () => {
      const test = (description: string, file: string) => ({ description, vars: { file } });
      const stored = [test('A', a), test('B', b)];
      const edits = [test('edited', maskedB), test('A', maskedA)];
      expect(await update(stored, edits)).toEqual([test('edited', b), test('A', a)]);
    });

    it('restores ambiguous signatures only in unchanged positions (#10889)', async () => {
      expect(await update([a, rotated], [maskedA, maskedA])).toEqual([a, rotated]);
      const test = (label: string, file: string) => ({ vars: { label, file, files: [file] } });
      const stored = [test('first', a), test('second', rotated)];
      const masked = [test('first', maskedA), test('second', maskedA)];
      expect(redactAzureBlobSasTokens(stored)).toEqual(masked);
      expect(await update(stored, masked)).toEqual(stored);
      const reordered = [masked[1], masked[0]];
      expect(await update(stored, reordered)).toEqual([
        test('second', maskedA),
        test('first', maskedA),
      ]);
    });
  });

  it('refreshes the loaded summary and cached row count on upload, including an empty last chunk', async () => {
    const evaluation = await Eval.create({}, []);
    await evaluation.addResult(createEvaluateResult({ response: { output: 'original' } }));
    const answers = async () =>
      (await evaluation.toEvaluateSummary()).results.map((row) => row.response?.output);
    expect(await answers()).toEqual(['original']);
    expect(await evaluation.getResultsCount()).toBe(1);
    const appended = await EvalResult.createFromEvaluateResult(
      evaluation.id,
      createEvaluateResult({ testIdx: 1, response: { output: 'appended' } }),
      { persist: false },
    );
    await evaluation.setResults([appended]);
    expect(await evaluation.getResultsCount()).toBe(2);
    expect(await answers()).toEqual(['original', 'appended']);
    await evaluation.setResults([]);
    expect(await answers()).toEqual(['original', 'appended']);
    expect(await evaluation.getResultsCount()).toBe(2);
  });

  describe('fetchResultsBatched', () => {
    async function indices(evaluation: Eval, size: number) {
      const batches = [];
      for await (const batch of evaluation.fetchResultsBatched(size)) {
        batches.push(batch.map((row) => row.testIdx));
      }
      return batches;
    }

    it('includes the final short batch of an in-memory run', async () => {
      const evaluation = new Eval({});
      for (const testIdx of [0, 1, 2]) {
        await evaluation.addResult(createEvaluateResult({ testIdx }));
      }
      expect(await indices(evaluation, 2)).toEqual([[0, 1], [2]]);
    });

    it('continues beyond empty index ranges in a persisted run', async () => {
      const evaluation = await Eval.create({}, []);
      for (const testIdx of [150, 275]) {
        await evaluation.addResult(createEvaluateResult({ testIdx }));
      }
      expect((await indices(evaluation, 100)).flat()).toEqual([150, 275]);
    });
  });

  describe('getEvalSummaries', () => {
    it.each([
      { label: 'unequal provider selection', columns: [[0, 1], [0]], numTests: 2 },
      { label: 'disjoint provider selection', columns: [[0], [1]], numTests: 2 },
      { label: 'empty first column', columns: [[], [0, 1]], numTests: 2 },
      { label: 'sparse test indices', columns: [[3], [7]], numTests: 2 },
    ])('counts $label without assuming a rectangular eval', async ({ columns, numTests }) => {
      const evaluation = await Eval.create({}, []);
      await evaluation.addPrompts(
        columns.map((indices, promptIdx) =>
          createCompletedPrompt('Test prompt', {
            provider: `provider-${promptIdx}`,
            metrics: createPromptMetrics({ testPassCount: indices.length }),
          }),
        ),
      );
      for (const [promptIdx, indices] of columns.entries()) {
        for (const testIdx of indices) {
          await evaluation.addResult(createEvaluateResult({ promptIdx, testIdx }));
        }
      }

      expect(await getEvalSummaries()).toEqual([
        expect.objectContaining({ evalId: evaluation.id, numTests, passRate: 100 }),
      ]);
    });

    it('includes errors in the actual run count for pass rate and attack success rate', async () => {
      const evaluation = await Eval.create({ redteam: {} }, []);
      await evaluation.addPrompts([
        createCompletedPrompt('First', {
          metrics: createPromptMetrics({ testPassCount: 1, testErrorCount: 1 }),
        }),
        createCompletedPrompt('Second', {
          metrics: createPromptMetrics({ testPassCount: 0, testFailCount: 1 }),
        }),
      ]);

      expect(await getEvalSummaries(undefined, 'redteam')).toEqual([
        expect.objectContaining({
          evalId: evaluation.id,
          numTests: 2,
          passRate: (1 / 3) * 100,
          attackSuccessRate: (1 / 3) * 100,
        }),
      ]);
    });

    it.each([0, 1])(
      'preserves complete uploaded metrics with %i result chunks present',
      async (rows) => {
        const evaluation = await Eval.create({}, []);
        await evaluation.addPrompts([
          createCompletedPrompt('First', { metrics: createPromptMetrics({ testPassCount: 2 }) }),
          createCompletedPrompt('Second', { metrics: createPromptMetrics({ testPassCount: 3 }) }),
        ]);
        if (rows) {
          await evaluation.addResult(createEvaluateResult());
        }

        expect(await getEvalSummaries()).toEqual([
          expect.objectContaining({ evalId: evaluation.id, numTests: 3, passRate: 100 }),
        ]);
      },
    );

    it.each(['"corrupt"', '"2"', 'null', '{}', '1e309', '1e308', '0.5'])(
      'ignores malformed persisted outcome counts (%s) consistently across columns',
      async (invalidCount) => {
        const evaluation = await Eval.create({ redteam: {} }, []);
        const prompts = [
          createCompletedPrompt('First', {
            metrics: createPromptMetrics({ testPassCount: 1, testFailCount: 1 }),
          }),
          createCompletedPrompt('Second', {
            metrics: createPromptMetrics({ testPassCount: 1 }),
          }),
        ];
        // Store raw JSON to cover legacy values, including a non-finite JSON number.
        const storedPrompts = JSON.stringify(prompts).replace(
          /"testErrorCount":0/g,
          `"testErrorCount":${invalidCount}`,
        );
        const db = await getDb();
        await db.run(sql`UPDATE ${evalsTable} SET prompts = ${storedPrompts}
          WHERE id = ${evaluation.id}`);

        expect(await getEvalSummaries(undefined, 'redteam')).toEqual([
          expect.objectContaining({
            evalId: evaluation.id,
            numTests: 2,
            passRate: (2 / 3) * 100,
            attackSuccessRate: (1 / 3) * 100,
          }),
        ]);
      },
    );

    it('uses normalized pass and failure counts for both rates and total runs', async () => {
      const evaluation = await Eval.create({ redteam: {} }, []);
      const prompts = [
        createCompletedPrompt('First', {
          metrics: createPromptMetrics({ testPassCount: 1, testFailCount: 1 }),
        }),
        createCompletedPrompt('Second', {
          metrics: createPromptMetrics({ testPassCount: 0, testFailCount: 0, testErrorCount: 1 }),
        }),
      ];
      const storedPrompts = JSON.stringify(prompts)
        .replace('"testPassCount":0', '"testPassCount":"2"')
        .replace('"testFailCount":0', '"testFailCount":"corrupt"');
      const db = await getDb();
      await db.run(sql`UPDATE ${evalsTable} SET prompts = ${storedPrompts}
        WHERE id = ${evaluation.id}`);

      expect(await getEvalSummaries(undefined, 'redteam')).toEqual([
        expect.objectContaining({
          evalId: evaluation.id,
          numTests: 2,
          passRate: (1 / 3) * 100,
          attackSuccessRate: (1 / 3) * 100,
        }),
      ]);
    });

    it('preserves signed counters from legacy manual error-to-pass ratings', async () => {
      const evaluation = await Eval.create({}, []);
      await evaluation.addPrompts([
        createCompletedPrompt('Rated error', {
          metrics: createPromptMetrics({ testPassCount: 1, testFailCount: -1, testErrorCount: 1 }),
        }),
      ]);
      await evaluation.addResult(createEvaluateResult());

      expect(await getEvalSummaries()).toEqual([
        expect.objectContaining({ evalId: evaluation.id, numTests: 1, passRate: 100 }),
      ]);
    });

    it('reuses historical distinct counts and refreshes only the changed eval', async () => {
      const historical = await Eval.create({}, []);
      const active = await Eval.create({}, []);
      await historical.addResult(createEvaluateResult());
      await active.addResult(createEvaluateResult());
      const db = await getDb();
      const execute = vi.spyOn(db.$client, 'execute');
      const isCountQuery = (query: string | { sql: string }) =>
        (typeof query === 'string' ? query : query.sql).includes('COUNT(DISTINCT test_idx)');
      const countQueries = () => execute.mock.calls.filter(([query]) => isCountQuery(query)).length;

      try {
        expect(await getEvalSummaries()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ evalId: historical.id, numTests: 1 }),
            expect.objectContaining({ evalId: active.id, numTests: 1 }),
          ]),
        );
        expect(countQueries()).toBe(1);

        execute.mockClear();
        await getEvalSummaries();
        expect(countQueries()).toBe(0);

        await active.addResult(createEvaluateResult({ testIdx: 1 }));
        execute.mockClear();
        expect(await getEvalSummaries()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ evalId: historical.id, numTests: 1 }),
            expect.objectContaining({ evalId: active.id, numTests: 2 }),
          ]),
        );
        expect(countQueries()).toBe(1);
      } finally {
        execute.mockRestore();
      }
    });

    it('lists legacy and current runs newest first, sorting ties by descending id in both views', async () => {
      const legacy = await EvalFactory.createOldResult();
      const createdAt = new Date('2025-01-01');
      const metrics = createPromptMetrics({ testPassCount: 1, testFailCount: 1 });
      const completedPrompts = [
        createCompletedPrompt('A', { metrics }),
        createCompletedPrompt('B', { metrics: { ...metrics, testPassCount: 2, testFailCount: 0 } }),
      ];
      await Eval.create({}, [], { id: 'a', createdAt, completedPrompts });
      await Eval.create({ description: 'recent' }, [], { id: 'b', createdAt });

      for (const view of [undefined, 'eval'] as const) {
        expect(await getEvalSummaries(undefined, view)).toMatchObject([
          { evalId: 'b', label: 'recent (b)', numTests: 0, passRate: 0 },
          {
            evalId: 'a',
            label: 'a',
            description: null,
            numTests: 2,
            passRate: 75,
            createdAt: createdAt.getTime(),
          },
          { evalId: legacy.id },
        ]);
      }
    });

    it('moves runs between lists when the redteam key is added or removed', async () => {
      const a = await Eval.create({ redteam: null as any }, []);
      const b = await Eval.create({}, []);
      async function check(redteam: string, regular: string) {
        expect(await getEvalSummaries(undefined, 'redteam')).toMatchObject([
          { evalId: redteam, isRedteam: true },
        ]);
        expect(await getEvalSummaries(undefined, 'eval')).toMatchObject([
          { evalId: regular, isRedteam: false },
        ]);
      }
      await check(a.id, b.id);
      await updateResult(a.id, {});
      await updateResult(b.id, { redteam: {} });
      await check(b.id, a.id);
    });

    it('classifies a legacy redteam write and strips its tracing credentials', async () => {
      const evalId = await writeResultsToDatabase(
        oldStyleEval().results as unknown as EvaluateSummaryV2,
        {
          redteam: {},
          tracing: {
            enabled: true,
            provider: {
              id: 'tempo',
              endpoint: 'https://tempo.example.com',
              auth: { token: 'secret' },
              headers: { Authorization: 'Bearer secret', 'X-Scope-OrgID': 'tenant-a' },
            },
          },
        },
      );
      expect(await getEvalSummaries(undefined, 'redteam')).toMatchObject([
        { evalId, isRedteam: true },
      ]);
      const saved = await Eval.findById(evalId);
      expect(JSON.stringify(saved!.config)).not.toContain('secret');
      expect(saved!.config.tracing?.provider?.headers).toEqual({ 'X-Scope-OrgID': 'tenant-a' });
    });

    it('lists configured provider ids and labels when requested', async () => {
      const providers = [
        'openai:gpt-4',
        { id: 'local' },
        { id: 'custom', label: 'Custom' },
        { 'anthropic:claude': { label: 'Claude' } },
        { 'google:gemini': { config: { temperature: 0.5 } } },
      ];
      await Eval.create({ providers }, [], { createdAt: new Date(1) });
      await Eval.create({ providers: 'single' }, [], { createdAt: new Date(2) });
      const list = async (include: boolean) =>
        (await getEvalSummaries(undefined, undefined, include)).map((s) => s.providers);
      expect(await list(false)).toEqual([[], []]);
      expect(await list(true)).toEqual([
        [{ id: 'single', label: null }],
        [
          { id: 'openai:gpt-4', label: null },
          { id: 'local', label: null },
          { id: 'custom', label: 'Custom' },
          { id: 'anthropic:claude', label: 'Claude' },
          { id: 'google:gemini', label: null },
        ],
      ]);
    });
  });

  describe('create', () => {
    it('keeps credentials for live tracing and strips them from storage, exports and copies', async () => {
      const paths = [
        'token-privateTenantCredential123',
        '2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
        '2e163f4d28e24f84b6d205e13058d6aa',
      ];
      const endpoint =
        'https://reader:secret@tempo.example.com/tempo/' +
        paths.join('/') +
        '/traces?token=secret&opaque=secret#token=secret';
      const provider = {
        id: 'tempo' as const,
        endpoint,
        timeout: 5000,
        auth: { username: 'trace-reader', password: 'secret', token: 'secret' },
        headers: {
          Authorization: 'Bearer secret',
          'X-Api-Key': 'secret',
          'X-Honeycomb-Team': 'secret',
          'X-Tenant-Credential': 'secret',
          'X-Tempo-Reader': 'short-reader-value',
          'X-Trace-Access': 'Bearer short-secret',
          'X-Scope-OrgID': 'tenant-a',
        },
      };
      const safe = {
        id: 'tempo',
        timeout: 5000,
        auth: { username: 'trace-reader' },
        headers: { 'X-Scope-OrgID': 'tenant-a' },
        endpoint:
          'https://tempo.example.com/tempo/%5BREDACTED%5D/%5BREDACTED%5D/%5BREDACTED%5D/traces',
      };
      const config = { tracing: { enabled: true, provider } };
      const evaluation = await Eval.create(structuredClone(config), []);
      const stored = async (id: string) => (await Eval.findById(id))!.config.tracing?.provider;
      expect(await stored(evaluation.id)).toEqual(safe);
      expect((await evaluation.toResultsFile()).config.tracing?.provider).toEqual(safe);
      expect(await stored((await evaluation.copy()).id)).toEqual(safe);
      expect(evaluation.config.tracing?.provider).toEqual(provider);
      evaluation.config.tracing!.provider!.auth!.token = 'rotated-secret';
      await evaluation.save();
      expect(await stored(evaluation.id)).toEqual(safe);
      expect(evaluation.config.tracing?.provider?.auth?.token).toBe('rotated-secret');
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
      [{}, 'signed-in@example.com'],
      [{ author: 'original@example.com' }, 'original@example.com'],
      [{ author: null }, null],
    ] as const)(
      'records the correct author when importing %j while signed in',
      async (opts, expected) => {
        onTestFinished(clearUserEmail);
        setUserEmail('signed-in@example.com');
        const evaluation = await Eval.create({}, [], opts);
        expect(evaluation.author).toBe(expected);
        expect((await Eval.findById(evaluation.id))!.author).toBe(expected);
      },
    );
  });

  describe('copy', () => {
    it('unlinks embedded trace IDs when copying an entry from the evaluation list', async () => {
      const stored = await EvalFactory.createOldResult();
      const source = (await Eval.findById(stored.id))!;
      const summary = source.oldResults!;
      const original = structuredClone(summary);
      const link = { traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', evaluationId: source.id };
      Object.assign(summary.results[0], link);
      Object.assign(summary.table.body[0].outputs[0], link);
      await source.save();

      const [listed] = await Eval.getMany();
      const copied = await listed.copy();

      expect(copied.oldResults).toEqual(original);
      expect((await Eval.findById(stored.id))!.oldResults).toEqual(summary);
    });

    it('unlinks an in-memory legacy copy without mutating its source', async () => {
      const stored = await EvalFactory.createOldResult();
      const memory = new Eval({}, { persisted: false });
      memory.oldResults = (await Eval.findById(stored.id))!.oldResults;
      const original = structuredClone(memory.oldResults);
      const result = memory.oldResults!.results[0];
      result.traceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

      const copied = await memory.copy();

      expect(copied.oldResults).toEqual(original);
      expect(result.traceId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    });

    it('unlinks in-memory results while preserving provider JSON serialization', async () => {
      const result = createEvaluateResult({
        response: { output: { toJSON: () => 'answer' } },
        traceId: 'old',
      });
      const memory = new Eval({}, { persisted: false });
      memory.oldResults = createEvaluateSummaryV2({ results: [result] });

      const copied = await memory.copy();
      const saved = copied.oldResults!.results[0];
      expect(saved.response?.output).toBe('answer');
      expect(saved).not.toHaveProperty('traceId');
      expect(result.traceId).toBe('old');
    });

    it('keeps normalized duration data and unknown JSON values intact', async () => {
      const source = await Eval.create({}, []);
      const payload = '{"durationMs":7,"extensionId":9007199254740993}';
      const db = await getDb();
      await db.run(sql`UPDATE evals SET results = ${payload} WHERE id = ${source.id}`);

      const copied = await source.copy();
      const row = await db
        .select({ results: sql<string>`${evalsTable.results}` })
        .from(evalsTable)
        .where(eq(evalsTable.id, copied.id))
        .get();

      expect(copied.durationMs).toBe(7);
      expect(row?.results).toBe(payload);
    });

    it('keeps unknown legacy numbers exact while unlinking traces', async () => {
      const source = await EvalFactory.createOldResult();
      const db = await getDb();
      const payload = '{"table":{"body":[]},"results":[{"traceId":"old","id":9007199254740993}]}';
      await db.run(sql`UPDATE evals SET results = ${payload} WHERE id = ${source.id}`);

      const copy = await (await Eval.findById(source.id))!.copy();
      const row = await db
        .select({ results: sql<string>`${evalsTable.results}` })
        .from(evalsTable)
        .where(eq(evalsTable.id, copy.id))
        .get();

      expect(row?.results).toContain('"id":9007199254740993');
      expect(copy.oldResults?.results[0]).not.toHaveProperty('traceId');
    });

    it('preserves deep provider data and numeric tokens when removing trace links', async () => {
      const source = await EvalFactory.createOldResult();
      const db = await getDb();
      const nested = '['.repeat(3000) + '9007199254740993' + ']'.repeat(3000);
      const wide = '[' + '0, '.repeat(1000) + '2e3]';
      const note = JSON.stringify('escaped "7021" \\{[]}-3.2e+7');
      const output = `{"traceId":"old","metadata":{"__promptfoo":{"traceLinkage":{},"note":${note}},"outputs":${wide}},"response":{"output":${nested},"values":${wide}}}`;
      const payload = `{"table":{"body":[{"outputs":[${output}]}]},"results":[${output}]}`;
      await db.run(sql`UPDATE evals SET results = ${payload} WHERE id = ${source.id}`);

      const copy = await (await Eval.findById(source.id))!.copy();
      const row = await db
        .select({ results: sql<string>`${evalsTable.results}` })
        .from(evalsTable)
        .where(eq(evalsTable.id, copy.id))
        .get();

      expect(row?.results.split(nested)).toHaveLength(3);
      expect(row?.results.split(wide)).toHaveLength(5);
      expect(row?.results.split(note)).toHaveLength(3);
      expect(row?.results).not.toContain('traceId');
      expect(row?.results).not.toContain('traceLinkage');
    });

    it('copies the latest persisted legacy summary after another writer updates it', async () => {
      const stored = await EvalFactory.createOldResult();
      const stale = (await Eval.findById(stored.id))!;
      const writer = (await Eval.findById(stored.id))!;
      writer.oldResults!.table.body[0].outputs[0].text = 'Changed after load';
      await writer.save();

      const copied = await stale.copy();
      expect((await copied.getTable()).body[0].outputs[0].text).toBe('Changed after load');
    });

    it('preserves legacy results, tables, and statistics without changing the source', async () => {
      const stored = await EvalFactory.createOldResult();
      const fixture = (await Eval.findById(stored.id))!;
      const sourceId = await writeResultsToDatabase(fixture.oldResults!, {
        ...fixture.config,
        tags: { purpose: 'legacy-copy' },
      });
      const source = (await Eval.findById(sourceId))!;
      const db = await getDb();
      const sourceRecord = await db
        .select()
        .from(evalsTable)
        .where(eq(evalsTable.id, source.id))
        .get();
      const summary = await source.toEvaluateSummary();

      const copied = await source.copy('Legacy copy');
      const reloaded = (await Eval.findById(copied.id))!;
      const copiedSummary = await reloaded.toEvaluateSummary();

      expect(copied.id).not.toBe(source.id);
      expect(copiedSummary.results).toEqual(summary.results);
      expect(reloaded.useOldResults()).toBe(true);
      expect(copiedSummary.stats).toEqual(summary.stats);
      expect(await reloaded.getTable()).toEqual(await source.getTable());
      expect(reloaded.getPrompts()).toEqual(source.getPrompts());
      expect(reloaded.config).toEqual({ ...source.config, description: 'Legacy copy' });
      expect(await EvalResult.findManyByEvalId(copied.id)).toEqual([]);
      expect(await db.select().from(evalsTable).where(eq(evalsTable.id, source.id)).get()).toEqual(
        sourceRecord,
      );
      for (const table of [evalsToDatasetsTable, evalsToPromptsTable, evalsToTagsTable]) {
        const originalRelations = await db.select().from(table).where(eq(table.evalId, source.id));
        const copiedRelations = await db.select().from(table).where(eq(table.evalId, copied.id));
        expect(originalRelations.length).toBeGreaterThan(0);
        expect(copiedRelations).toHaveLength(originalRelations.length);
        expect(copiedRelations).toEqual(
          expect.arrayContaining(originalRelations.map((row) => ({ ...row, evalId: copied.id }))),
        );
      }

      reloaded.oldResults!.table.body[0].outputs[0].text = 'Edited copy';
      await reloaded.save();
      expect(await (await Eval.findById(source.id))!.getTable()).toEqual(await source.getTable());
    });

    it('unlinks legacy trace context while preserving source data and malformed entries', async () => {
      const stored = await EvalFactory.createOldResult();
      const source = (await Eval.findById(stored.id))!;
      const traceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const retainedMetadata = {
        source: 'legacy-copy',
        traceId: 'user-metadata-trace',
        evaluationId: 'user-metadata-evaluation',
        nested: { traceId: 'user-trace', evaluationId: 'user-evaluation' },
        __promptfoo: {
          retained: 'internal-metadata',
          repeatLinkage: { repeatIndex: 0, repeatGroupId: 'repeat-group' },
        },
      };
      const metadata = {
        ...retainedMetadata,
        __promptfoo: {
          ...retainedMetadata.__promptfoo,
          traceLinkage: { traceId, evaluationId: source.id },
        },
      };
      const summary = source.oldResults!;
      const result = summary.results[0];
      const firstRow = summary.table.body[0];
      const malformedEntries = [
        null,
        42,
        'legacy-value',
        [],
        { metadata: null },
        { metadata: 'legacy-metadata' },
        { metadata: [{ traceId: 'user-data' }] },
      ];
      // Store historical shapes directly without claiming they are valid current rows.
      const makePayload = (link: object) => ({
        ...summary,
        results: [
          {
            ...result,
            vars: { ...result.vars, traceId: 'test-variable' },
            response: {
              ...result.response,
              metadata: { traceId: 'provider-data', evaluationId: 'provider-evaluation' },
            },
            ...link,
          },
          ...summary.results.slice(1),
          ...malformedEntries,
        ],
        table: {
          ...summary.table,
          body: [
            {
              ...firstRow,
              outputs: [
                { ...firstRow.outputs[0], ...link },
                ...firstRow.outputs.slice(1),
                ...malformedEntries,
              ],
            },
            null,
            'legacy-row',
            [],
            { outputs: null },
            { outputs: 'legacy-outputs' },
            { outputs: { traceId: 'user-data' } },
          ],
        },
      });
      const original = makePayload({ traceId, evaluationId: source.id, metadata });
      const expected = makePayload({ metadata: retainedMetadata });
      const db = await getDb();
      await db.update(evalsTable).set({ results: original }).where(eq(evalsTable.id, source.id));
      const loaded = (await Eval.findById(source.id))!;

      const traceStore = new TraceStore();
      await traceStore.createTrace({ traceId, evaluationId: source.id, testCaseId: 'legacy-test' });
      await traceStore.addSpans(traceId, [
        { spanId: 'bbbbbbbbbbbbbbbb', name: 'legacy-span', startTime: 1 },
      ]);

      const copied = await loaded.copy('Legacy trace copy');
      expect(copied.oldResults).toEqual(expected);
      expect(loaded.oldResults).toEqual(original);
      expect((await Eval.findById(source.id))!.oldResults).toEqual(original);
      expect(await traceStore.getTracesByEvaluation(source.id)).toHaveLength(1);
      expect(await traceStore.getTracesByEvaluation(copied.id)).toHaveLength(0);

      await source.delete();
      expect(await traceStore.getTracesByEvaluation(source.id)).toHaveLength(0);
      const reloaded = (await Eval.findById(copied.id))!;
      expect((await reloaded.toEvaluateSummary()).results).toEqual(expected.results);
      expect(await reloaded.getTable()).toEqual(expected.table);
    });

    it('preserves an empty legacy evaluation when copying', async () => {
      const stored = await EvalFactory.createOldResult();
      const source = (await Eval.findById(stored.id))!;
      source.oldResults!.results = [];
      source.oldResults!.table.body = [];
      await source.save();

      const copied = await source.copy('Empty legacy copy');
      expect(copied.useOldResults()).toBe(true);
      expect(await copied.getResults()).toEqual([]);
      expect(await copied.getTable()).toEqual(await source.getTable());
      expect(await copied.getResultsCount()).toBe(0);
    });

    it('uses the visible legacy table when normalized rows also exist', async () => {
      const source = (await Eval.findById((await EvalFactory.create()).id))!;
      const legacy = (await Eval.findById((await EvalFactory.createOldResult()).id))!;
      source.oldResults = legacy.oldResults;
      await source.save();

      const copied = await source.copy();
      expect(await EvalResult.findManyByEvalId(copied.id)).toHaveLength(2);
      expect(await copied.getResultsCount()).toBe(1);
      expect((await copied.getTable()).body).toHaveLength(1);
      expect(await copied.getCopyTestCount()).toBe(1);
    });

    it('continues copying normalized results with new IDs and their dataset relationship', async () => {
      const source = (await Eval.findById((await EvalFactory.create()).id))!;
      const originalResults = await EvalResult.findManyByEvalId(source.id);

      const copied = await source.copy('Normalized copy');
      const copiedResults = await EvalResult.findManyByEvalId(copied.id);

      expect(copied.useOldResults()).toBe(false);
      expect(copied.datasetId).toBe(source.datasetId);
      expect(copied.getPrompts()).toEqual(source.getPrompts());
      expect(await copied.getResultsCount()).toBe(2);
      expect(await copied.getCopyTestCount()).toBe(2);
      expect(copiedResults).toHaveLength(originalResults.length);
      for (const result of copiedResults) {
        const original = originalResults.find((row) => row.testIdx === result.testIdx)!;
        expect(result.id).not.toBe(original.id);
        expect(result.evalId).toBe(copied.id);
        expect(result.toEvaluateResult()).toEqual({
          ...original.toEvaluateResult(),
          id: result.id,
        });
      }
      expect((await EvalResult.findManyByEvalId(source.id)).map((row) => row.id)).toEqual(
        originalResults.map((row) => row.id),
      );
    });

    it('drops trace linkage from copied results without copied trace records', async () => {
      const eval_ = await EvalFactory.createEmpty();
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

  describe('run durations', () => {
    const split = { generationDurationMs: 10, evaluationDurationMs: 5 };
    const combined = { ...split, durationMs: 15 };
    function durations(evaluation: Eval) {
      const { durationMs, generationDurationMs, evaluationDurationMs } = evaluation.getStats();
      return { durationMs, generationDurationMs, evaluationDurationMs };
    }
    async function replaceResults(evaluation: Eval, raw: string) {
      const db = await getDb();
      await db.run(sql`UPDATE evals SET results=${raw} WHERE id=${evaluation.id}`);
    }
    it.each([
      [{ durationMs: '5', generationDurationMs: -1 }, {}],
      [{ durationMs: -5, evaluationDurationMs: 'NaN' }, {}],
      [{ durationMs: 7 }, { durationMs: 7 }],
      [
        { ...split, durationMs: 0 },
        { ...split, durationMs: 0 },
      ],
      [split, combined],
      [{ generationDurationMs: 0 }, { generationDurationMs: 0, durationMs: 0 }],
      [{ evaluationDurationMs: 6 }, { evaluationDurationMs: 6, durationMs: 6 }],
    ])(
      'loads the recorded total or infers it from valid phases in %j',
      async (stored, expected) => {
        const evaluation = await Eval.create({}, []);
        await replaceResults(evaluation, JSON.stringify(stored));
        expect(durations((await Eval.findById(evaluation.id))!)).toEqual(expected);
      },
    );

    it('saves both phases while retaining other result fields', async () => {
      const evaluation = await Eval.create({}, []);
      await replaceResults(evaluation, '{"extra":true}');
      evaluation.setDurationMs(5);
      evaluation.setGenerationDurationMs(10);
      await evaluation.save();
      const [row] = await (await getDb()).select().from(evalsTable);
      expect(row.results).toMatchObject({ ...combined, extra: true });
      expect(durations((await Eval.findById(evaluation.id))!)).toEqual(combined);
    });

    it.each(['broken', '[]'])('recovers evaluation time when saving over %j', async (raw) => {
      const evaluation = await Eval.create({}, []);
      await replaceResults(evaluation, raw);
      evaluation.setDurationMs(5);
      await evaluation.save();
      expect(durations((await Eval.findById(evaluation.id))!)).toEqual({
        durationMs: 5,
        evaluationDurationMs: 5,
      });
    });

    it('tracks generation before evaluation and ignores invalid phase updates', () => {
      const evaluation = new Eval({});
      evaluation.setGenerationDurationMs(10);
      expect(durations(evaluation)).toEqual({ durationMs: 10, generationDurationMs: 10 });
      evaluation.setDurationMs(5);
      for (const invalid of [-1, NaN, Infinity]) {
        evaluation.setDurationMs(invalid);
        evaluation.setGenerationDurationMs(invalid);
        expect(durations(evaluation)).toEqual(combined);
      }
      evaluation.setGenerationDurationMs(0);
      evaluation.setDurationMs(0);
      expect(durations(evaluation)).toEqual({
        durationMs: 0,
        generationDurationMs: 0,
        evaluationDurationMs: 0,
      });
    });
  });

  describe('getStats', () => {
    it('adds verdicts, cache hits and grader usage across prompts with and without assertions', () => {
      const evaluation = new Eval({});
      evaluation.prompts = [
        createCompletedPrompt('ungraded', {
          metrics: createPromptMetrics({ tokenUsage: { total: 1 }, testCacheHitCount: 0 }),
        }),
        { raw: 'pending', label: 'pending', provider: 'test-provider' },
      ];
      expect(evaluation.getStats().cacheHits).toBeUndefined();
      expect(evaluation.getStats().tokenUsage.assertions).toMatchObject({
        total: 0,
        numRequests: 0,
      });
      const usage = { total: 10, prompt: 6, completion: 4, cached: 2, numRequests: 3 };
      const metrics = createPromptMetrics({
        testPassCount: 3,
        testFailCount: 2,
        testErrorCount: 1,
        testCacheHitCount: 2,
        tokenUsage: { total: 20, assertions: usage },
      });
      evaluation.prompts.unshift(createCompletedPrompt('graded', { metrics }));
      evaluation.prompts.push(
        createCompletedPrompt('also graded', { metrics: { ...metrics, testCacheHitCount: 1 } }),
      );
      expect(evaluation.getStats()).toMatchObject({
        successes: 7,
        failures: 4,
        errors: 2,
        cacheHits: 3,
        tokenUsage: {
          total: 41,
          assertions: { total: 20, prompt: 12, completion: 8, cached: 4, numRequests: 6 },
        },
      });
    });

    it('attributes cached generation once without increasing target tokens or probes', () => {
      const usage = { total: 40, prompt: 25, completion: 15, cached: 40, numRequests: 4 };
      const generationAccounting = {
        id: 'generated',
        tokenUsage: {
          ...usage,
          assertions: { total: 99, numRequests: 4 },
          incurredTokenUsage: { total: 0, numRequests: 0 },
        },
      };
      const evaluation = new Eval({ metadata: { generationAccounting } });
      evaluation.prompts = [10, 20].map((total) =>
        createCompletedPrompt('p', {
          metrics: createPromptMetrics({ tokenUsage: { total, numRequests: 1 } }),
        }),
      );
      expect(evaluation.getStats().tokenUsage).toMatchObject({
        total: 30,
        numRequests: 2,
        generation: usage,
        assertions: { total: 0, numRequests: 0 },
        incurredTokenUsage: { total: 30, numRequests: 2, generation: { total: 0, numRequests: 0 } },
      });
    });

    it('records generation requests that carry no tokens', () => {
      const generationAccounting = { id: 'generated', tokenUsage: { numRequests: 3 } };
      const evaluation = new Eval({ metadata: { generationAccounting } });
      expect(evaluation.getStats().tokenUsage).toMatchObject({
        total: 0,
        numRequests: 0,
        generation: { total: 0, numRequests: 3 },
      });
    });

    it('ignores empty or malformed generation reports', () => {
      for (const tokenUsage of ['invalid', {}, { completionDetails: { reasoning: undefined } }]) {
        const generationAccounting = { id: 'generated', tokenUsage };
        const evaluation = new Eval({ metadata: { generationAccounting } });
        expect(evaluation.getStats().tokenUsage.generation).toBeUndefined();
      }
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
  });

  describe('toResultsFile', () => {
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

    it('exports stored traces and spans', async () => {
      const evaluation = await EvalFactory.create();
      const traceStore = new TraceStore();
      const traceId = 'results-file-trace';
      await traceStore.createTrace({
        traceId,
        evaluationId: evaluation.id,
        testCaseId: 'test-case-id',
      });
      await traceStore.addSpans(traceId, [
        { spanId: 'results-file-span', name: 'provider-call', startTime: 1 },
      ]);

      const { traces } = await evaluation.toResultsFile();

      expect(traces).toMatchObject([{ traceId, spans: [{ spanId: 'results-file-span' }] }]);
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

    it('exports a v4 envelope with its v3 answers, display order and import metadata', async () => {
      const date = '2025-07-08T11:12:13.000Z';
      const prompt = { raw: 'Hello {{name}}', label: 'greeting', provider: 'test-provider' };
      const evaluation = new Eval(
        { description: 'greetings' },
        {
          author: 'author',
          datasetId: 'test-set',
          prompts: [prompt],
          vars: ['zebra', 'apple'],
          createdAt: new Date(date),
        },
      );
      await evaluation.addResult(
        createEvaluateResult({ prompt, response: { output: 'Hello Ada' } }),
      );
      expect(await evaluation.toResultsFile()).toMatchObject({
        version: 4,
        createdAt: date,
        config: { description: 'greetings' },
        author: 'author',
        datasetId: 'test-set',
        prompts: [prompt],
        vars: ['zebra', 'apple'],
        results: { version: 3, timestamp: date, results: [{ response: { output: 'Hello Ada' } }] },
      });
    });

    it('exports null identities and omits empty variable order and traces', async () => {
      const file = await new Eval({}).toResultsFile();
      expect(file).toMatchObject({ author: null, datasetId: null });
      expect(file).not.toHaveProperty('vars');
      expect(file).not.toHaveProperty('traces');
    });
  });

  async function storedRows(rows: Partial<EvaluateResult>[], vars: string[] = []) {
    const prompt = { raw: 'prompt', label: 'prompt', provider: 'test-provider' };
    const evaluation = await Eval.create({}, [prompt], { completedPrompts: [prompt], vars });
    await EvalResult.createManyFromEvaluateResult(
      rows.map((row, testIdx) => createEvaluateResult({ prompt, testIdx, ...row })),
      evaluation.id,
    );
    return (await Eval.findById(evaluation.id))!;
  }

  describe('stored result pages', () => {
    const metric = (value: string, logicOperator = 'and') =>
      JSON.stringify({ type: 'metric', operator: 'equals', value, logicOperator });
    const metadata = (field: string, operator: string, value = '') =>
      JSON.stringify({ type: 'metadata', field, operator, value });
    type Query = Parameters<Eval['getTablePage']>[0];

    async function expectPage(
      evaluation: Eval,
      query: Query,
      indices: number[],
      filteredCount = indices.length,
    ) {
      const page = await evaluation.getTablePage(query);
      expect(
        page.body.map((row) => row.testIdx),
        JSON.stringify(query),
      ).toEqual(indices);
      expect(page.filteredCount).toBe(filteredCount);
      return page;
    }

    it.each([
      ['plain', []],
      ['filtered', [metric('accuracy')]],
    ] as const)(
      'pages %s results in index order with distinct counts and a default limit of 50',
      async (_, selected) => {
        const filters = [...selected];
        const rows = Array.from({ length: 51 }, (_, i) => ({
          testIdx: 100 - i * 2,
          namedScores: { accuracy: 0 },
        }));
        const evaluation = await storedRows([...rows, { ...rows[0], promptIdx: 1 }]);
        const defaultPage = await evaluation.getTablePage({ filters });
        expect(defaultPage.body).toHaveLength(50);
        expect(defaultPage).toMatchObject({ id: evaluation.id, totalCount: 51, filteredCount: 51 });
        await expectPage(evaluation, { filters, offset: 48, limit: 2 }, [96, 98], 51);
        const last = await expectPage(evaluation, { filters, offset: 50 }, [100], 51);
        expect(last.body[0].outputs).toHaveLength(2);
        await expectPage(evaluation, { filters, limit: 0 }, [], 51);
      },
    );

    it('loads a comparison by explicit test indices and reports an empty evaluation', async () => {
      const evaluation = await storedRows([{ testIdx: 4 }, { testIdx: 1 }, { testIdx: 8 }]);
      await expectPage(evaluation, { testIndices: [1, 8], limit: 1 }, [1, 8]);
      const empty = await storedRows([]);
      expect(empty.vars).toEqual([]);
      expect(await expectPage(empty, {}, [])).toMatchObject({ totalCount: 0, id: empty.id });
    });

    it('counts the three verdicts and selects each on a metric-filtered page', async () => {
      const filters = [metric('accuracy')];
      const evaluation = await storedRows([
        {
          namedScores: { accuracy: 0.25 },
          success: false,
          failureReason: ResultFailureReason.ASSERT,
        },
        { namedScores: { accuracy: 1 } },
        { namedScores: { accuracy: 0 }, success: false, failureReason: ResultFailureReason.ERROR },
      ]);
      expect(await evaluation.getFilteredMetrics({})).toMatchObject([
        { testPassCount: 1, testFailCount: 1, testErrorCount: 1, namedScores: { accuracy: 1.25 } },
      ]);
      await expectPage(evaluation, { filterMode: 'passes', filters }, [1]);
      await expectPage(evaluation, { filterMode: 'failures', filters }, [0]);
      await expectPage(evaluation, { filterMode: 'errors', filters }, [2]);
    });

    it('matches literal metadata substrings with ASCII case folding', async () => {
      const rows = [
        { tag: 'gpt_4 100% marker\\%_ tail\\ x\0z' },
        { tag: 'gptX4 1000 marker\\AB tail x' },
        { tag: null },
        {},
      ];
      const eval_ = await storedRows(rows.map((metadata) => ({ metadata })));

      for (const value of ['GPT_4', '100%', 'marker\\%_', 'tail\\', 'X\0Z']) {
        for (const [operator, expected] of [
          ['contains', [0]],
          ['not_contains', [1, 2, 3]],
        ] as const) {
          await expectPage(eval_, { filters: [metadata('tag', operator, value)] }, [...expected]);
        }
      }
    });

    it('combines metric filters with lowercase OR, AND and an independent search and mode', async () => {
      const response = { output: 'needle' };
      const evaluation = await storedRows([
        { response, namedScores: { accuracy: 0 } },
        { response, namedScores: { relevance: 1 } },
        { response, namedScores: { accuracy: 0, relevance: 0 } },
        { namedScores: { relevance: 1 } },
        { response, namedScores: { relevance: 1 }, success: false },
        { response },
      ]);
      await storedRows([{ response, namedScores: { accuracy: 1 }, testIdx: 77 }]);
      const accuracy = metric('accuracy');
      const query = { searchQuery: 'needle', filterMode: 'passes' } as const;
      for (const op of ['or', 'Or']) {
        const page = await expectPage(
          evaluation,
          { ...query, filters: [accuracy, metric('relevance', op)] },
          [0, 1, 2],
        );
        expect(page.totalCount).toBe(6);
      }
      for (const op of ['and', 'unknown']) {
        await expectPage(
          evaluation,
          { ...query, filters: [accuracy, metric('relevance', op)] },
          [2],
        );
      }
      await expectPage(
        evaluation,
        {
          filters: [accuracy, metric('relevance', 'OR'), metric('absent', 'AND')],
        },
        [0, 2],
      );
      await expectPage(evaluation, { filters: ['bad json'] }, [0, 1, 2, 3, 4, 5]);
      const invalid = JSON.stringify({
        type: 'metric',
        operator: 'equals',
        value: 'absent',
        logicOperator: 3,
      });
      await expectPage(
        evaluation,
        { filters: ['bad json', 'null', '[]', invalid, accuracy] },
        [0, 2],
      );
    });

    it('compares the selected metric numerically at its threshold, excluding missing scores', async () => {
      const evaluation = await storedRows([
        { namedScores: { quality: 0 } },
        { namedScores: { quality: 0.5 } },
        { namedScores: { quality: 1 } },
        { namedScores: { other: 0.5 } },
      ]);
      const expected = {
        eq: [1],
        neq: [0, 2],
        gt: [2],
        gte: [1, 2],
        lt: [0],
        lte: [0, 1],
        is_defined: [0, 1, 2],
      };
      for (const [operator, indices] of Object.entries(expected)) {
        const filter = JSON.stringify({ type: 'metric', field: 'quality', operator, value: '0.5' });
        await expectPage(evaluation, { filters: [filter] }, indices);
      }
    });

    it('treats zero, false and containers as present metadata and excludes blank or missing values', async () => {
      const values = ['text', 0, false, [], {}, ['a'], { a: 1 }, null, '', '   ', undefined];
      const evaluation = await storedRows(values.map((opt) => ({ metadata: { opt } })));
      await expectPage(evaluation, { filters: [metadata('opt', 'exists')] }, [0, 1, 2, 3, 4, 5, 6]);
    });

    it('matches the requested metadata key and includes missing keys in not_contains', async () => {
      const evaluation = await storedRows([
        { metadata: { note: 'keep' } },
        { metadata: { note: 'prefix keep suffix' } },
        { metadata: { note: 'boring' } },
        { metadata: { other: 'keep' } },
      ]);
      await expectPage(evaluation, { filters: [metadata('note', 'equals', 'keep')] }, [0]);
      await expectPage(evaluation, { filters: [metadata('note', 'contains', 'keep')] }, [0, 1]);
      await expectPage(evaluation, { filters: [metadata('note', 'not_contains', 'keep')] }, [2, 3]);
    });

    it('binds punctuation and SQL-looking text as literal metadata keys and values', async () => {
      const field = String.raw`path.to\\key"'; DROP TABLE eval_results; --`;
      const value = "quote' OR 1=1 --";
      const optionKey = String.raw`author's.key\name`;
      const evaluation = await storedRows([
        { metadata: { [field]: value, [optionKey]: 'exact' } },
        { metadata: { [field]: 'other' } },
        { metadata: { other: value } },
      ]);
      await expectPage(evaluation, { filters: [metadata(field, 'equals', value)] }, [0]);
      await expectPage(evaluation, { filters: [metadata(field, 'exists')] }, [0, 1]);
      expect(await EvalQueries.getMetadataValuesFromEval(evaluation.id, optionKey)).toEqual([
        'exact',
      ]);
    });

    it('distinguishes plugin categories and exact plugins and keeps untagged rows under exclusion', async () => {
      const evaluation = await storedRows([
        { metadata: { pluginId: 'harmful:harassment', strategyId: 'jailbreak' } },
        { metadata: { pluginId: 'harmful:hate', severity: 'low' } },
        { metadata: { pluginId: 'custom-plugin', strategyId: '' } },
        { metadata: { severity: 'high' } },
      ]);
      const filter = (type: string, operator: string, value: string) => ({
        filters: [JSON.stringify({ type, operator, value })],
      });
      await expectPage(evaluation, filter('plugin', 'equals', 'harmful'), [0, 1]);
      await expectPage(evaluation, filter('plugin', 'not_equals', 'harmful'), [2, 3]);
      await expectPage(evaluation, filter('plugin', 'equals', 'harmful:hate'), [1]);
      await expectPage(evaluation, filter('plugin', 'not_equals', 'harmful:hate'), [0, 2, 3]);
      await expectPage(evaluation, filter('strategy', 'equals', 'jailbreak'), [0]);
      await expectPage(evaluation, filter('strategy', 'equals', 'basic'), [1, 2, 3]);
      await expectPage(evaluation, filter('severity', 'equals', 'low'), [1]);
    });

    async function uploadedRows(rows: Partial<EvaluateResult>[], vars: string[]) {
      const prompts = [createCompletedPrompt('left'), createCompletedPrompt('right')];
      const saved = await Eval.create({}, prompts, { completedPrompts: prompts, vars });
      // POST /:id/results preserves uploaded IDs and test variables from older writers.
      const results = rows.map((row, testIdx) => {
        const result = createEvaluateResult({
          testIdx,
          prompt: prompts[row.promptIdx ?? 0],
          ...row,
        });
        return new EvalResult({
          ...result,
          id: result.id ?? String(testIdx),
          evalId: saved.id,
          response: result.response ?? null,
          gradingResult: result.gradingResult ?? null,
        });
      });
      await saved.setResults(results);
      return (await Eval.findById(saved.id))!;
    }

    it('aligns uploaded cells and grades under their prompts on a page and in the full report', async () => {
      const testCase = {
        vars: { object: { a: 1 }, count: 0, enabled: false },
        assert: [{ type: 'equals' as const, value: 'ok' }],
      };
      const images = [
        { data: 'data:image/png;base64,aW1hZ2U=', mimeType: 'image/png' },
        {
          blobRef: {
            uri: 'promptfoo://blob/image-hash',
            hash: 'image-hash',
            mimeType: 'image/webp',
            sizeBytes: 128,
            provider: 'filesystem',
          },
          mimeType: 'image/webp',
        },
      ];
      const audio = {
        id: 'audio1',
        data: 'YXVkaW8=',
        format: 'mp3',
        transcript: 'Image summary',
        expiresAt: 1750000000,
      };

      const evaluation = await uploadedRows(
        [
          { testIdx: 1, promptIdx: 1, response: { output: 'only right' } },
          {
            id: '',
            testCase,
            testIdx: 0,
            promptIdx: 1,
            provider: { id: 'id-only' },
            response: { output: 'actual answer' },
            error: 'grading failure',
            success: false,
            failureReason: ResultFailureReason.ASSERT,
            score: 0,
            gradingResult: { pass: false, reason: 'expected ok', score: 0 },
          },
          {
            id: 'stored',
            testCase,
            testIdx: 0,
            provider: { id: 'model', label: 'Friendly' },
            response: { output: { answer: 42 }, images, audio },
            cost: 0.1,
            namedScores: { quality: 1 },
          },
        ],
        ['enabled', 'missing', 'count', 'object'],
      );
      const page = await evaluation.getTablePage({});
      const full = await evaluation.getTable();
      expect(page.body[0].outputs[1].id).toBe('0-1');
      expect(page.body[0].vars).toEqual(['false', '', '0', '{"a":1}']);
      expect(full.body[0].vars).toEqual(['false', '', '0', '{\n  "a": 1\n}']);
      for (const { head, body } of [page, full]) {
        expect(head.vars).toEqual(['enabled', 'missing', 'count', 'object']);
        expect(head.prompts.map((prompt) => prompt.raw)).toEqual(['left', 'right']);
        expect(body.map((row) => row.testIdx)).toEqual([0, 1]);
        expect(body[1].outputs[1]?.text).toBe('only right');
        expect(body[0].test).toMatchObject(testCase);
        expect(body[0].outputs).toMatchObject([
          {
            id: 'stored',
            prompt: 'left',
            text: '{"answer":42}',
            provider: 'Friendly',
            pass: true,
            cost: 0.1,
            namedScores: { quality: 1 },
            images,
            audio,
          },
          {
            prompt: 'right',
            text: 'actual answer',
            provider: 'id-only',
            pass: false,
            score: 0,
            error: 'grading failure',
            failureReason: ResultFailureReason.ASSERT,
            gradingResult: { reason: 'expected ok' },
          },
        ]);
        const cell = body[0].outputs[0];
        cell.images![0].data = 'edited';
        expect(cell.response?.images).toEqual(images);
      }
    });

    it('keeps zero and false answers and displays errors for empty or ungraded failures', async () => {
      const evaluation = await storedRows([
        { response: { output: 0 } },
        { response: { output: false } },
        { response: { output: null } },
        {
          testCase: { assert: [{ type: 'equals', value: 'ok' }] },
          response: { output: null },
          error: 'empty',
          success: false,
        },
        { testCase: {}, response: { output: 'partial' }, error: 'timeout', success: false },
      ]);
      for (const table of [await evaluation.getTablePage({}), await evaluation.getTable()]) {
        expect(table.body.map((row) => row.outputs[0].text)).toEqual([
          '0',
          'false',
          '',
          'empty',
          'timeout',
        ]);
      }
    });

    it('appends recorded sessions to the visible page or uses their configured column', async () => {
      const turns = { sessionIds: ['first', null, '', 0, 'last'], sessionId: 'fallback' };
      const empty = { vars: { sessionId: '' } };
      const evaluation = await uploadedRows(
        [
          { metadata: { sessionIds: [] } },
          { metadata: { sessionId: 'single' } },
          { metadata: { sessionIds: ['only'] } },
          { metadata: turns, testCase: empty },
          { metadata: turns, testCase: { vars: { sessionId: 'user' } } },
          { metadata: { sessionIds: [], sessionId: 'old' }, testCase: empty },
          { metadata: { sessionIds: 'malformed', sessionId: 'legacy' } },
          {},
        ],
        ['z', 'a'],
      );
      const page = (testIndices: number[]) => evaluation.getTablePage({ testIndices });
      expect((await page([0])).head.vars).toEqual(['z', 'a']);
      for (const index of [1, 2]) {
        expect((await page([0, index])).head.vars).toEqual(['z', 'a', 'sessionId']);
      }

      evaluation.setVars(['z', 'sessionId', 'a']);
      const expected = ['', 'single', 'only', 'first\n0\nlast', 'user', 'old', 'legacy', ''];
      for (const table of [await evaluation.getTablePage({}), await evaluation.getTable()]) {
        expect(table.head.vars).toEqual(['z', 'sessionId', 'a']);
        expect(table.body.map((row) => row.vars[1])).toEqual(expected);
      }
    });

    it('shows zero and compact object session IDs on a page', async () => {
      const evaluation = await uploadedRows(
        [
          { testCase: { vars: { sessionId: 0 } }, metadata: { sessionId: 'ignored' } },
          { testCase: { vars: { sessionId: { id: 1 } } } },
          { metadata: { sessionIds: [], sessionId: { id: 42 } } },
        ],
        ['sessionId'],
      );
      const page = await evaluation.getTablePage({});
      expect(page.body.map((row) => row.vars)).toEqual([['0'], ['{"id":1}'], ['{"id":42}']]);
    });

    it('searches each visible field of a filtered page and excludes private metadata', async () => {
      const rows: Partial<EvaluateResult>[] = [
        { metadata: { model: 'needle' } },
        { metadata: { nested: { property: 'needle', array: [101, 202, 303] } } },
        { response: { output: 'answer needle' } },
        { gradingResult: { pass: true, score: 1, reason: 'needle' } },
        { gradingResult: { pass: true, score: 1, reason: 'ok', comment: 'needle' } },
        { namedScores: { needle: 1 } },
        { testCase: { vars: { question: 'needle' } } },
        { testCase: { metadata: { tag: 'needle' } } },
        { metadata: { __promptfoo: { traceId: 'needle' } } },
        { metadata: { model: 'unrelated' } },
      ];
      const evaluation = await storedRows(
        rows.map((row) => ({ ...row, namedScores: { accuracy: 1, ...row.namedScores } })),
      );
      const filters = [metric('accuracy')];
      await expectPage(evaluation, { filters, searchQuery: 'needle' }, [0, 1, 2, 3, 4, 5, 6, 7]);
      await expectPage(evaluation, { filters, searchQuery: '[101,202,303]' }, [1]);
      await expectPage(evaluation, { filters, searchQuery: 'absent' }, []);
      // The plain page currently searches responses.
      await expectPage(evaluation, { searchQuery: 'answer needle' }, [2]);
      await expectPage(evaluation, { searchQuery: '[101,202,303]' }, []);
    });

    it('sorts legacy backfilled vars before appending metadata-only sessionId', async () => {
      const reloadedEval = await storedRows([
        { metadata: { sessionId: 'session-123' }, testCase: { vars: { zebra: 'z' } } },
        { testCase: { vars: { apple: 'a', zebra: 'other' } } },
      ]);
      const result = await reloadedEval.getTablePage({ filters: [] });

      const [stored] = await (await getDb()).select({ vars: evalsTable.vars }).from(evalsTable);
      expect(stored.vars).toEqual(['apple', 'zebra']);
      expect(reloadedEval.vars).toEqual(['apple', 'zebra']);
      expect(result.head.vars).toEqual(['apple', 'zebra', 'sessionId']);
    });
  });

  it('sorts list variables per selected evaluation, omitting evaluations without vars', async () => {
    const one = await storedRows([{ testCase: { vars: { zebra: 'z', apple: 'a' } } }]);
    const two = await storedRows([{ testCase: { vars: { yellow: 'y', banana: 'b' } } }]);
    const noVars = await storedRows([{ testCase: {} }]);
    await storedRows([{ testCase: { vars: { outside: 'x' } } }]);
    expect(await EvalQueries.getVarsFromEvals([one, two, noVars])).toEqual({
      [one.id]: ['apple', 'zebra'],
      [two.id]: ['banana', 'yellow'],
    });
    expect(await EvalQueries.getVarsFromEvals([])).toEqual({});
  });

  it('exports only its own trace with parent links, unfinished spans and readable statuses', async () => {
    const evaluation = await Eval.create({}, []);
    const other = await Eval.create({}, []);
    const store = new TraceStore();
    const trace = {
      evaluationId: evaluation.id,
      testCaseId: 'case',
      traceId: 'request',
      metadata: { source: 'local' },
    };
    await store.createTrace(trace);
    await store.createTrace({ ...trace, evaluationId: other.id, traceId: 'other' });
    await store.addSpans('request', [
      {
        spanId: 'a',
        name: 'request',
        startTime: 100,
        endTime: 140,
        statusCode: 1,
        attributes: { route: 'chat' },
      },
      {
        spanId: 'b',
        parentSpanId: 'a',
        name: 'tool',
        startTime: 105,
        endTime: 115,
        statusCode: 2,
        statusMessage: 'timeout',
      },
      { spanId: 'c', parentSpanId: 'a', name: 'retry', startTime: 120, statusCode: 0 },
    ]);
    const file = await evaluation.toResultsFile();
    expect(file).toMatchObject({ traces: [trace] });
    expect(file).toHaveProperty(
      'traces.0.spans',
      expect.arrayContaining([
        expect.objectContaining({
          spanId: 'a',
          name: 'request',
          status: { code: 'ok' },
          attributes: { route: 'chat' },
          startTime: 100,
          endTime: 140,
        }),
        expect.objectContaining({
          spanId: 'b',
          parentSpanId: 'a',
          status: { code: 'error', message: 'timeout' },
        }),
        expect.objectContaining({ spanId: 'c', parentSpanId: 'a', status: { code: 'unset' } }),
      ]),
    );
  });
});
it('exports complete CSV rows when interleaved prompts span result batches', async () => {
  const evaluation = new Eval({});
  const prompts = ['one', 'two', 'three'];
  await evaluation.addPrompts(prompts.map((raw) => ({ raw, label: raw, provider: 'echo' })));
  for (const [promptIdx, prompt] of prompts.entries()) {
    for (let testIdx = 33; testIdx >= 0; testIdx--) {
      await evaluation.addResult(
        createEvaluateResult({
          promptIdx,
          testIdx,
          response: { output: `${prompt}-${testIdx}` },
        }),
      );
    }
  }
  expect((await evaluation.fetchResultsBatched().next()).value).toHaveLength(100);

  let csv = '';
  await streamEvalCsv(evaluation, {
    write: (chunk) => {
      csv += chunk;
    },
  });
  const [, ...rows] = parseCsv(csv) as string[][];
  expect(rows).toHaveLength(34);
  for (const [index, row] of rows.entries()) {
    expect(row).toEqual(expect.arrayContaining(prompts.map((prompt) => `${prompt}-${index}`)));
  }
});
