import { randomUUID } from 'node:crypto';

import { getDb } from '../../src/database/index';
import { evalsTable } from '../../src/database/tables';
import Eval from '../../src/models/eval';
import { ResultFailureReason } from '../../src/types/index';
import { oldStyleEval } from './data/eval/database_records';
import { createPromptMetrics } from './eval';

const label = 'What is the capital of {{state}}?';
const cases = [
  { state: 'colorado', capital: 'Denver', output: 'denver', pass: true },
  { state: 'california', capital: 'Sacramento', output: 'san francisco', pass: false },
];
function testCase(state: string, capital: string) {
  return { vars: { state }, assert: [{ type: 'contains' as const, value: capital }] };
}
export default class EvalFactory {
  static async createEmpty() {
    const prompts = [
      { raw: 'What is the capital of california?', label },
      { raw: 'What is the capital of colorado?', label },
    ];
    const evaluation = await Eval.create(
      {
        providers: [{ id: 'test-provider' }],
        prompts: [label],
        tests: cases.map(({ state, capital }) => testCase(state, capital)),
      },
      prompts,
      { id: randomUUID() },
    );
    await evaluation.addPrompts([
      {
        ...prompts[0],
        provider: 'test-provider',
        metrics: createPromptMetrics({
          testFailCount: 1,
          assertPassCount: 1,
          assertFailCount: 1,
          totalLatencyMs: 200,
          tokenUsage: { total: 20, prompt: 10, completion: 10, cached: 0 },
          redteam: {
            pluginPassCount: {},
            pluginFailCount: {},
            strategyPassCount: {},
            strategyFailCount: {},
          },
          cost: 0.007,
        }),
      },
    ]);
    return evaluation;
  }
  static async create() {
    const evaluation = await this.createEmpty();
    for (const [testIdx, { state, capital, output, pass }] of cases.entries()) {
      const tokenUsage = { total: 10, prompt: 5, completion: 5, cached: 0 };
      const score = pass ? 1 : 0;
      const reason = `Expected output "${output}" to equal "${capital}"`;
      await evaluation.addResult({
        description: 'test-description',
        promptIdx: 0,
        testIdx,
        testCase: testCase(state, capital),
        promptId: 'test-prompt',
        provider: { id: 'test-provider', label: 'test-label' },
        prompt: { raw: label, label },
        vars: { state },
        response: { output, tokenUsage },
        error: null,
        failureReason: ResultFailureReason.NONE,
        success: pass,
        score,
        latencyMs: 100,
        gradingResult: {
          pass,
          score,
          reason,
          namedScores: {},
          tokensUsed: tokenUsage,
          componentResults: [
            { pass, score, reason, assertion: { type: 'equals', value: 'denver' } },
          ],
        },
        namedScores: {},
        cost: 0.007,
        metadata: {},
      });
    }
    return evaluation;
  }
  static async createOldResult() {
    const db = await getDb();
    return (await db.insert(evalsTable).values(oldStyleEval()).returning())[0];
  }
}
