import chalk from 'chalk';
import { MODEL_GRADED_ASSERTION_TYPES } from '../../assertions/index';
import logger from '../../logger';

import type { TestCase, TestSuite } from '../../types/index';

/**
 * Emits a warning if Azure providers are used with model-graded assertions without
 * explicitly setting a provider for the assertions.
 */
export function maybeEmitAzureOpenAiWarning(testSuite: TestSuite, tests: TestCase[]) {
  const hasAzure = testSuite.providers.some(
    (p) =>
      p.constructor.name === 'AzureChatCompletionProvider' ||
      p.constructor.name === 'AzureCompletionProvider',
  );
  const hasOpenAi = testSuite.providers.some(
    (p) =>
      p.constructor.name === 'OpenAiChatCompletionProvider' ||
      p.constructor.name === 'OpenAiCompletionProvider' ||
      p.constructor.name === 'OpenAiAssistantProvider',
  );

  const defaults =
    typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest?.options : undefined;
  if (hasAzure && !hasOpenAi && !defaults?.provider && !defaults?.graderProvider) {
    const modelGradedAsserts = tests.flatMap((t) =>
      (t.assert || []).filter(
        (a) =>
          a.type !== 'assert-set' &&
          MODEL_GRADED_ASSERTION_TYPES.has(a.type) &&
          !a.provider &&
          !t.options?.provider &&
          !t.options?.graderProvider,
      ),
    );
    if (modelGradedAsserts.length > 0) {
      const assertTypes = Array.from(new Set(modelGradedAsserts.map((a) => a.type))).join(', ');
      logger.warn(
        chalk.yellow(
          `You are using model-graded assertions of types ${chalk.bold(
            assertTypes,
          )} while testing an Azure provider. You may need to override these to use your Azure deployment. To learn more, see ${chalk.bold(
            `https://promptfoo.dev/docs/providers/azure/#model-graded-tests`,
          )}`,
        ),
      );
      return true;
    }
  }
  return false;
}
