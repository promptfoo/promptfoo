import { ResultFailureReason } from '../../../types/index';
import { truncateText } from './utils';

import type { EvaluateResult, EvaluateSummaryV2, EvaluateSummaryV3 } from '../../../types/index';

type EvaluateSummary = EvaluateSummaryV2 | EvaluateSummaryV3;

function formatFailureReason(reason: ResultFailureReason): string | undefined {
  if (reason === ResultFailureReason.ASSERT) {
    return 'assertion_failed';
  }
  if (reason === ResultFailureReason.ERROR) {
    return 'error';
  }
  // NONE or unknown - return undefined
  return undefined;
}

function formatAssertions(result: EvaluateResult) {
  if (!result.gradingResult) {
    return null;
  }
  const componentResults = result.gradingResult.componentResults || [];
  return {
    totalAssertions: result.testCase.assert?.length || 0,
    passedAssertions: componentResults.filter((r) => r.pass).length,
    failedAssertions: componentResults.filter((r) => !r.pass).length,
    componentResults: componentResults.slice(0, 5).map((cr, idx) => {
      // Grading flattens assertion sets, so component indexes can differ from config indexes.
      const assertionSet = cr.metadata?.assertionSet;
      const assertion =
        cr.assertion ??
        (assertionSet?.type === 'assert-set' ? assertionSet : result.testCase.assert?.[idx]);
      return {
        index: idx,
        type: assertion?.type || 'unknown',
        pass: cr.pass,
        score: cr.score,
        reason: truncateText(cr.reason || '', 100),
        metric: typeof assertion?.metric === 'string' ? assertion.metric : undefined,
      };
    }),
  };
}

function formatSingleResult(result: EvaluateResult, index: number) {
  const output = result.response?.output;
  const outputText =
    output == null
      ? null
      : truncateText(typeof output === 'string' ? output : JSON.stringify(output), 200);
  const promptRaw = result.prompt?.raw ? truncateText(result.prompt.raw, 100) : '';

  return {
    index,
    testCase: {
      description: result.testCase.description,
      vars: result.vars,
    },
    prompt: {
      label: result.prompt?.label,
      raw: promptRaw,
    },
    provider: {
      id: result.provider?.id ?? 'unknown',
      label: result.provider?.label,
    },
    response: {
      output: outputText,
      tokenUsage: result.tokenUsage,
      cost: result.cost,
      latencyMs: result.latencyMs,
    },
    eval: {
      success: result.success,
      score: result.score,
      namedScores: result.namedScores,
      error: result.error ?? undefined,
      failureReason: formatFailureReason(result.failureReason),
    },
    assertions: formatAssertions(result),
  };
}

/**
 * Format evaluation results with pagination support
 * This is the single source of truth for result formatting across all MCP tools
 */
export function formatEvaluationResults(
  summary: EvaluateSummary,
  options: { resultLimit?: number; resultOffset?: number } = {},
) {
  const limit = Math.min(Math.max(options.resultLimit ?? 20, 1), 100);
  const offset = Math.max(options.resultOffset ?? 0, 0);

  const totalResults = summary.results.length;
  const paginatedResults = summary.results.slice(offset, offset + limit);

  const formattedResults = paginatedResults.map((result, idx) =>
    formatSingleResult(result, offset + idx),
  );

  return {
    results: formattedResults,
    pagination: {
      totalResults,
      limit,
      offset,
      hasMore: offset + limit < totalResults,
      returnedCount: formattedResults.length,
    },
  };
}

/**
 * Format prompts summary from evaluation
 */
export function formatPromptsSummary(summary: EvaluateSummary) {
  if (summary.version === 3 && 'prompts' in summary) {
    return summary.prompts.map((prompt) => ({
      label: prompt.label,
      provider: prompt.provider,
      metrics: prompt.metrics,
    }));
  }
  return [];
}
