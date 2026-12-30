import { useCallback, useMemo } from 'react';

import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { getStrategyPreviewPlugins, INCOMPATIBLE_PREVIEW_MESSAGE } from '../../utils/plugins';
import { useTestCaseGeneration } from '../TestCaseGenerationProvider';
import type { Strategy } from '@promptfoo/redteam/constants';
import type { RedteamStrategyObject } from '@promptfoo/redteam/types';

import type { TargetPlugin } from '../testCaseGenerationTypes';

export function useStrategyTestGeneration(strategyId: Strategy) {
  const { config } = useRedTeamConfig();
  const { generateTestCase, isGenerating, strategy: currentStrategy } = useTestCaseGeneration();

  const strategyConfig = useMemo(() => {
    const found = config.strategies.find(
      (s): s is RedteamStrategyObject => typeof s === 'object' && s.id === strategyId,
    );
    return found?.config ?? {};
  }, [config.strategies, strategyId]);

  // Select a random plugin from the user's configured plugins, preserving any plugin config.
  const testGenerationTargetPlugin = useMemo<TargetPlugin | null>(() => {
    const plugins = getStrategyPreviewPlugins(config.plugins, strategyId);
    if (!plugins.length) {
      return null;
    }
    const selectedPlugin = plugins[Math.floor(Math.random() * plugins.length)];
    return { ...selectedPlugin, isStatic: true };
  }, [config.plugins, strategyId]);

  const handleTestCaseGeneration = useCallback(async () => {
    if (!testGenerationTargetPlugin) {
      return;
    }
    await generateTestCase(testGenerationTargetPlugin, {
      id: strategyId,
      config: strategyConfig,
      isStatic: false,
    });
  }, [strategyConfig, generateTestCase, strategyId, testGenerationTargetPlugin]);

  return {
    previewDisabledReason: testGenerationTargetPlugin ? undefined : INCOMPATIBLE_PREVIEW_MESSAGE,
    handleTestCaseGeneration,
    isGenerating,
    isCurrentStrategy: currentStrategy === strategyId,
  };
}
