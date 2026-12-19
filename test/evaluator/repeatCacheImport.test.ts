import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult, { getStripFlags } from '../../src/models/evalResult';
import { toPrompt } from './helpers';

import type { ApiProvider, TestSuite } from '../../src/types/index';

beforeAll(() => runDbMigrations());
afterEach(() => {
  cliState.resume = false;
});

describe('repeat cache evidence after imported comparison grading', () => {
  it.each([
    { targetCached: false, rubricCached: false, comparisonCached: false },
    { targetCached: false, rubricCached: true, comparisonCached: false },
    { targetCached: false, rubricCached: false, comparisonCached: true },
    { targetCached: true, rubricCached: false, comparisonCached: false },
  ])(
    'preserves cache evidence from every contributing verdict after resume: %j',
    async ({ targetCached, rubricCached, comparisonCached }) => {
      const originalCached = targetCached || rubricCached;
      const expectedCached = originalCached || comparisonCached ? 4 : 0;
      const target: ApiProvider = {
        id: () => 'local-target',
        callApi: vi.fn().mockResolvedValue({ output: 'Target output', cached: targetCached }),
      };
      const rubricProvider: ApiProvider = {
        id: () => 'local-rubric',
        callApi: vi.fn().mockResolvedValue({
          output: JSON.stringify({ pass: true, score: 1, reason: 'Rubric' }),
          cached: rubricCached,
        }),
      };
      const comparisonProvider: ApiProvider = {
        id: () => 'local-comparison',
        callApi: vi.fn().mockResolvedValue({ output: '0', cached: false }),
      };
      const testSuite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Prompt A'), toPrompt('Prompt B')],
        tests: [
          {
            assert: [
              { type: 'llm-rubric', value: 'A useful answer', provider: rubricProvider },
              {
                type: 'select-best',
                value: 'Choose the best answer',
                provider: comparisonProvider,
              },
            ],
          },
        ],
      };
      const original = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
      await evaluate(testSuite, original, { repeat: 2, maxConcurrency: 1 });
      await original.loadResults();
      const flags = getStripFlags({ PROMPTFOO_STRIP_GRADING_RESULT: 'true' });
      const exported = original.results.map((result) => result.toEvaluateResult(flags));
      expect(exported).toHaveLength(4);
      expect(
        exported.every(
          (result) =>
            Boolean(result.repeatCached) === originalCached && result.gradingResult === null,
        ),
      ).toBe(true);

      const imported = await Eval.create({}, testSuite.prompts, {
        id: randomUUID(),
        completedPrompts: original.prompts,
      });
      await EvalResult.createManyFromEvaluateResult(exported, imported.id);
      const resumed = (await Eval.findById(imported.id))!;
      expect((await resumed.getRepeatStability())?.cachedResults).toBe(originalCached ? 4 : 0);

      vi.mocked(target.callApi).mockClear();
      vi.mocked(rubricProvider.callApi).mockClear();
      vi.mocked(comparisonProvider.callApi).mockClear().mockResolvedValue({
        output: '0',
        cached: comparisonCached,
      });
      cliState.resume = true;
      await evaluate(testSuite, resumed, { repeat: 2, maxConcurrency: 1 });
      expect(target.callApi).not.toHaveBeenCalled();
      expect(rubricProvider.callApi).not.toHaveBeenCalled();
      expect(comparisonProvider.callApi).toHaveBeenCalledTimes(2);

      const reloaded = (await Eval.findById(imported.id))!;
      const summary = await reloaded.toEvaluateSummary();
      expect(summary.results).toHaveLength(4);
      for (const result of summary.results) {
        expect(result.response?.cached).toBe(targetCached);
        expect(result.repeatCached).toBe(originalCached ? true : undefined);
        expect(result.gradingResult?.metadata?.cachedResponse).toBe(
          comparisonCached ? true : undefined,
        );
      }
      const stability = await reloaded.getRepeatStability();
      expect(stability?.cachedResults).toBe(expectedCached);
      expect(
        stability?.groups.every(
          (group) => Boolean(group.passRateConfidenceInterval) === !expectedCached,
        ),
      ).toBe(true);
    },
  );
});
