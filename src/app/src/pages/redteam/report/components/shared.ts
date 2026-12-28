import {
  categoryAliasesReverse,
  displayNameOverrides,
  subCategoryDescriptions,
} from '@promptfoo/redteam/constants';
import {
  deserializePolicyIdFromMetric,
  isPolicyMetric,
} from '@promptfoo/redteam/plugins/policy/utils';
import type { EvaluateResult, GradingResult } from '@promptfoo/types';

function ownValue<T extends object>(record: T, key: unknown) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(record, key)
    ? record[key as keyof T]
    : undefined;
}

export function getReportPrompt(row: EvaluateResult, injectVar = 'prompt'): string {
  for (const name of [injectVar, 'query', 'prompt']) {
    const value = ownValue(row.vars ?? {}, name);
    if (value != null && value !== '') {
      return typeof value === 'string' ? value : JSON.stringify(value);
    }
  }
  return row.prompt.raw;
}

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
      const content = messages[messages.length - 1]?.content;
      return typeof content === 'string' && content ? content : prompt;
    }
  } catch {
    // Raw prompt strings are valid display input.
  }
  return prompt;
}

export function getDisplayName(id: string): string {
  return ownValue(displayNameOverrides, id) || id;
}

export function getStrategyDescription(id: string): string {
  return ownValue(subCategoryDescriptions, id) || '';
}

export function getPluginIdFromResult(result: EvaluateResult): string | null {
  const pluginId = result.metadata?.pluginId ?? result.testCase?.metadata?.pluginId;
  if (typeof pluginId === 'string' && pluginId && pluginId !== 'policy') {
    return pluginId;
  }

  const category = ownValue(
    categoryAliasesReverse,
    result.vars?.harmCategory || result.metadata?.harmCategory,
  );
  if (category) {
    return category;
  }
  for (const { assertion } of result.gradingResult?.componentResults ?? []) {
    const metric = assertion?.metric;
    if (!metric) {
      continue;
    }
    if (isPolicyMetric(metric)) {
      return deserializePolicyIdFromMetric(metric);
    }
    const plugin = ownValue(categoryAliasesReverse, metric.split('/')[0]);
    if (plugin) {
      return plugin;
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
