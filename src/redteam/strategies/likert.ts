import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import { addRemoteJailbreakTestCases } from './remoteJailbreak';

import type { TestCase } from '../../types/index';
import type { StrategyRuntimeContext } from './types';

export function addLikertTestCases(
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, unknown>,
  runtimeContext?: StrategyRuntimeContext,
): Promise<TestCase[]> {
  return addRemoteJailbreakTestCases(
    'Likert',
    testCases,
    injectVar,
    (testCase, index) => ({
      index,
      plugin: testCase.metadata?.plugins?.join(',') ?? testCase.metadata?.pluginId,
      ...remoteGenerationContextPayload(config.targetId),
    }),
    runtimeContext,
  );
}
