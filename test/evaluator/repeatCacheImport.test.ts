import { afterEach, beforeAll, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult, { getStripFlags } from '../../src/models/evalResult';
import { createMockProvider } from '../factories/provider';
import { toPrompt } from './helpers';

import type { TestSuite } from '../../src/types/index';

beforeAll(() => runDbMigrations());
afterEach(() => {
  cliState.resume = false;
});

it.each(['none', 'target', 'rubric', 'comparison'])(
  'preserves %s cache evidence after resuming an imported comparison',
  async (cached) => {
    const originalCached = cached === 'target' || cached === 'rubric';
    const expectedCached = cached === 'none' ? 0 : 4;
    const mock = (id: string, output: string) =>
      createMockProvider({ id, response: { output, cached: id === cached } });
    const target = mock('target', 'Target output');
    const rubricProvider = mock(
      'rubric',
      JSON.stringify({ pass: true, score: 1, reason: 'Rubric' }),
    );
    const comparisonProvider = mock('initial-comparison', '0');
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
    const original = await Eval.create({}, testSuite.prompts);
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
      completedPrompts: original.prompts,
    });
    await EvalResult.createManyFromEvaluateResult(exported, imported.id);
    const resumed = (await Eval.findById(imported.id))!;
    expect((await resumed.getRepeatStability())?.cachedResults).toBe(originalCached ? 4 : 0);

    target.callApi.mockClear();
    rubricProvider.callApi.mockClear();
    comparisonProvider.callApi.mockClear().mockResolvedValue({
      output: '0',
      cached: cached === 'comparison',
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
      expect(result.response?.cached).toBe(cached === 'target');
      expect(result.repeatCached).toBe(originalCached ? true : undefined);
      expect(result.gradingResult?.metadata?.cachedResponse).toBe(
        cached === 'comparison' ? true : undefined,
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
