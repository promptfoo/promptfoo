import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { runDbMigrations } from '../../src/migrate';
import Eval, { EvalQueries } from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { clearEvalTables } from '../util/evalDb';

const filter = (field: string, value: string, logicOperator = 'and') =>
  JSON.stringify({ type: 'metadata', field, operator: 'equals', value, logicOperator });

describe('per-result identity filters', () => {
  beforeAll(() => runDbMigrations());
  beforeEach(() => clearEvalTables());
  afterEach(() => vi.resetAllMocks());

  async function fixture() {
    const providers = [
      {
        id: 'openai:codex-sdk',
        label: 'Codex Luna low',
        config: { model: 'gpt-6-luna', model_reasoning_effort: 'low' },
      },
      {
        id: 'openai:codex-sdk',
        label: 'Codex Luna high',
        config: { model: 'gpt-6-luna', model_reasoning_effort: 'high' },
      },
      {
        id: 'openai:codex-sdk',
        label: 'Codex Terra ultra',
        config: { model: 'gpt-6.1-terra', model_reasoning_effort: 'ultra' },
      },
    ];
    const evaluation = await Eval.create({ providers }, []);
    await evaluation.addPrompts(
      providers.map((p) => createCompletedPrompt('Pelican', { provider: p.label })),
    );
    // Exercise both individual persistence (live runs) and bulk persistence (imports).
    await evaluation.addResult(
      createEvaluateResult({
        promptIdx: 0,
        provider: providers[0],
        metadata: { source: 'fixture' },
      }),
    );
    await EvalResult.createManyFromEvaluateResult(
      providers
        .slice(1)
        .map((provider, index) =>
          createEvaluateResult({ promptIdx: index + 1, provider, metadata: { source: 'fixture' } }),
        ),
      evaluation.id,
    );
    return evaluation;
  }

  it('discovers standardized keys/values and removes other provider outputs from the same test', async () => {
    const evaluation = await fixture();
    expect(await EvalQueries.getMetadataKeysFromEval(evaluation.id)).toEqual(
      expect.arrayContaining([
        'modelName',
        'modelFamily',
        'modelGeneration',
        'reasoningEffort',
        'agentHarness',
        'providerLabel',
      ]),
    );
    expect(await EvalQueries.getMetadataValuesFromEval(evaluation.id, 'modelName')).toEqual(
      expect.arrayContaining(['GPT-6 Luna', 'GPT-6.1 Terra']),
    );
    const result = await evaluation.getTablePage({ filters: [filter('modelGeneration', 'GPT-6')] });
    expect(result.filteredCount).toBe(1);
    expect(result.body[0].outputs.filter(Boolean).map((o) => o.metadata?.modelName)).toEqual([
      'GPT-6 Luna',
      'GPT-6 Luna',
    ]);
    expect(result.head.prompts).toHaveLength(3); // Stable prompt indices for rating and links.

    const exported = await evaluation.getTablePage({
      testIndices: Array.from({ length: 50_001 }, (_, index) => index),
      filters: [filter('modelGeneration', 'GPT-6')],
    });
    expect(exported.body).toEqual(result.body);
  });

  it('derives family choices and filters for old results without rewriting saved metadata', async () => {
    const evaluation = await fixture();
    const db = await getDb();
    await db.run(
      sql`UPDATE eval_results SET metadata = json_remove(metadata, '$.modelFamily') WHERE eval_id = ${evaluation.id}`,
    );
    expect(await EvalQueries.getMetadataKeysFromEval(evaluation.id)).toContain('modelFamily');
    expect(await EvalQueries.getMetadataValuesFromEval(evaluation.id, 'modelFamily')).toEqual([
      'GPT',
    ]);
    const result = await evaluation.getTablePage({
      filters: [filter('modelFamily', 'GPT'), filter('reasoningEffort', 'ultra')],
    });
    expect(result.body[0].outputs.filter(Boolean)).toHaveLength(1);
    expect(result.body[0].outputs[2].metadata?.modelName).toBe('GPT-6.1 Terra');
    expect(
      (await evaluation.getTablePage({ filters: [filter('modelFamily', 'Claude')] })).body,
    ).toHaveLength(0);
    const rows = await db.all<{ family: string | null }>(
      sql`SELECT json_extract(metadata, '$.modelFamily') AS family FROM eval_results WHERE eval_id = ${evaluation.id}`,
    );
    expect(rows.every((row) => row.family === null)).toBe(true);
  });

  it('applies AND to one output, not to different models sharing a test row', async () => {
    const evaluation = await fixture();
    const impossible = await evaluation.getTablePage({
      filters: [filter('modelGeneration', 'GPT-6'), filter('reasoningEffort', 'ultra')],
    });
    expect(impossible.filteredCount).toBe(0);
    expect(impossible.body).toHaveLength(0);
    const result = await evaluation.getTablePage({
      filters: [filter('modelGeneration', 'GPT-6.1'), filter('reasoningEffort', 'ultra')],
    });
    expect(result.body[0].outputs.filter(Boolean)).toHaveLength(1);
    expect(result.body[0].outputs[2].metadata?.modelName).toBe('GPT-6.1 Terra');
  });

  it('returns all distinct choices even when an eval has more than 1000 values', async () => {
    const evaluation = await fixture();
    await EvalResult.createManyFromEvaluateResult(
      Array.from({ length: 1001 }, (_, testIdx) =>
        createEvaluateResult({
          testIdx,
          metadata: { choice: `value-${testIdx}` },
        }),
      ),
      evaluation.id,
    );
    expect(await EvalQueries.getMetadataValuesFromEval(evaluation.id, 'choice')).toHaveLength(1001);
  });

  it('keeps OR semantics, metrics consistency, and legacy whole-row filters', async () => {
    const evaluation = await fixture();
    const filters = [filter('reasoningEffort', 'low'), filter('modelName', 'GPT-6.1 Terra', 'or')];
    const result = await evaluation.getTablePage({ filters });
    expect(result.body[0].outputs.filter(Boolean).map((o) => o.metadata?.reasoningEffort)).toEqual([
      'low',
      'ultra',
    ]);
    const metrics = await evaluation.getFilteredMetrics({ filters });
    expect(
      metrics.reduce((sum, m) => sum + m.testPassCount + m.testFailCount + m.testErrorCount, 0),
    ).toBe(2);
    expect(
      (await evaluation.getTablePage({ filters: [filter('source', 'fixture')] })).body[0].outputs,
    ).toHaveLength(3);
    expect((await evaluation.getTablePage({ filters: [] })).body[0].outputs).toHaveLength(3);
  });
});
