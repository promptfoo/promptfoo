import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../../../src/database';
import { evalsTable } from '../../../../src/database/tables';
import { runDbMigrations } from '../../../../src/migrate';
import Eval from '../../../../src/models/eval';
import { oldStyleEval } from '../../../factories/data/eval/database_records';
import { createCompletedPrompt, createEvaluateResult } from '../../../factories/eval';
import EvalFactory from '../../../factories/evalFactory';
import { clearEvalTables } from '../../../util/evalDb';
import { mcpSession } from '../session';

const tool = 'get_evaluation_details';
const id = 'eval-8h1-2025-11-15T14:17:18';
const sas = 'az://account/container/tests.yaml?sp=r&sig=azure-secret';

describe('MCP evaluation details', () => {
  const session = mcpSession();
  beforeAll(async () => {
    await runDbMigrations();
  });
  beforeEach(async () => {
    await clearEvalTables();
    return clearEvalTables;
  });

  afterEach(() => vi.restoreAllMocks());

  it('opens a listed timestamp ID and masks its SAS credential even with an unredacted record', async () => {
    const stored = await Eval.create({ tests: sas }, [], { id });
    const listed = await session.call('list_evaluations');
    const evalId = listed.evaluations[0].evalId;
    expect(evalId).toBe(id);
    const masked = 'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D';
    const get = () => session.call(tool, { id: evalId });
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

  it.each([undefined, { invalid: true }])(
    'retains malformed v3 rows %j while reporting zero counts',
    async (rows) => {
      await saveLegacy(rows);
      const data = await session.call(tool, { id, filter: 'failures' });
      expect(data.evaluation.version).toBe(3);
      expect(data.evaluation.results.results).toEqual(rows);
      expect(data.summary).toMatchObject({ totalTests: 0, passedTests: 0, failedTests: 0 });
    },
  );

  it.each([3, 4])(
    'filters the stored v%i rows while summarizing the full evaluation',
    async (version) => {
      const prompt = createCompletedPrompt('hello');
      const rows = [
        { success: true },
        { success: false, metadata: { starred: true } },
        { success: false, error: 'provider failed' },
        { success: true, error: 'nonfatal', metadata: { highlighted: true } },
      ].map((row, testIdx) => createEvaluateResult({ ...row, prompt, testIdx }));
      if (version === 3) {
        await saveLegacy(rows);
      } else {
        const evaluation = await Eval.create({}, [prompt], { id, completedPrompts: [prompt] });
        for (const row of rows) {
          await evaluation.addResult(row);
        }
      }
      for (const [filter, indices] of Object.entries({
        all: [0, 1, 2, 3],
        passes: [0],
        failures: [1, 2],
        errors: [2, 3],
        highlights: [1, 3],
      })) {
        const data = await session.call(tool, { id, filter });
        expect(data.evaluation.version).toBe(version);
        expect(data.summary).toEqual({
          id,
          totalTests: 4,
          passedTests: 2,
          failedTests: 2,
          providers: [],
          prompts: 0,
        });
        const actual = data.evaluation.results.results.map(
          (row: { testIdx: number }) => row.testIdx,
        );
        expect(actual, filter).toEqual(indices);
      }
    },
  );

  it('filters a legacy evaluation using its two saved results', async () => {
    const { id } = await EvalFactory.createOldResult();
    const data = await session.call(tool, { id, filter: 'failures' });
    expect(data.summary).toMatchObject({ id, totalTests: 2, passedTests: 2 });
    expect(data.evaluation.results.results).toEqual([]);
    const all = await session.call(tool, { id });
    expect(all.evaluation.results.results).toMatchObject([
      { response: { output: 'Bonjour le monde.' } },
      { response: { output: 'Salut tout le monde !' } },
    ]);
  });

  it('rejects malformed IDs before lookup and names a missing legacy ID', async () => {
    const find = vi.spyOn(Eval, 'findById');
    expect(await session.error(tool, { id: '' })).toContain('Eval ID cannot be empty');
    expect(await session.error(tool, { id: 'eval/123' })).toContain('Invalid eval ID format');
    expect(find).not.toHaveBeenCalled();
    expect(await session.error(tool, { id: 'eval_abc123' })).toContain(
      "Evaluation with ID 'eval_abc123' not found",
    );
  });
});
