import dedent from 'dedent';
import { z } from 'zod';
import logger from '../../../logger';
import { doEval } from '../../../node/doEval';
import { loadDefaultConfig } from '../../../util/config/default';
import { filterPrompts } from '../../../util/eval/filterPrompts';
import { filterProviders } from '../../../util/eval/filterProviders';
import { escapeRegExp } from '../../../util/text';
import { formatEvaluationResults, formatPromptsSummary } from '../lib/resultFormatter';
import { toolError, toolSuccess } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { TestSuite, UnifiedConfig } from '../../../types/index';

const testIndices = z.union([
  z.int(),
  z.array(z.int()).min(1),
  z.object({
    start: z.int().describe('Start index (inclusive)'),
    end: z.int().describe('End index (exclusive)'),
  }),
]);
const textFilter = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

function selectIndices<T>(items: T[], indices: z.infer<typeof testIndices>, name: string) {
  const available = `Available indices: 0-${items.length - 1}`;
  if (typeof indices === 'number' || Array.isArray(indices)) {
    const list = Array.isArray(indices) ? indices : [indices];
    const invalid = list.filter((i) => i < 0 || i >= items.length);
    if (invalid.length) {
      throw new Error(`Invalid ${name} indices: ${invalid.join(', ')}. ${available}`);
    }
    return list.map((i) => items[i]);
  }
  const { start, end } = indices;
  if (start < 0 || start >= end || end > items.length) {
    throw new Error(`Invalid range: start=${start}, end=${end}. ${available}`);
  }
  return items.slice(start, end);
}

function selectSuite(
  suite: TestSuite,
  config: Partial<UnifiedConfig>,
  filters: {
    testCaseIndices?: z.infer<typeof testIndices>;
    promptFilter?: string | string[];
    providerFilter?: string | string[];
  },
) {
  const { testCaseIndices, promptFilter, providerFilter } = filters;
  const { tests = [], prompts, providers } = suite;
  if (testCaseIndices === undefined && !promptFilter && !providerFilter) {
    return { testCases: { total: tests.length, filters } };
  }

  if (testCaseIndices !== undefined) {
    if (suite.scenarios?.length) {
      throw new Error('testCaseIndices cannot select tests from scenarios.');
    }
    suite.tests = selectIndices(tests, testCaseIndices, 'test case');
    // resolveConfigs builds both arrays in source order. Replay needs the same
    // order without serializing runtime providers or rendered credentials.
    if (Array.isArray(config.tests)) {
      config.tests = selectIndices(config.tests, testCaseIndices, 'test case');
    }
  }
  if (promptFilter) {
    const patterns = Array.isArray(promptFilter) ? promptFilter : [promptFilter];
    const indices = patterns.filter((f) => /^\d+$/.test(f)).map(Number);
    if (indices.length && indices.length !== patterns.length) {
      throw new Error('Cannot mix numeric indices and regex patterns in promptFilter.');
    }
    suite.prompts = indices.length
      ? selectIndices(prompts, indices, 'prompt')
      : filterPrompts(prompts, patterns.join('|'));
    if (!suite.prompts.length) {
      throw new Error(`No prompts found after applying filter: ${patterns.join(', ')}`);
    }
  }
  if (providerFilter) {
    const names = Array.isArray(providerFilter) ? providerFilter : [providerFilter];
    suite.providers = filterProviders(
      providers,
      new RegExp(names.map(escapeRegExp).join('|'), 'i'),
    );
    if (!suite.providers.length) {
      throw new Error(
        `No providers matched filter: ${names.join(', ')}. Available providers: ${providers.map((p) => p.id()).join(', ')}`,
      );
    }
  }
  return {
    testCases: { total: tests.length, filtered: suite.tests?.length ?? 0, filters },
    prompts: {
      total: prompts.length,
      filtered: suite.prompts.length,
      labels: suite.prompts.map(
        (p) => p.label || p.raw.slice(0, 50) + (p.raw.length > 50 ? '...' : ''),
      ),
    },
    providers: {
      total: providers.length,
      filtered: suite.providers.length,
      ids: suite.providers.map((p) => p.id()),
    },
  };
}

