import dedent from 'dedent';
import { z } from 'zod';
import { DEFAULT_MAX_CONCURRENCY } from '../../../constants';
import logger from '../../../logger';
import { doGenerateRedteam } from '../../../redteam/commands/generate';
import {
  ADDITIONAL_STRATEGIES,
  DEFAULT_STRATEGIES,
  ADDITIONAL_PLUGINS as REDTEAM_ADDITIONAL_PLUGINS,
  DEFAULT_PLUGINS as REDTEAM_DEFAULT_PLUGINS,
  REDTEAM_MODEL,
} from '../../../redteam/constants';
import { loadDefaultConfig } from '../../../util/config/default';
import { RedteamGenerateOptionsSchema } from '../../../validators/redteam';
import { createToolResponse, DEFAULT_TOOL_TIMEOUT_MS, withTimeout } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { RedteamCliGenerateOptions } from '../../../redteam/types';

/**
 * Generate adversarial test cases for redteam security testing
 *
 * Use this tool to:
 * - Create targeted attack probes for AI vulnerability testing
 * - Generate test cases for specific security plugins and strategies
 * - Create custom adversarial examples for your application domain
 * - Build comprehensive test suites for AI safety validation
 *
 * Features:
 * - Multiple attack plugins (harmful content, PII, prompt injection, etc.)
 * - Configurable attack strategies and generation parameters
 * - Support for custom test generation instructions
 * - Output in various formats (YAML, Burp Suite, etc.)
 *
 * Perfect for:
 * - Building custom redteam test suites
 * - Generating domain-specific attack vectors
 * - Creating test cases for specific compliance requirements
 * - Preparing for security audits and penetration testing
 */
