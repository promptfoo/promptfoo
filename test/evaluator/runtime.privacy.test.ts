import { beforeAll, describe, expect, it, vi } from 'vitest';
import { evaluate } from '../../src/evaluator';
import {
  type InMemoryEvaluation,
  InMemoryEvaluationStore,
} from '../../src/evaluator/inMemoryStore';
import { runDbMigrations } from '../../src/migrate';
import { ResultFailureReason, type TestSuite } from '../../src/types/index';
import { toPrompt } from './helpers';

beforeAll(() => runDbMigrations());

import type { EvaluationStore, EvaluatorRuntime } from '../../src/evaluator/runtime';
import type { EvaluateResult } from '../../src/types/index';

vi.mock('../../src/suggestions', () => ({ generatePrompts: vi.fn() }));
vi.mock('../../src/util/readline', () => ({ promptYesNo: vi.fn() }));

function createInMemoryRuntime(
  store: EvaluationStore<InMemoryEvaluation, EvaluateResult>,
): EvaluatorRuntime<InMemoryEvaluation, EvaluateResult> {
  return {
    createEvaluationStore: vi.fn().mockReturnValue(store),
    createResultWriters: vi.fn().mockReturnValue([]),
  };
}

function createInMemoryEvaluation(overrides: Partial<InMemoryEvaluation> = {}): InMemoryEvaluation {
  return {
    id: 'in-memory-eval',
    config: {},
    persisted: false,
    prompts: [],
    results: [],
    vars: [],
    resultPersistenceFailed: false,
    finalResults: [],
    failedResults: [],
    ...overrides,
  };
}

describe('evaluator runtime ports', () => {
  it.each(['response', 'step timeout', 'eval timeout'])(
    'projects privacy %s rows before a custom store receives them',
    async (mode) => {
      const receipt = 'PRIVATE_CUSTOM_RUNTIME_RECEIPT';
      const evaluation = createInMemoryEvaluation();
      const store = new InMemoryEvaluationStore(evaluation);
      const append = vi.spyOn(store, 'appendResult');
      const testSuite: TestSuite = {
        providers: [
          {
            id: () => 'private-target',
            callApi: async (_prompt, _context, options) => {
              if (mode === 'response') {
                return { output: receipt };
              }
              return new Promise<never>((_resolve, reject) => {
                const abort = () => reject(new Error('Target aborted'));
                if (options?.abortSignal?.aborted) {
                  abort();
                } else {
                  options?.abortSignal?.addEventListener('abort', abort, { once: true });
                }
              });
            },
          },
        ],
        prompts: [toPrompt('Inspect report')],
        tests: [
          {
            vars: { rawReceipt: receipt },
            assert: [
              {
                type: 'promptfoo:redteam:coding-agent:trace-redaction',
                value: { rawReceipt: receipt },
              },
            ],
          },
        ],
      };
      vi.useFakeTimers();
      try {
        const pending = evaluate(
          testSuite,
          evaluation,
          {
            timeoutMs: mode === 'step timeout' ? 10 : 0,
            maxEvalTimeMs: mode === 'eval timeout' ? 10 : 0,
          },
          createInMemoryRuntime(store),
        );
        await vi.advanceTimersByTimeAsync(10);
        await pending;
        expect(evaluation.results).toHaveLength(1);
        expect(evaluation.results[0].success).toBe(false);
        expect(evaluation.results[0].failureReason).toBe(
          mode === 'response' ? ResultFailureReason.ASSERT : ResultFailureReason.ERROR,
        );
        expect(JSON.stringify(append.mock.calls)).not.toContain(receipt);
        expect(JSON.stringify(evaluation.results)).not.toContain(receipt);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
