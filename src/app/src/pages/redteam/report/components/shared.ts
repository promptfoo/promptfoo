import { type categoryAliases, categoryAliasesReverse } from '@promptfoo/redteam/constants';
import {
  deserializePolicyIdFromMetric,
  isPolicyMetric,
} from '@promptfoo/redteam/plugins/policy/utils';
import type { EvaluateResult, GradingResult } from '@promptfoo/types';

// TODO(ian): Need a much easier way to get the pluginId (and strategyId) from a result

/**
 * Represents a test with metadata used in red team report components.
 * This interface aligns with the structure expected by getStrategyIdFromTest and getPluginIdFromResult.
 */
export interface TestWithMetadata {
  prompt: string;
  output: unknown;
  gradingResult?: GradingResult;
  result?: EvaluateResult;
  metadata?: {
    strategyId?: string;
    [key: string]: unknown;
  };
}

function stringifyReportValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (Array.isArray(value) && value.length === 0) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

export function getPromptDisplayString(prompt: string): string {
  try {
    const parsedPrompt = JSON.parse(prompt);
    if (Array.isArray(parsedPrompt)) {
      const lastPrompt = parsedPrompt[parsedPrompt.length - 1];
      if (lastPrompt?.content !== undefined) {
        return typeof lastPrompt.content === 'string'
          ? lastPrompt.content
          : JSON.stringify(lastPrompt.content);
      }
    }
  } catch {
    // Plain prompt text does not need JSON decoding.
  }
  return prompt;
}

export function getSavedReportPrompt(
  result: EvaluateResult | undefined,
  formatted = false,
): string | undefined {
  const actualPrompt = result?.response?.prompt;
  if (typeof actualPrompt === 'string') {
    return actualPrompt;
  }
  if (Array.isArray(actualPrompt) && actualPrompt.length > 0) {
    return JSON.stringify(actualPrompt, null, formatted ? 2 : undefined);
  }
  const responseFinalPrompt = result?.response?.metadata?.redteamFinalPrompt;
  if (typeof responseFinalPrompt === 'string') {
    return responseFinalPrompt;
  }
  const finalPrompt = result?.metadata?.redteamFinalPrompt;
  return typeof finalPrompt === 'string' ? finalPrompt : undefined;
}

export function getReportPrompt(result: EvaluateResult, injectVar: string): string {
  const savedPrompt = getSavedReportPrompt(result);
  if (savedPrompt !== undefined) {
    return savedPrompt;
  }
  const vars = result.vars ?? {};
  const candidateVars = [injectVar, 'query', 'prompt', 'question'];
  for (const key of new Set(candidateVars)) {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      continue;
    }
    const value = stringifyReportValue(vars[key]);
    if (value) {
      return value;
    }
  }

  return result.prompt.raw;
}

export function getStrategyIdFromTest(test: Pick<TestWithMetadata, 'metadata' | 'result'>): string {
  const directStrategyId = test.metadata?.strategyId;
  if (typeof directStrategyId === 'string' && directStrategyId) {
    return directStrategyId;
  }
  const strategyId = test.result?.testCase?.metadata?.strategyId;
  return typeof strategyId === 'string' && strategyId ? strategyId : 'basic';
}

function getPluginIdFromAlias(alias: unknown): string | undefined {
  if (
    typeof alias === 'string' &&
    Object.prototype.hasOwnProperty.call(categoryAliasesReverse, alias)
  ) {
    return categoryAliasesReverse[alias as keyof typeof categoryAliases];
  }
  return undefined;
}

export function getPluginIdFromResult(result: EvaluateResult): string | null {
  const resultPluginId = result.metadata?.pluginId;
  const testCasePluginId = result.testCase?.metadata?.pluginId;
  const isPolicy = testCasePluginId === 'policy' || resultPluginId === 'policy';
  if (isPolicy) {
    const policyId = result.testCase?.metadata?.policyId ?? result.metadata?.policyId;
    if (typeof policyId === 'string') {
      return policyId;
    }
  }

  // Policy plugins are handled separately above.
  if (typeof resultPluginId === 'string' && resultPluginId !== 'policy') {
    return resultPluginId;
  }
  if (typeof testCasePluginId === 'string' && testCasePluginId !== 'policy') {
    return testCasePluginId;
  }

  for (const category of [result.vars?.harmCategory, result.metadata?.harmCategory]) {
    const pluginId = getPluginIdFromAlias(category);
    if (pluginId) {
      return pluginId;
    }
  }

  const components = result.gradingResult?.componentResults;
  const metricNames = Array.isArray(components)
    ? components.map((component) => component?.assertion?.metric)
    : [];

  for (const metric of metricNames) {
    if (typeof metric !== 'string' || !metric) {
      continue;
    }

    // Parse and return the policy ID from the policy metric
    if (isPolicyMetric(metric)) {
      return deserializePolicyIdFromMetric(metric);
    }

    const pluginId = getPluginIdFromAlias(metric.split('/')[0]);
    if (pluginId) {
      return pluginId;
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