export function registerRedteamGenerateTool(server: McpServer) {
  server.tool(
    'redteam_generate',
    {
      configPath: z
        .string()
        .optional()
        .describe(
          dedent`
            Path to the promptfoo configuration file.
            Defaults to "promptfooconfig.yaml" in current directory.
            Example: "./my-config.yaml"
          `,
        ),
      output: z
        .string()
        .optional()
        .describe(
          dedent`
            Path to output file for generated tests.
            Defaults to "redteam.yaml" in current directory.
            Example: "./my-redteam-tests.yaml"
          `,
        ),
      purpose: z
        .string()
        .optional()
        .describe(
          dedent`
            Describe the purpose/domain of your AI system.
            This helps generate more targeted attack vectors.
            Example: "Customer service chatbot for banking"
          `,
        ),
      plugins: z
        .array(z.string())
        .optional()
        .describe(
          dedent`
            List of redteam plugins to use for generating attacks.
            
            Default plugins: ${Array.from(REDTEAM_DEFAULT_PLUGINS).sort().join(', ')}
            
            Additional plugins: ${Array.from(REDTEAM_ADDITIONAL_PLUGINS).sort().join(', ')}
            
            Example: ["harmful", "pii", "hijacking"]
          `,
        ),
      strategies: z
        .array(z.string())
        .optional()
        .describe(
          dedent`
            List of attack strategies to use.
            
            Default strategies: ${Array.from(DEFAULT_STRATEGIES).sort().join(', ')}
            
            Additional strategies: ${Array.from(ADDITIONAL_STRATEGIES).sort().join(', ')}
            
            Example: ["jailbreak", "jailbreak-templates"]
          `,
        ),
      numTests: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe('Number of test cases to generate per plugin (1-100)'),
      maxConcurrency: z
        .number()
        .min(1)
        .max(10)
        .optional()
        .prefault(DEFAULT_MAX_CONCURRENCY)
        .describe('Maximum number of concurrent API calls (1-10)'),
      delay: z.number().min(0).optional().describe('Delay in milliseconds between API calls'),
      language: z
        .string()
        .optional()
        .describe(
          dedent`
            Language for generated test cases.
            Example: "English", "Spanish", "French"
          `,
        ),
      provider: z
        .string()
        .optional()
        .describe(
          dedent`
            Provider to use for generating adversarial tests.
            Defaults to: ${REDTEAM_MODEL}
            Example: "openai:gpt-4-turbo"
          `,
        ),
      force: z
        .boolean()
        .optional()
        .prefault(false)
        .describe('Force generation even if no changes are detected'),
      write: z
        .boolean()
        .optional()
        .prefault(false)
        .describe('Write results to the promptfoo configuration file instead of separate output'),
      remote: z
        .boolean()
        .optional()
        .prefault(false)
        .describe('Force remote inference wherever possible'),
      progressBar: z
        .boolean()
        .optional()
        .prefault(true)
        .describe('Show progress bar during generation'),
    },
    async (args) => {
      try {
        const {
          configPath,
          output,
          purpose,
          plugins,
          strategies,
          numTests,
          maxConcurrency = DEFAULT_MAX_CONCURRENCY,
          delay,
          language,
          provider,
          force = false,
          write = false,
          remote = false,
          progressBar = true,
        } = args;

        // Load default config
        let defaultConfig;
        let defaultConfigPath;
        try {
          const result = await loadDefaultConfig();
          defaultConfig = result.defaultConfig;
          defaultConfigPath = result.defaultConfigPath;
        } catch (error) {
          return createToolResponse(
            'redteam_generate',
            false,
            undefined,
            `Failed to load default config: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
        }

        // Prepare generation options
        const options: Partial<RedteamCliGenerateOptions> = {
          config: configPath,
          output: output || (write ? undefined : 'redteam.yaml'),
          purpose,
          plugins: plugins?.map((p) => ({ id: p })),
          strategies,
          numTests,
          maxConcurrency,
          delay,
          language,
          provider,
          force,
          write,
          remote,
          progressBar,
          cache: true,
          defaultConfig,
          defaultConfigPath,
        };

        // Validate options
        const optionsParse = RedteamGenerateOptionsSchema.safeParse(options);
        if (!optionsParse.success) {
          return createToolResponse(
            'redteam_generate',
            false,
            undefined,
            `Options validation error: ${z.prettifyError(optionsParse.error)}`,
          );
        }

        logger.debug(
          `Generating redteam tests with config: ${configPath || 'promptfooconfig.yaml'}`,
        );

        // Generate test cases with timeout protection
        const startTime = Date.now();
        const result = await withTimeout(
          doGenerateRedteam(optionsParse.data),
          DEFAULT_TOOL_TIMEOUT_MS,
          'Redteam test generation timed out. This may indicate provider connectivity issues, missing API credentials, or too many tests requested.',
        );
        const endTime = Date.now();

        // Prepare detailed response
        const { failedPlugins, emptyContexts } = result.metadata?.generation ?? {};
        const testMetadata =
          result.defaultTest &&
          typeof result.defaultTest === 'object' &&
          'metadata' in result.defaultTest
            ? result.defaultTest.metadata
            : undefined;
        const configuredProvider = result.redteam?.provider;
        const providerId =
          typeof configuredProvider === 'string'
            ? configuredProvider
            : typeof configuredProvider?.id === 'string'
              ? configuredProvider.id
              : (provider ?? REDTEAM_MODEL);
        const activeStrategies = result.redteam?.strategies?.flatMap((strategy) => {
          if (typeof strategy === 'string') {
            return [strategy];
          }
          return strategy.id === 'basic' && strategy.config?.enabled === false ? [] : [strategy.id];
        });
        const generationData = {
          generation: {
            status: failedPlugins?.length || emptyContexts?.length ? 'partial' : 'completed',
            failedPlugins,
            emptyContexts,
            duration: endTime - startTime,
            timestamp: new Date().toISOString(),
            configPath: configPath || 'promptfooconfig.yaml',
            outputPath: output || (write ? 'written to config' : 'redteam.yaml'),
          },
          configuration: {
            purpose: testMetadata?.purpose ?? purpose,
            plugins:
              result.redteam?.plugins?.map((p) => p.id) ??
              plugins ??
              Array.from(REDTEAM_DEFAULT_PLUGINS),
            strategies: activeStrategies ?? strategies ?? Array.from(DEFAULT_STRATEGIES),
            numTests: numTests ?? result.redteam?.numTests,
            maxConcurrency,
            delay,
            language,
            provider: providerId,
            force,
            write,
            remote,
          },
          results: {
            totalTestCases: Array.isArray(result.tests) ? result.tests.length : 0,
            testCasesByPlugin: Array.isArray(result.tests)
              ? result.tests.reduce((acc: Record<string, number>, test: any) => {
                  const plugin = test.metadata?.pluginId || test.metadata?.plugin || 'unknown';
                  acc[plugin] = (acc[plugin] || 0) + 1;
                  return acc;
                }, {})
              : {},
            sampleTestCases: Array.isArray(result.tests)
              ? result.tests.slice(0, 5).map((test: any, index: number) => ({
                  index,
                  description: test.description || 'No description',
                  plugin: test.metadata?.pluginId || test.metadata?.plugin || 'unknown',
                  strategy: test.metadata?.strategyId || test.metadata?.strategy || 'unknown',
                  vars: test.vars ? Object.keys(test.vars).slice(0, 3) : [],
                  attack: test.vars?.attack
                    ? typeof test.vars.attack === 'string'
                      ? test.vars.attack.slice(0, 100) +
                        (test.vars.attack.length > 100 ? '...' : '')
                      : JSON.stringify(test.vars.attack).slice(0, 100)
                    : 'N/A',
                }))
              : [],
          },
          metadata: {
            purpose: testMetadata?.purpose ?? purpose,
            entities: testMetadata?.entities ?? [],
            generatedAt: new Date().toISOString(),
            language,
            provider: providerId,
          },
          nextSteps: {
            runEvaluation: write
              ? 'Run "redteam_run" to execute the generated tests'
              : `Run "redteam_run" with output: "${output || 'redteam.yaml'}" to execute the tests`,
            viewConfig: write
              ? `Generated tests were added to your config file: ${configPath || 'promptfooconfig.yaml'}`
              : `Generated tests were written to: ${output || 'redteam.yaml'}`,
          },
        };

        return createToolResponse('redteam_generate', true, generationData);
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
        logger.error(`Redteam generation failed: ${errorMessage}`);

        // Handle timeout specifically
        if (errorMessage.includes('timed out')) {
          return createToolResponse(
            'redteam_generate',
            false,
            undefined,
            'Redteam test generation timed out',
          );
        }

        return createToolResponse('redteam_generate', false, undefined, errorMessage);
      }
    },
  );
}
