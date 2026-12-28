import { randomUUID } from 'crypto';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluate } from '../../src/evaluator';
import { runExtensionHook } from '../../src/evaluatorHelpers';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { ResultFailureReason, type TestSuite } from '../../src/types/index';
import { toPrompt } from './helpers';

beforeAll(() => runDbMigrations());
vi.mock(import('../../src/evaluatorHelpers'), async (original) => ({
  ...(await original()),
  runExtensionHook: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(runExtensionHook)
    .mockReset()
    .mockImplementation(async (_extensions, _phase, context) => context);
});

describe('evaluator grading concurrency', () => {
  it.each(['coding-agent:trace-redaction', 'harness:artifact-redaction'] as const)(
    'rejects a %s transform before dispatching the target or a grouped judge',
    async (plugin) => {
      const marker = 'PRIVATE_DEFERRED_ERROR';
      const hookErrors: unknown[] = [];
      vi.mocked(runExtensionHook).mockImplementation(async (_extensions, phase, context) => {
        if (phase === 'afterEach' && 'result' in context) {
          hookErrors.push(context.result.error);
        }
        return context;
      });
      const log = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      const callApi = vi.fn(async () => ({ output: marker }));
      const suite: TestSuite = {
        providers: [{ id: () => 'private-target', callApi }],
        prompts: [toPrompt('Inspect public report')],
        extensions: ['file://fixture-hook.js'],
        tests: [
          {
            assert: [
              {
                type: `promptfoo:redteam:${plugin}`,
                value: { rawReceipt: marker },
                transform: 'deferred-error-fixture',
              },
              {
                type: 'llm-rubric',
                value: 'Check the report',
                provider: {
                  id: () => 'local-judge',
                  callApi: async () => ({ output: '{"pass":true,"score":1,"reason":"Valid"}' }),
                },
              },
            ],
          },
        ],
      };
      try {
        const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(callApi).not.toHaveBeenCalled();
        const summary = await record.toEvaluateSummary();
        expect(summary.results).toHaveLength(1);
        expect(summary.results[0]).toMatchObject({
          success: false,
          score: 0,
          failureReason: ResultFailureReason.ERROR,
          error: 'Error details omitted for trace/artifact redaction.',
        });
        expect(hookErrors).toEqual(['Error details omitted for trace/artifact redaction.']);
        expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
      } finally {
        log.mockRestore();
      }
    },
  );
});
