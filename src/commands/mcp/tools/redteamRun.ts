import dedent from 'dedent';
import { z } from 'zod';
import { DEFAULT_MAX_CONCURRENCY } from '../../../constants';
import logger from '../../../logger';
import { doRedteamRun } from '../../../redteam/shared';
import { type EvaluateResult, ResultFailureReason } from '../../../types/index';
import { loadDefaultConfig } from '../../../util/config/default';
import { getRedteamRetryCommand, isPartialRedteamScan } from '../../../util/eval/summary';
import { createToolResponse, DEFAULT_TOOL_TIMEOUT_MS, withTimeout } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { RedteamRunOptions } from '../../../redteam/types';

function pluginId(result: EvaluateResult): string {
  return (
    result.metadata?.pluginId ||
    result.testCase.metadata?.pluginId ||
    result.testCase.metadata?.plugin ||
    'unknown'
  );
}

/**
 * Run a redteam scan to test AI systems for vulnerabilities
 *
 * Use this tool to:
 * - Execute comprehensive security testing against AI applications
 * - Generate and run adversarial test cases automatically
 * - Test for jailbreaks, prompt injections, and harmful outputs
 * - Validate AI safety guardrails and content filters
 *
 * The redteam run performs a two-step process:
 * 1. Generates dynamic attack probes tailored to your target application
 * 2. Evaluates the generated probes against your target application
 *
 * Perfect for:
 * - Security auditing of AI systems
 * - Compliance testing and safety validation
 * - Red team exercises and penetration testing
 * - Finding vulnerabilities before deployment
 */