export function registerRunEvaluationTool(server: McpServer) {
  server.tool(
    'run_evaluation',
    {
      configPath: z
        .string()
        .optional()
        .describe(
          dedent`
            Path to the promptfoo configuration file.
            Defaults to the promptfooconfig file in the current directory.
            Example: "./my-config.yaml"
          `,
        ),
      testCaseIndices: testIndices.optional().describe(
        dedent`
            Select top-level test cases (not supported with scenarios):
            - Single zero-based index: 0
            - Multiple indices: [0, 2, 5]
            - Range with inclusive start and exclusive end: {"start": 0, "end": 3}
            If not specified, runs all test cases.
          `,
      ),
      promptFilter: textFilter.optional().describe(
        dedent`
            Filter prompts by id/label (regex match) or index (numeric strings).
            Examples: "my-prompt", "prompt.*", ["morning", "evening"], "0", ["0", "2"]
          `,
      ),
      providerFilter: textFilter.optional().describe(
        dedent`
            Match a literal substring of a provider ID or label, ignoring case.
            Examples: "openai:gpt-5.6", ["openai:gpt-5.6", "anthropic:claude-sonnet-5"]
          `,
      ),
      maxConcurrency: z
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe('Maximum concurrent evals (1-20, default: 4)'),
      timeoutMs: z
        .int()
        .min(1000)
        .max(300000)
        .optional()
        .describe('Timeout per eval in milliseconds (1s-5min, default: 30s)'),
      repeat: z
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe('Number of times to repeat the evaluation (1-10)'),
      delay: z.int().min(0).optional().describe('Delay in milliseconds between API calls'),
      cache: z.boolean().optional().prefault(true).describe('Enable caching of results'),
      write: z.boolean().optional().prefault(false).describe('Write results to database'),
      share: z.boolean().optional().prefault(false).describe('Create shareable URL for results'),
      resultLimit: z
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Maximum number of results to return (1-100, default: 20)'),
      resultOffset: z
        .int()
        .min(0)
        .optional()
        .describe('Number of results to skip for pagination (default: 0)'),
    },
    async (args) => {
      try {
        const {
          configPath,
          testCaseIndices,
          promptFilter,
          providerFilter,
          maxConcurrency = 4,
          timeoutMs = 30000,
          repeat = 1,
          delay,
          cache = true,
          write = false,
          share = false,
          resultLimit = 20,
          resultOffset = 0,
        } = args;

        const { defaultConfig, defaultConfigPath } = configPath
          ? { defaultConfig: {}, defaultConfigPath: undefined }
          : await loadDefaultConfig();
        const path = configPath || defaultConfigPath || 'promptfooconfig.yaml';
        const options = { maxConcurrency, repeat, delay, cache, write, share };
        let selection: ReturnType<typeof selectSuite> | undefined;

        const startTime = Date.now();
        const evalResult = await doEval(
          { config: [path], ...options },
          defaultConfig,
          defaultConfigPath,
          {
            eventSource: 'mcp',
            timeoutMs,
            showProgressBar: false,
            selectSuite: (suite, config) => {
              selection = selectSuite(suite, config, {
                testCaseIndices,
                promptFilter,
                providerFilter,
              });
            },
          },
        );

        const duration = Date.now() - startTime;
        const summary = await evalResult.toEvaluateSummary();
        const { results, pagination } = formatEvaluationResults(summary, {
          resultLimit,
          resultOffset,
        });
        const totalEvals = summary.results.length;
        return toolSuccess('run_evaluation', {
          eval: {
            id: evalResult.id,
            status: 'completed',
            duration,
            timestamp: new Date().toISOString(),
          },
          configuration: {
            configPath: path,
            ...selection,
            options: { ...options, timeoutMs, resultLimit, resultOffset },
          },
          results: {
            stats: summary.stats,
            totalEvals,
            successRate:
              totalEvals > 0
                ? ((summary.stats.successes / totalEvals) * 100).toFixed(1) + '%'
                : '0%',
            pagination,
            results,
          },
          prompts: formatPromptsSummary(summary),
        });
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
        logger.error(`Evaluation execution failed: ${errorMessage}`);

        return toolError('run_evaluation', errorMessage);
      }
    },
  );
}
