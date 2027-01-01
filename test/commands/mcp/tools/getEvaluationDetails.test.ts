import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../../../src/database';
import { evalsTable } from '../../../../src/database/tables';
import { runDbMigrations } from '../../../../src/migrate';
import Eval, * as evalModel from '../../../../src/models/eval';
import { ResultFailureReason } from '../../../../src/types/index';
import { oldStyleEval } from '../../../factories/data/eval/database_records';
import { createCompletedPrompt, createEvaluateResult } from '../../../factories/eval';
import EvalFactory from '../../../factories/evalFactory';
import { createGradingResult } from '../../../factories/gradingResult';
import { clearEvalTables } from '../../../util/evalDb';
import { mcpSession } from '../session';

const details = 'get_evaluation_details';
const id = 'eval-8h1-2025-11-15T14:17:18';
const sas = 'az://account/container/tests.yaml?sp=r&sig=azure-secret';

describe('Saved evaluations over MCP', () => {
  const session = mcpSession();
  beforeAll(() => runDbMigrations());
  beforeEach(async () => {
    await clearEvalTables();
    return clearEvalTables;
  });

  afterEach(() => vi.restoreAllMocks());

  const list = (args = {}) => session.call('list_evaluations', args);
  const create = (description: string, seconds = 0, marker = 'shared') =>
    Eval.create({ description, tests: [{ vars: { marker } }] }, [], {
      createdAt: new Date(seconds * 1_000),
    });

  it('refreshes a dataset after an edit, deletion and new saves in the same session', async () => {
    expect(await list()).toMatchObject({ summary: { totalCount: 0 }, evaluations: [] });
    const eval_ = await create('before');
    const { evaluations, summary } = await list();
    expect(summary.totalCount).toBe(1);
    expect(evaluations).toMatchObject([{ evalId: eval_.id, datasetId: expect.any(String) }]);
    const { datasetId } = evaluations[0];
    const page = (page = 1) => list({ datasetId, pageSize: 2, page });
    expect((await page()).evaluations[0].description).toBe('before');
    eval_.config.description = 'after';
    await eval_.save();
    expect(await page()).toMatchObject({
      evaluations: [{ description: 'after' }],
      summary: { cacheStats: { size: 0, calculatedSize: 0 } },
    });
    await eval_.delete();
    expect(await page()).toMatchObject({
      summary: { totalCount: 0 },
      evaluations: [],
      pagination: { totalPages: 0 },
    });

    await create('first');
    expect((await page(1)).summary.totalCount).toBe(1);

    await create('second', 1);
    await create('third', 2);
    await create('other dataset', 3, 'excluded');
    const totals = { pageSize: 2, totalItems: 3, totalPages: 2 };
    expect(await page(1)).toMatchObject({
      summary: { totalCount: 3 },
      evaluations: [{ description: 'third' }, { description: 'second' }],
      pagination: { ...totals, page: 1, hasNextPage: true, hasPreviousPage: false },
    });
    expect(await page(2)).toMatchObject({
      evaluations: [{ description: 'first' }],
      pagination: { ...totals, page: 2, hasNextPage: false, hasPreviousPage: true },
    });
    expect(await session.error('list_evaluations', { pageSize: 101 })).toContain('100');
  });

  it.each([
    [
      'database is unavailable',
      'Failed to access evaluation database. Ensure promptfoo is properly initialized.',
    ],
    ['query interrupted', 'Failed to list evaluations: query interrupted'],
  ])('recovers after %s', async (reason, message) => {
    const { id } = await create('available after retry');
    vi.spyOn(evalModel, 'getEvalSummaries').mockRejectedValueOnce(new Error(reason));
    expect(await session.error('list_evaluations')).toContain(message);
    expect((await list()).evaluations).toMatchObject([{ evalId: id }]);
  });

  it.each(['eval-8h1XyZ-2025-11-15T14:17:18', 'eval-abc123-2024-01-01T00:00:00'])(
    'opens a listed ID with a six-character sequence: %s',
    async (evalId) => {
      await Eval.create({}, [], { id: evalId });
      const listed = (await list()).evaluations[0].evalId;
      expect(listed).toBe(evalId);
      expect((await session.call(details, { id: listed })).summary.id).toBe(evalId);
    },
  );

  it('opens a listed timestamp ID and masks its SAS credential even with an unredacted record', async () => {
    const stored = await Eval.create({ tests: sas }, [], { id });
    const evalId = (await list()).evaluations[0].evalId;
    expect(evalId).toBe(id);
    const masked = 'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D';
    const get = () => session.call(details, { id: evalId });
    expect((await get()).evaluation.config.tests).toBe(masked);

    const record = { ...(await stored.toResultsFile()), config: stored.config };
    vi.spyOn(Eval.prototype, 'toResultsFile').mockResolvedValueOnce(record);
    expect((await get()).evaluation.config.tests).toBe(masked);
    expect(record.config.tests).toBe(sas);
    expect((await Eval.findById(id))?.config.tests).toBe(sas);
  });

  async function saveLegacy(rows: unknown) {
    const legacy = oldStyleEval();
    const results = Object.assign({ ...legacy.results }, { results: rows });
    await (await getDb()).insert(evalsTable).values({ ...legacy, id, results });
  }

  it.each([undefined, { invalid: true }])('retains empty or malformed v3 rows %j', async (rows) => {
    await saveLegacy(rows);
    const data = await session.call(details, { id, filter: 'failures' });
    expect(data.evaluation.version).toBe(3);
    expect(data.evaluation.results.results).toEqual(rows);
    expect(data.summary).toMatchObject({ totalTests: 0, passedTests: 0, failedTests: 0 });
  });

  it.each([
    [3, false],
    [4, false],
    [4, true],
  ] as const)('filters v%i rows, strip grading results %s', async (version, strip) => {
    const prompt = createCompletedPrompt('hello');
    const judgeError = createGradingResult({
      pass: false,
      score: 0,
      metadata: { graderError: true, marker: 'private-judge-trace' },
    });
    const rows = [
      { success: true },
      { success: false, metadata: { starred: true } },
      { success: false, error: 'provider failed' },
      { success: true, error: 'nonfatal', metadata: { highlighted: true } },
      { success: false, failureReason: ResultFailureReason.ASSERT, error: 'Expected Paris' },
      { success: false, failureReason: ResultFailureReason.ERROR },
      { success: true, failureReason: ResultFailureReason.ASSERT, error: 'Overridden mismatch' },
      { success: true, failureReason: ResultFailureReason.ERROR },
      ...[false, true].map((success) => ({
        success,
        failureReason: ResultFailureReason.ASSERT,
        error: 'Judge unavailable',
        gradingResult: createGradingResult({ pass: success, componentResults: [judgeError] }),
      })),
    ].map((row, testIdx) => createEvaluateResult({ ...row, prompt, testIdx }));
    if (version === 3) {
      await saveLegacy(rows);
    } else {
      const env = { PROMPTFOO_STRIP_GRADING_RESULT: String(strip) };
      const evaluation = await Eval.create({ env }, [prompt], { id, completedPrompts: [prompt] });
      for (const row of rows) {
        await evaluation.addResult(row);
      }
    }
    for (const [filter, indices] of Object.entries({
      all: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      passes: [0, 6, 9],
      failures: [1, 2, 4, 5, 8],
      errors: [2, 3, 5, 7, 8],
      highlights: [1, 3],
    })) {
      const data = await session.call(details, { id, filter });
      expect(data.evaluation.version).toBe(version);
      if (strip) {
        expect(JSON.stringify(data)).not.toContain('private-judge-trace');
      }
      expect(data.summary).toEqual({
        id,
        totalTests: 10,
        passedTests: 5,
        failedTests: 5,
        providers: [],
        prompts: 0,
      });
      expect(data.evaluation.results.results, filter).toMatchObject(
        indices.map((testIdx) => ({ testIdx, ...(strip && { gradingResult: null }) })),
      );
    }
  });

  it('keeps database errors private and recovers on the next lookup', async () => {
    await Eval.create({}, [], { id });
    vi.spyOn(Eval, 'findById').mockRejectedValueOnce(new Error('private-query-detail'));
    expect(await session.error(details, { id })).toContain('Failed to access evaluation database');
    expect((await session.call(details, { id })).summary.id).toBe(id);
  });

  it('filters a legacy evaluation using its two saved results', async () => {
    const { id } = await EvalFactory.createOldResult();
    const data = await session.call(details, { id, filter: 'failures' });
    expect(data.summary).toMatchObject({ id, totalTests: 2, passedTests: 2 });
    expect(data.evaluation.results.results).toEqual([]);
    const all = await session.call(details, { id });
    expect(all.evaluation.results.results).toMatchObject([
      { response: { output: 'Bonjour le monde.' } },
      { response: { output: 'Salut tout le monde !' } },
    ]);
  });

  it('rejects malformed IDs before lookup and names a missing legacy ID', async () => {
    const find = vi.spyOn(Eval, 'findById');
    expect(await session.error(details, { id: '' })).toContain('Eval ID cannot be empty');
    expect(await session.error(details, { id: 'eval/123' })).toContain('Invalid eval ID format');
    expect(find).not.toHaveBeenCalled();
    expect(await session.error(details, { id: 'eval_abc123' })).toContain(
      "Evaluation with ID 'eval_abc123' not found",
    );
  });
});
