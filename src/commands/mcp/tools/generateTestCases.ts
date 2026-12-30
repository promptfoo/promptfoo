import { writeFile } from 'node:fs/promises';

import dedent from 'dedent';
import { dump } from 'js-yaml';
import { z } from 'zod';
import { prepareTestCaseGeneration, synthesize } from '../../../testCase/synthesis';
import { generationDestination } from '../lib/security';
import { DEFAULT_TOOL_TIMEOUT_MS, toolError, toolSuccess, withTimeout } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { VarMapping } from '../../../types/index';

/**
 * Tool to generate test cases with assertions for existing prompts
 */
export function registerGenerateTestCasesTool(server: McpServer) {
  server.tool(
    'generate_test_cases',
    {
      prompt: z
        .string()
        .min(1, 'Prompt cannot be empty')
        .describe(
          'The prompt template to generate test cases for. Use {{variable}} syntax for variables.',
        ),

      instructions: z
        .string()
        .optional()
        .describe(
          dedent`
            Additional instructions for test case generation.
            Examples: "Focus on edge cases", "Include multilingual examples",
            "Test error handling scenarios"
          `,
        ),

      numTestCases: z
        .int()
        .min(1)
        .max(50)
        .prefault(5)
        .describe('Number of test cases to generate (1-50)'),

      assertionTypes: z
        .array(z.enum(['equals', 'contains', 'icontains', 'regex', 'javascript', 'llm-rubric']))
        .optional()
        .describe(
          'Assertion templates to generate. Supply their expected values before running them. Defaults to a runnable is-json assertion.',
        ),

      provider: z
        .string()
        .optional()
        .describe(
          dedent`
            AI provider to use for generation.
            Examples: "openai:gpt-5.6", "anthropic:claude-sonnet-5"
            Defaults to configured default provider.
          `,
        ),

      outputPath: z
        .string()
        .optional()
        .describe('Path to save the generated test cases (e.g., "tests/generated-cases.yaml")'),
    },
    async (args) => {
      const { prompt, instructions, numTestCases = 5, assertionTypes, provider, outputPath } = args;

      try {
        const { prompts, variables } = prepareTestCaseGeneration(prompt);

        if (variables.length === 0) {
          return toolError(
            'generate_test_cases',
            'No variables found in prompt. Use {{variable}} syntax to define variables.',
          );
        }

        // Generate test cases with variables (with timeout protection)
        const destination = generationDestination(outputPath, provider);
        const results = await withTimeout(
          synthesize({
            prompts,
            tests: [],
            instructions,
            numPersonas: 1,
            numTestCasesPerPersona: numTestCases,
            provider,
          }),
          DEFAULT_TOOL_TIMEOUT_MS,
          'Test case generation timed out. This may indicate provider connectivity issues or missing API credentials.',
        );

        if (!results || results.length === 0) {
          return toolError(
            'generate_test_cases',
            'Failed to generate test cases. No data returned.',
          );
        }

        const types = assertionTypes?.length ? assertionTypes : ['is-json'];
        const tests = results.map((vars) => ({
          vars,
          assert: types.map((type) => ({ type })),
        }));

        if (destination) {
          await writeFile(destination, dump({ tests }));
        }

        return toolSuccess('generate_test_cases', {
          testCases: tests,
          analysis: analyzeTestCases(results, variables, types),
          summary: {
            totalGenerated: tests.length,
            prompt,
            variables,
            outputPath: outputPath || 'Not saved to file',
            provider: provider || 'default',
          },
          message: `Successfully generated ${tests.length} test cases with assertions`,
        });
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';

        // Provide specific error guidance
        if (errorMessage.includes('provider')) {
          return toolError(
            'generate_test_cases',
            'Failed to load AI provider for test case generation',
          );
        }

        if (errorMessage.includes('rate limit')) {
          return toolError(
            'generate_test_cases',
            'Rate limit exceeded while generating test cases',
          );
        }

        if (errorMessage.includes('timed out')) {
          return toolError('generate_test_cases', 'Test case generation timed out');
        }

        return toolError('generate_test_cases', `Failed to generate test cases: ${errorMessage}`);
      }
    },
  );
}

function analyzeTestCases(rows: VarMapping[], variables: string[], types: string[]) {
  // Every row gets the same nonempty list of types, including repeated entries.
  const assertionTypes: Record<string, number> = {};
  for (const requested of types) {
    const type = requested || 'unknown';
    assertionTypes[type] = (assertionTypes[type] || 0) + rows.length;
  }
  const [mostCommon, count] = Object.entries(assertionTypes).reduce((a, b) =>
    a[1] > b[1] ? a : b,
  );

  const variableCoverage: Record<string, number> = Object.create(null);
  for (const vars of rows) {
    if (!vars) {
      continue;
    }
    for (const name of Object.keys(vars)) {
      if (variables.includes(name)) {
        variableCoverage[name] = (variableCoverage[name] || 0) + 1;
      }
    }
  }
  const uncovered = variables.filter((name) => !variableCoverage[name]);

  return {
    totalCases: rows.length,
    casesWithAssertions: rows.length,
    assertionTypes,
    variableCoverage,
    insights: [
      'All test cases have assertions ✓',
      uncovered.length
        ? `Variables not covered: ${uncovered.join(', ')}`
        : 'All variables have test coverage ✓',
      `Most common assertion type: ${mostCommon} (${count} uses)`,
    ],
  };
}
