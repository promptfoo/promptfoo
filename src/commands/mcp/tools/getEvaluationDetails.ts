import dedent from 'dedent';
import { z } from 'zod';
import Eval from '../../../models/eval';
import { redactAzureBlobSasTokens } from '../../../util/sanitizer';
import { hasExecutionError } from '../lib/resultFormatter';
import { createToolResponse } from '../lib/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { EvaluationDetailsSummary } from '../lib/types';

/**
 * Tool to retrieve detailed results for a specific evaluation run
 */
export function registerGetEvaluationDetailsTool(server: McpServer) {
  server.tool(
    'get_evaluation_details',
    {
      id: z
        .string()
        .min(1, 'Eval ID cannot be empty')
        .regex(/^[a-zA-Z0-9_:-]+$/, 'Invalid eval ID format')
        .describe(
          dedent`
            Unique eval ID.
            Example: "eval-8h1-2025-11-15T14:17:18"
            Get this from list_evaluations.
          `,
        ),
      filter: z
        .enum(['all', 'failures', 'passes', 'errors', 'highlights'])
        .optional()
        .default('all')
        .describe('Filter results by status'),
    },
    async (args) => {
      const { id, filter } = args;

      try {
        const saved = await Eval.findById(id);

        if (!saved) {
          return createToolResponse(
            'get_evaluation_details',
            false,
            undefined,
            `Evaluation with ID '${id}' not found. Use list_evaluations to find valid IDs.`,
          );
        }

        const result = await saved.toResultsFile();
        const evalData = {
          ...result,
          config: redactAzureBlobSasTokens(result.config),
        };
        const summary: EvaluationDetailsSummary = {
          id,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          // Preserve the MCP summary defaults for persisted evaluations.
          providers: [],
          prompts: 0,
        };

        const rows = evalData.results.results;
        if (Array.isArray(rows)) {
          summary.totalTests = rows.length;
          summary.passedTests = rows.filter((row) => row.success).length;
          summary.failedTests = rows.length - summary.passedTests;

          if (filter && filter !== 'all') {
            evalData.results.results = rows.filter((row, index) => {
              // toResultsFile projects stored rows in order and can strip grade details.
              // Use the originals for status only. Legacy summaries already contain their rows.
              const status = saved.results[index] ?? row;
              switch (filter) {
                case 'failures':
                  return !row.success;
                case 'passes':
                  return row.success && !hasExecutionError(status);
                case 'errors':
                  return hasExecutionError(status);
                case 'highlights':
                  return row.metadata?.highlighted || row.metadata?.starred;
                default:
                  return true;
              }
            });
          }
        }
        return createToolResponse('get_evaluation_details', true, {
          evaluation: evalData,
          summary,
        });
      } catch {
        return createToolResponse(
          'get_evaluation_details',
          false,
          undefined,
          'Failed to access evaluation database. Ensure promptfoo is properly initialized.',
        );
      }
    },
  );
}
