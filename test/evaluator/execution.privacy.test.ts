import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetPromptConversationCacheForTests, evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { type ApiProvider, type TestSuite } from '../../src/types/index';
import * as transforms from '../../src/util/transform';
import { createDeferred } from '../util/utils';
import { toPrompt } from './helpers';

beforeAll(() => runDbMigrations());

beforeEach(() => {
  __resetPromptConversationCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

function useEvaluationTimers() {
  // Cancellation unwinds provider promises through setImmediate; keep that real
  // while controlling the evaluation deadlines and target delays.
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

describe('evaluator execution control', () => {
  it.each([true, false])(
    'withholds private variable transformation errors (inherited %s)',
    async (inherited) => {
      const checks = {
        assert: [{ type: 'promptfoo:redteam:coding-agent:trace-redaction' as const }],
      };
      const test = {
        vars: { task: 'PRIVATE_SETUP' },
        options: { transformVars: 'JSON.parse(vars.task)' },
      };
      const suite: TestSuite = {
        providers: [{ id: () => 'echo', callApi: vi.fn<ApiProvider['callApi']>() }],
        prompts: [toPrompt('{{task}}')],
        defaultTest: inherited ? checks : undefined,
        tests: [inherited ? test : { ...test, ...checks }],
      };
      vi.spyOn(transforms, 'transform').mockRejectedValueOnce(new Error('PRIVATE_SETUP'));
      await expect(evaluate(suite, new Eval({}), {})).rejects.toThrow(
        /^Private suite setup failed\.$/,
      );
    },
  );

  it('includes unstarted timeout rows in copied private prompt metrics', async () => {
    const started = createDeferred<void>();
    const provider: ApiProvider = {
      id: () => 'slow-provider',
      callApi: vi.fn<ApiProvider['callApi']>((_, _context, options) => {
        started.resolve();
        return new Promise<never>((_resolve, reject) => {
          options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }),
    };
    const metadata = { privatePrompts: true };
    const suite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('private fixture')],
      tests: [{ metadata }, { metadata }],
    };
    const record = new Eval({ metadata });
    useEvaluationTimers();
    const evaluation = evaluate(suite, record, { maxEvalTimeMs: 100, maxConcurrency: 1 });
    await started.promise;
    await vi.advanceTimersByTimeAsync(100);
    await evaluation;
    expect(provider.callApi).toHaveBeenCalledOnce();
    expect(await record.getResults()).toHaveLength(2);
    expect(record.getStats().errors).toBe(2);
    expect(JSON.stringify(record.getPrompts())).not.toContain('private fixture');
  });
});