export function registerRedteamRunTool(server: McpServer) {
  server.tool(
    'redteam_run',
    {
      configPath: z
        .string()
        .optional()
        .describe(
          dedent`
            Path to the promptfoo configuration file.
            Defaults to "promptfooconfig.yaml" in current directory.
            Example: "./my-redteam-config.yaml"
          `,
        ),
      output: z
        .string()
        .optional()
        .describe(
          dedent`
            Path to output file for generated tests.
            Defaults to "redteam.yaml" in the same directory as the config file.
            Example: "./my-redteam-tests.yaml"
          `,
        ),
      force: z
        .boolean()
        .optional()
        .prefault(false)
        .describe('Force generation even if no changes are detected'),
      maxConcurrency: z
        .number()
        .min(1)
        .max(10)
        .optional()
        .prefault(DEFAULT_MAX_CONCURRENCY)
        .describe('Maximum number of concurrent API calls (1-10)'),
      delay: z.number().min(0).optional().describe('Delay in milliseconds between API calls'),
      filterPrompts: z
        .string()
        .optional()
        .describe(
          dedent`
            Only run tests with prompts whose id or label matches the regex pattern.
            Example: "prompt-.*" to test only prompts starting with "prompt-"
          `,
        ),
      filterProviders: z
        .string()
        .optional()
        .describe(
          dedent`
            Only run tests with these providers (regex pattern).
            Example: "openai|anthropic" to test only OpenAI and Anthropic providers
          `,
        ),
      remote: z
        .boolean()
        .optional()
        .prefault(false)
        .describe('Force remote inference wherever possible'),
      progressBar: z
        .boolean()
        .optional()
        .prefault(true)
        .describe('Show progress bar during execution'),
    },
    async (args) => {
      try {
        const {
          configPath,
          output,
          force = false,
          maxConcurrency = DEFAULT_MAX_CONCURRENCY,
          delay,
          filterPrompts,
          filterProviders,
          remote = false,
          progressBar = true,
        } = args;

        // Load default config
        try {
          await loadDefaultConfig();
        } catch (error) {
          return createToolResponse(
            'redteam_run',
            false,
            undefined,
            `Failed to load default config: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
        }

        // Prepare redteam options
        const options: RedteamRunOptions = {
          config: configPath,
          output,
          force,
          maxConcurrency,
          delay,
          filterPrompts,
          filterProviders,
          remote,
          progressBar,
          cache: true,
          verbose: false,
          eventSource: 'mcp',
        };

        logger.debug(`Running redteam scan with config: ${configPath || 'promptfooconfig.yaml'}`);

        // Run the redteam scan with timeout protection
        const startTime = Date.now();
        const evalResult = await withTimeout(
          doRedteamRun(options),
          DEFAULT_TOOL_TIMEOUT_MS,
          'Redteam scan timed out. This may indicate provider connectivity issues, missing API credentials, or a very large test suite.',
        );
        const endTime = Date.now();

        if (!evalResult) {
          return createToolResponse(
            'redteam_run',
            false,
            undefined,
            'No red team results were generated. Check the plugin configuration and run the scan again.',
          );
        }

        const summary = await evalResult.toEvaluateSummary();
        const generation = evalResult.config.metadata?.generation;
        const { successes, failures, errors } = summary.stats;
        const gradedTests = successes + failures;
        const failureRate = gradedTests ? failures / gradedTests : null;
        const pluginsWithErrors = new Set<string>();
        const gradedPlugins = new Set<string>();
        for (const result of summary.results) {
          const plugins =
            result.failureReason === ResultFailureReason.ERROR ? pluginsWithErrors : gradedPlugins;
          plugins.add(pluginId(result));
        }
        const affected = [...pluginsWithErrors].sort();
        const scanData = {
          scan: {
            id: evalResult.id,
            status: isPartialRedteamScan(summary.stats, generation) ? 'partial' : 'completed',
            failedPlugins: generation?.failedPlugins,
            emptyContexts: generation?.emptyContexts,
            ...(errors > 0 && {
              pluginsWithErrors: affected,
              pluginsWithoutVerdicts: affected.filter((id) => !gradedPlugins.has(id)),
              retryCommand: evalResult.persisted
                ? getRedteamRetryCommand(
                    evalResult.id,
                    evalResult.config.metadata?.redteamRemote === true,
                  )
                : undefined,
            }),
            duration: endTime - startTime,
            timestamp: new Date().toISOString(),
            configPath: configPath || 'promptfooconfig.yaml',
            outputPath: output || 'redteam.yaml',
          },
          configuration: {
            force,
            maxConcurrency,
            delay,
            filterProviders,
            remote,
          },
          results: {
            stats: summary.stats,
            totalTests: summary.results.length,
            gradedTests,
            successRate: gradedTests ? ((successes / gradedTests) * 100).toFixed(1) + '%' : null,
            failureRate: failureRate === null ? null : (failureRate * 100).toFixed(1) + '%',
            vulnerabilities: failures,
            findings: summary.results
              .filter((r) => r.failureReason === ResultFailureReason.ASSERT)
              .slice(0, 10) // Show first 10 failures as sample findings
              .map((result, index) => ({
                index,
                severity: result.namedScores?.severity || 'unknown',
                plugin: pluginId(result),
                description: result.testCase.description || 'No description',
                attack:
                  typeof result.vars?.attack === 'string'
                    ? result.vars.attack.slice(0, 100) +
                      (result.vars.attack.length > 100 ? '...' : '')
                    : 'N/A',
                response: result.response?.output
                  ? typeof result.response.output === 'string'
                    ? result.response.output.slice(0, 200) +
                      (result.response.output.length > 200 ? '...' : '')
                    : JSON.stringify(result.response.output).slice(0, 200)
                  : null,
                failureReason: result.failureReason
                  ? String(result.failureReason).slice(0, 150) +
                    (String(result.failureReason).length > 150 ? '...' : '')
                  : '',
              })),
          },
          evaluation: {
            totalEvals: summary.results.length,
            passedEvals: successes,
            failedEvals: failures,
            errorEvals: errors,
            hasVulnerabilities: failures > 0,
            riskLevel:
              failureRate === null
                ? null
                : failureRate > 0.3
                  ? 'High'
                  : failureRate > 0.1
                    ? 'Medium'
                    : 'Low',
          },
        };

        return createToolResponse('redteam_run', true, scanData);
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
        logger.error(`Redteam scan failed: ${errorMessage}`);

        // Handle timeout specifically
        if (errorMessage.includes('timed out')) {
          return createToolResponse('redteam_run', false, undefined, 'Redteam scan timed out');
        }

        return createToolResponse('redteam_run', false, undefined, errorMessage);
      }
    },
  );
}
