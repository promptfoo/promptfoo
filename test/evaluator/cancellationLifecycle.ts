import { afterEach, beforeAll, beforeEach, describe, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { __resetPromptConversationCacheForTests } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';

// Cancellation suites exercise real evaluator persistence and resume behavior.
// Only lifecycle isolation is shared; provider and hook seams stay in each suite.
export function describeCancellationEvaluator(name: string, defineTests: () => void) {
  describe(name, () => {
    beforeAll(() => runDbMigrations());

    beforeEach(() => {
      vi.useRealTimers();
      vi.clearAllMocks();
      __resetPromptConversationCacheForTests();
      cliState.resume = false;
      cliState.retryMode = false;
      cliState.basePath = '';
      cliState.webUI = false;
    });

    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      cliState.resume = false;
      cliState.retryMode = false;
      cliState.basePath = '';
      cliState.webUI = false;
      await clearCache();
    });

    defineTests();
  });
}
