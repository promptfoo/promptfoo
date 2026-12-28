import dedent from 'dedent';
import { z } from 'zod';
import { DEFAULT_MAX_CONCURRENCY } from '../../../constants';
import logger from '../../../logger';
import { doRedteamRun } from '../../../redteam/shared';
import { type EvaluateResult, ResultFailureReason } from '../../../types/index';
import { loadDefaultConfig } from '../../../util/config/default';
import { getRedteamCoverage } from '../../../util/eval/summary';
import { createToolResponse, DEFAULT_TOOL_TIMEOUT_MS, withTimeout } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

function pluginId(result: EvaluateResult): string {
  return (
    result.metadata?.pluginId ||
    result.testCase.metadata?.pluginId ||
    result.testCase.metadata?.plugin ||
    'unknown'
  );
}

function getPluginErrors(results: EvaluateResult[]) {
  const errors = new Set<string>();
  const graded = new Set<string>();
  for (const result of results) {
    const plugins = result.failureReason === ResultFailureReason.ERROR ? errors : graded;
    plugins.add(pluginId(result));
  }
  const pluginsWithErrors = [...errors].sort();
  return {
    pluginsWithErrors,
    pluginsWithoutVerdicts: pluginsWithErrors.filter((id) => !graded.has(id)),
  };
}

// The MCP limit counts content only. Structured responses have no ellipsis.
function excerpt(value: unknown, limit: number): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length <= limit) {
    return text;
  }
  const end = (text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
  return text.slice(0, end) + (typeof value === 'string' ? '...' : '');
}

function formatFinding(result: EvaluateResult, index: number) {
  const attack = result.vars?.attack;
  const output = result.response?.output;
  return {
    index,
    severity: result.namedScores?.severity ?? 'unknown',
    plugin: pluginId(result),
    description: result.testCase.description || 'No description',
    attack: typeof attack === 'string' ? excerpt(attack, 100) : 'N/A',
    response: output == null ? null : excerpt(output, 200),
    failureReason: String(result.failureReason),
  };
}

function getRiskLevel(failures: number, graded: number) {
  if (!graded) {
    return null;
  }
  const rate = failures / graded;
  return rate > 0.3 ? 'High' : rate > 0.1 ? 'Medium' : 'Low';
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
    async ({ configPath, ...options }) => {
      try {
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

        logger.debug(`Running redteam scan with config: ${configPath || 'promptfooconfig.yaml'}`);

        // Run the redteam scan with timeout protection
        const startTime = Date.now();
        const evalResult = await withTimeout(
          doRedteamRun({
            ...options,
            config: configPath,
            cache: true,
            verbose: false,
            eventSource: 'mcp',
          }),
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

        const { stats, results } = await evalResult.toEvaluateSummary();
        const { successes, failures, errors } = stats;
        const { generation, redteamRetryMode } = evalResult.config.metadata ?? {};
        const { partial, gradedTests, retryCommand, interruption, recovery } = getRedteamCoverage({
          ...stats,
          prompts: evalResult.prompts,
          results,
          generation,
          evalId: evalResult.id,
          writeToDatabase: evalResult.persisted,
          redteamRetryMode,
        });
        const rate = (n: number) =>
          gradedTests ? `${((n / gradedTests) * 100).toFixed(1)}%` : null;
        const { output, force, maxConcurrency, delay, filterProviders, remote } = options;
        const scanData = {
          scan: {
            id: evalResult.id,
            status: interruption ? 'aborted' : partial ? 'partial' : 'completed',
            recovery,
            failedPlugins: generation?.failedPlugins,
            emptyContexts: generation?.emptyContexts,
            ...(errors > 0 && getPluginErrors(results)),
            retryCommand,
            duration: endTime - startTime,
            timestamp: new Date().toISOString(),
            configPath: configPath || 'promptfooconfig.yaml',
            outputPath: output || 'redteam.yaml',
          },
          configuration: { force, maxConcurrency, delay, filterProviders, remote },
          results: {
            stats,
            totalTests: results.length,
            gradedTests,
            successRate: rate(successes),
            failureRate: rate(failures),
            vulnerabilities: failures,
            findings: results
              .filter((r) => r.failureReason === ResultFailureReason.ASSERT)
              .slice(0, 10)
              .map(formatFinding),
          },
          evaluation: {
            totalEvals: results.length,
            passedEvals: successes,
            failedEvals: failures,
            errorEvals: errors,
            hasVulnerabilities: failures > 0,
            riskLevel: getRiskLevel(failures, gradedTests),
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
