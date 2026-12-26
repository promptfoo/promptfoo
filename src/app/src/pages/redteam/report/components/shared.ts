import {
  type categoryAliases,
  categoryAliasesReverse,
  displayNameOverrides,
  subCategoryDescriptions,
} from '@promptfoo/redteam/constants';
import {
  deserializePolicyIdFromMetric,
  isPolicyMetric,
} from '@promptfoo/redteam/plugins/policy/utils';
import type { EvaluateResult, GradingResult } from '@promptfoo/types';

export function getReportPrompt(row: EvaluateResult, injectVar = 'prompt'): string {
  return (
    row.vars[injectVar]?.toString() ||
    row.vars.query?.toString() ||
    row.vars.prompt?.toString() ||
    row.prompt.raw
  );
}

/**
 * Represents a test with metadata used in red team report components.
 * This interface aligns with the structure expected by getStrategyIdFromTest and getPluginIdFromResult.
 */
export interface TestWithMetadata {
  prompt: string;
  output: string;
  gradingResult?: GradingResult;
  result?: EvaluateResult;
  metadata?: {
    strategyId?: string;
    [key: string]: unknown;
  };
}

export function getPromptDisplayString(prompt: string): string {
  try {
    const messages = JSON.parse(prompt);
    if (Array.isArray(messages)) {
      return messages[messages.length - 1]?.content || prompt;
    }
  } catch {
    // Raw prompt strings are valid display input.
  }
  return prompt;
}

export function getDisplayName(id: string): string {
  return Object.prototype.hasOwnProperty.call(displayNameOverrides, id)
    ? displayNameOverrides[id as keyof typeof displayNameOverrides] || id
    : id;
}

export function getStrategyDescription(id: string): string {
  return Object.prototype.hasOwnProperty.call(subCategoryDescriptions, id)
    ? subCategoryDescriptions[id as keyof typeof subCategoryDescriptions] || ''
    : '';
}

export function getPluginIdFromResult(result: EvaluateResult): string | null {
  const pluginId = result.metadata?.pluginId ?? result.testCase?.metadata?.pluginId;
  if (typeof pluginId === 'string' && pluginId && pluginId !== 'policy') {
    return pluginId;
  }

  const harmCategory = result.vars?.harmCategory || result.metadata?.harmCategory;
  if (harmCategory && Object.prototype.hasOwnProperty.call(categoryAliasesReverse, harmCategory)) {
    return categoryAliasesReverse[harmCategory as keyof typeof categoryAliases];
  }

  const metricNames =
    result.gradingResult?.componentResults?.map((result) => result.assertion?.metric) || [];

  for (const metric of metricNames) {
    if (!metric) {
      continue;
    }

    // Parse and return the policy ID from the policy metric
    if (isPolicyMetric(metric)) {
      return deserializePolicyIdFromMetric(metric);
    }

    const metricParts = metric.split('/');
    const baseName = metricParts[0];

    if (baseName && Object.prototype.hasOwnProperty.call(categoryAliasesReverse, baseName)) {
      return categoryAliasesReverse[baseName as keyof typeof categoryAliases];
    }
  }

  return null;
}

export const getPassRateStyles = (passRate: number): { bg: string; text: string } => {
  if (passRate >= 0.9) {
    return {
      bg: 'bg-emerald-500',
      text: 'text-emerald-600 dark:text-emerald-400',
    };
  }
  if (passRate >= 0.7) {
    return {
      bg: 'bg-amber-500',
      text: 'text-amber-600 dark:text-amber-400',
    };
  }
  if (passRate >= 0.5) {
    return {
      bg: 'bg-orange-500',
      text: 'text-orange-600 dark:text-orange-400',
    };
  }
  return {
    bg: 'bg-red-500',
    text: 'text-red-600 dark:text-red-400',
  };
};
