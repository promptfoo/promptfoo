import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, beforeEach, describe, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import * as hooks from '../../src/evaluatorHelpers';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import * as pacing from '../../src/scheduler/cancellation';
import * as time from '../../src/util/time';

import type { Prompt, TestSuite } from '../../src/types/index';
import type { InternalEvaluateOptions } from '../../src/types/internal';

export async function evaluateSuite(suite: TestSuite, options: InternalEvaluateOptions = {}) {
  const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
  return evaluate(suite, record, options);
}

export function toPrompt(text: string): Prompt {
  return { raw: text, label: text };
}
export function useEvaluationTimers() {
  // Cancellation unwinds provider promises through setImmediate; keep that real
  // while controlling the evaluation deadlines and target delays.
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

export function recordPacing() {
  const wait = pacing.sleepWithAbort;
  return vi.spyOn(pacing, 'sleepWithAbort').mockImplementation(async (ms, signal) => {
    if (vi.isFakeTimers()) {
      return wait(ms, signal);
    }
    signal?.throwIfAborted();
    await time.sleep(ms);
  });
}

export function describeEvaluator(name: string, define: () => void) {
  describe(name, () => {
    beforeAll(async () => {
      await runDbMigrations();
    });
    beforeEach(() => {
      vi.spyOn(time, 'sleep').mockResolvedValue(undefined);
      vi.spyOn(hooks, 'runExtensionHook').mockImplementation(
        async (_extensions, _name, context) => context,
      );
    });
    afterEach(() => {
      cliState.resume = false;
      cliState.retryMode = false;
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    define();
  });
}
