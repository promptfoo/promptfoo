import dedent from 'dedent';
import { z } from 'zod';
import { synthesize } from '../../../testCase/synthesis';
import { validateFilePath, validateProviderId } from '../lib/security';
import { DEFAULT_TOOL_TIMEOUT_MS, toolError, toolSuccess, withTimeout } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * Tool to generate test datasets using AI
 */
export function registerGenerateDatasetTool(server: McpServer) {
  server.tool(
    'generate_dataset',
    {
      prompt: z
        .string()
        .min(1, 'Prompt cannot be empty')
        .describe('The prompt or description of what kind of test cases to generate'),

      instructions: z
        .string()
        .optional()
        .describe(
          dedent`
            Additional instructions for dataset generation.
            Examples: "Include edge cases", "Focus on error scenarios", 
            "Generate diverse international examples"
          `,
        ),

      numSamples: z
        .int()
        .min(1)
        .max(100)
        .prefault(10)
        .describe('Number of test samples to generate (1-100)'),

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
        .describe('Path to save the generated dataset (e.g., "datasets/test-cases.yaml")'),
    },
    async (args) => {
      const { prompt, instructions, numSamples = 10, provider, outputPath } = args;

      try {
        // Validate security constraints
        const destination = outputPath && validateFilePath(outputPath);

        if (provider) {
          validateProviderId(provider);
        }

        const results = await withTimeout(
          synthesize({
            prompts: [prompt],
            tests: [],
            instructions,
            numPersonas: 1,
            numTestCasesPerPersona: numSamples,
            provider,
          }),
          DEFAULT_TOOL_TIMEOUT_MS,
          'Dataset generation timed out. This may indicate provider connectivity issues or missing API credentials.',
        );

        if (!results || results.length === 0) {
          return toolError('generate_dataset', 'Failed to generate dataset. No data returned.');
        }

        // Format results as test cases
        const dataset = results.map((vars) => ({ vars }));

        // Save to file if outputPath is provided
        if (destination) {
          const fs = await import('fs/promises');
          const yaml = await import('js-yaml');
          const yamlContent = yaml.dump({ tests: dataset });
          await fs.writeFile(destination, yamlContent);
        }

        return toolSuccess('generate_dataset', {
          dataset,
          summary: {
            totalGenerated: dataset.length,
            outputPath: outputPath || 'Not saved to file',
            provider: provider || 'default',
            prompt,
          },
          preview: dataset.slice(0, 3),
          message: `Successfully generated ${dataset.length} test cases`,
        });
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';

        // Provide specific error guidance
        if (errorMessage.includes('provider')) {
          return toolError('generate_dataset', 'Failed to load AI provider for dataset generation');
        }

        if (errorMessage.includes('rate limit')) {
          return toolError('generate_dataset', 'Rate limit exceeded while generating dataset');
        }

        if (errorMessage.includes('timed out')) {
          return toolError('generate_dataset', 'Dataset generation timed out');
        }

        return toolError('generate_dataset', `Failed to generate dataset: ${errorMessage}`);
      }
    },
  );
}
