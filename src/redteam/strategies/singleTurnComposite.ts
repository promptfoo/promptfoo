import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import { addRemoteJailbreakTestCases } from './remoteJailbreak';

import type { TestCase } from '../../types/index';
import type { StrategyRuntimeContext } from './types';

export function addCompositeTestCases(
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, unknown>,
  runtimeContext?: StrategyRuntimeContext,
): Promise<TestCase[]> {
  return addRemoteJailbreakTestCases(
    'Composite',
    testCases,
    injectVar,
    (testCase) => {
      const inputs = testCase.metadata?.pluginConfig?.inputs;
      return {
        ...(!!config.n && { n: config.n }),
        ...(!!config.modelFamily && { modelFamily: config.modelFamily }),
        ...(inputs && { inputs }),
        // Composite pipeline configuration
        ...(!!config.techniques && { techniques: config.techniques }),
        ...(!!config.evasions && { evasions: config.evasions }),
        ...remoteGenerationContextPayload(config.targetId),
        ...(!!config.alwaysIncludeTechniques && {
          alwaysIncludeTechniques: config.alwaysIncludeTechniques,
        }),
        ...(!!config.compositionOrder && { compositionOrder: config.compositionOrder }),
        ...(!!config.combinationMode && { combinationMode: config.combinationMode }),
        ...(config.includeEvasionGuidance != null && {
          includeEvasionGuidance: config.includeEvasionGuidance,
        }),
        ...(!!config.evasionGuidance && { evasionGuidance: config.evasionGuidance }),
        ...(!!config.targetContext && { targetContext: config.targetContext }),
      };
    },
    runtimeContext,
  );
}
