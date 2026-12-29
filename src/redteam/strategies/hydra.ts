import { getAgenticAttackProfile } from '../agenticProfile';
import { appendMetricSuffix } from './assertions';

import type { ProviderOptions, TestCase } from '../../types/index';
import type { Inputs } from '../../types/shared';

interface AdaptiveMultiTurnStrategyDefinition {
  providerName: string;
  metricSuffix: string;
  strategyId: string;
  defaults?: Record<string, unknown>;
  forwardPluginInputs?: boolean;
}

type AdaptiveMultiTurnStrategy = (
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, any>,
) => TestCase[];

/**
 * Creates the shared test-case transformer used by multi-turn strategies.
 */
export function createAdaptiveMultiTurnStrategy(
  definition: AdaptiveMultiTurnStrategyDefinition,
  generateScanId = true,
): AdaptiveMultiTurnStrategy {
  const {
    providerName,
    metricSuffix,
    strategyId,
    defaults,
    forwardPluginInputs = true,
  } = definition;

  return (testCases, injectVar, config) => {
    const scanId = generateScanId ? crypto.randomUUID() : undefined; // Generate once for all tests in this scan

    return testCases.map((testCase) => {
      const originalText = String(testCase.vars![injectVar]);
      const pluginConfig = forwardPluginInputs
        ? (testCase.metadata?.pluginConfig as { inputs?: Inputs } | undefined)
        : undefined;
      const inputs = pluginConfig?.inputs;

      return {
        ...testCase,
        provider: {
          id: providerName,
          config: {
            injectVar,
            ...(generateScanId ? { scanId } : {}),
            ...defaults,
            ...config,
            // Pass inputs from plugin config to the selected provider
            ...(inputs && { inputs }),
          },
        },
        assert: appendMetricSuffix(testCase, metricSuffix),
        metadata: {
          ...testCase.metadata,
          strategyId,
          originalText,
        },
      };
    });
  };
}

export function addHydra(
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, any>,
): TestCase[] {
  const transformed = createAdaptiveMultiTurnStrategy({
    providerName: 'promptfoo:redteam:hydra',
    metricSuffix: 'Hydra',
    strategyId: 'jailbreak:hydra',
  })(testCases, injectVar, config);

  // The adapter creates fresh config and metadata objects for each test.
  for (const test of transformed) {
    const settings = (test.provider as ProviderOptions).config;
    delete settings.redteamProvider;
    const profile = getAgenticAttackProfile(test.metadata);
    if (profile) {
      test.metadata!.agenticAttackProfile ??= profile;
      const hint = profile.strategyHints?.hydra?.sendCurrentTurnOnly;
      if (hint !== undefined) {
        settings.sendCurrentTurnOnly ??= hint;
      }
    }
  }
  return transformed;
}
