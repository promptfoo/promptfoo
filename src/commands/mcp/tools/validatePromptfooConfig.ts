import dedent from 'dedent';
import { z } from 'zod';
import { TestSuiteSchema, UnifiedConfigSchema } from '../../../types/index';
import { loadDefaultConfig } from '../../../util/config/default';
import { ConfigResolutionError, resolveConfigs } from '../../../util/config/load';
import { toolError, toolSuccess } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { TestCase, UnifiedConfig } from '../../../types/index';

/**
 * Tool to validate promptfoo configuration files
 */
export function registerValidatePromptfooConfigTool(server: McpServer) {
  server.tool(
    'validate_promptfoo_config',
    {
      configPaths: z
        .array(z.string().min(1, 'Config path cannot be empty'))
        .optional()
        .describe(
          dedent`
            Paths to configuration files to validate.
            Examples: ["promptfooconfig.yaml"], ["config/eval.yaml", "config/prompts.yaml"].
            Defaults to "promptfooconfig.yaml" in current directory.
          `,
        ),
    },
    async (args) => {
      const { configPaths } = args;

      try {
        // Load default configuration
        let defaultConfig;
        try {
          const result = await loadDefaultConfig();
          defaultConfig = result.defaultConfig;
        } catch {
          return toolError(
            'validate_promptfoo_config',
            'Failed to load default configuration. Ensure promptfoo is properly installed.',
          );
        }

        // Use the same logic as the validate command
        const configPathsArray =
          configPaths || (process.cwd() ? ['promptfooconfig.yaml'] : undefined);

        const { config, testSuite } = await resolveConfigs(
          { config: configPathsArray },
          defaultConfig,
        );

        const configParse = UnifiedConfigSchema.safeParse(config);
        const suiteParse = TestSuiteSchema.safeParse(testSuite);
        if (!configParse.success) {
          return toolError('validate_promptfoo_config', 'Configuration validation failed');
        }

        // A valid configuration still returns its analysis when the resolved suite is invalid.
        const { warnings, ...summary } = analyzeConfiguration(config);
        return toolSuccess('validate_promptfoo_config', {
          isValid: suiteParse.success,
          errors: suiteParse.success
            ? []
            : ['Test suite validation error: ' + z.prettifyError(suiteParse.error)],
          warnings,
          config,
          testSuite: suiteParse.success ? testSuite : undefined,
          summary: { ...summary, configFiles: configPathsArray },
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('ENOENT')) {
          return toolError(
            'validate_promptfoo_config',
            'Configuration file not found. Check the file path or create a new config.',
          );
        }

        const errorMessage =
          error instanceof ConfigResolutionError
            ? error.cliMessage
            : error instanceof Error
              ? error.message
              : 'Unknown error occurred';
        return toolError(
          'validate_promptfoo_config',
          `Failed to validate configuration: ${errorMessage}`,
        );
      }
    },
  );
}

function analyzeConfiguration(config: Partial<UnifiedConfig>) {
  const warnings: string[] = [];

  const promptCount = Array.isArray(config.prompts)
    ? config.prompts.length
    : config.prompts
      ? 1
      : 0;
  const providerCount = Array.isArray(config.providers)
    ? config.providers.length
    : config.providers
      ? 1
      : 0;
  const testCount = Array.isArray(config.tests) ? config.tests.length : config.tests ? 1 : 0;

  if (promptCount === 0) {
    warnings.push('No prompts defined - add prompts to evaluate model responses');
  }

  if (providerCount === 0) {
    warnings.push('No providers defined - add providers like "openai:gpt-4" to run evals');
  }

  if (testCount === 0) {
    warnings.push('No test cases defined - add test cases to validate model behavior');
  }

  const hasAssertions: boolean = Boolean(
    config.tests &&
      Array.isArray(config.tests) &&
      config.tests.some((test): test is TestCase => {
        return (
          typeof test === 'object' &&
          test !== null &&
          'assert' in test &&
          Array.isArray(test.assert) &&
          test.assert.length > 0
        );
      }),
  );

  if (testCount > 0 && !hasAssertions) {
    warnings.push('No assertions defined in test cases - add assertions to validate outputs');
  }

  const totalEvaluations = promptCount * providerCount * testCount;

  if (promptCount > 0 && providerCount > 0 && testCount > 0) {
    warnings.push(
      `Configuration ready: ${promptCount} prompts × ${providerCount} providers × ${testCount} tests = ${totalEvaluations} total evals`,
    );
  }

  return {
    warnings,
    promptCount,
    providerCount,
    testCount,
    totalEvaluations,
    hasAssertions,
  };
}
