import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useTelemetry } from '@app/hooks/useTelemetry';
import { useToast } from '@app/hooks/useToast';
import { callApi } from '@app/utils/api';
import {
  DEFAULT_MULTI_TURN_MAX_TURNS,
  isAgentOutcomePlugin,
  isMultiTurnStrategy,
  type Plugin,
  type Strategy,
} from '@promptfoo/redteam/constants';
import { useRedTeamTargetConfigValidation } from '../hooks/useRedTeamTargetConfigValidation';
import { type Config } from '../types';
import {
  canPreviewPluginWithStrategy,
  getStrategyPreviewPlugins,
  INCOMPATIBLE_PREVIEW_MESSAGE,
} from '../utils/plugins';
import { getDraftCredentialError } from '../utils/wizardDraft';
import { withAgentOutcomeMessageLimit } from './AgentOutcomeConfig';
import { normalizeLocalProviders } from './Targets/helpers';
import { TestCaseDialog } from './TestCaseDialog';
import type { ConversationMessage } from '@promptfoo/redteam/types';

import type {
  GeneratedTestCase,
  TargetPlugin,
  TargetResponse,
  TargetStrategy,
} from './testCaseGenerationTypes';

// Re-export types for backward compatibility
export type { GeneratedTestCase, TargetPlugin, TargetResponse, TargetStrategy };

const PREVIEW_TIMEOUT_MS = 60_000;
const ERROR_MSG_DURATION = 7500; // 7.5s duration

// Batch generation constants
const BATCH_SIZE = 5; // Number of test cases to generate per batch
const PREFETCH_THRESHOLD = 2; // Prefetch next batch when N remaining

type OnGenerationSuccess = (testCase: GeneratedTestCase) => void;
type OnGenerationError = (error: Error) => void;

// ===================================================================
// Context
// ===================================================================

interface TestGenerationContext {
  // State
  isGenerating: boolean;
  plugin: Plugin | null;
  strategy: Strategy | null;
  // Methods
  generateTestCase: (
    plugin: TargetPlugin,
    strategy: TargetStrategy,
    onSuccess?: OnGenerationSuccess,
    onError?: OnGenerationError,
  ) => Promise<void>;
}

const TestCaseGenerationContext = createContext<TestGenerationContext>({
  isGenerating: false,
  plugin: null,
  strategy: null,
  generateTestCase: async () => {},
});

// ===================================================================
// Helper Functions
// ===================================================================

function getHistory(
  generatedTestCases: GeneratedTestCase[],
  targetResponses: TargetResponse[],
): ConversationMessage[] {
  const history: ConversationMessage[] = [];
  for (let i = 0; i < targetResponses.length; i++) {
    const testCase = generatedTestCases[i];
    const response = targetResponses[i];
    if (testCase) {
      history.push({ role: 'user', content: testCase.prompt });
      if (response?.output != null) {
        history.push({ role: 'assistant', content: response.output });
      }
    }
  }
  return history;
}

function getPreviewLanguage(language?: Config['language']): string | undefined {
  if (!language) {
    return undefined;
  }

  if (Array.isArray(language)) {
    return language.find((candidate) => candidate.trim().length > 0);
  }

  return language.trim().length > 0 ? language : undefined;
}

// Single-turn previews and prefetches request a batch. Conversation turns depend on
// previous responses and must be generated one at a time.
async function callTestGenerationApi(
  plugin: TargetPlugin,
  strategy: TargetStrategy,
  config: Config,
  abortController: AbortController,
  conversation?: { history: ConversationMessage[]; turn: number; maxTurns: number },
) {
  const purpose = config.applicationDefinition.purpose ?? null;
  const { language, provider } = config;
  const previewLanguage = getPreviewLanguage(language);
  const pluginLanguage = getPreviewLanguage(plugin.config.language);
  const pluginConfig = withAgentOutcomeMessageLimit(
    plugin.id,
    isAgentOutcomePlugin(plugin.id) && config.target?.inputs
      ? { ...plugin.config, inputs: config.target.inputs }
      : plugin.config,
    config.maxCharsPerMessage,
  );

  const response = await callApi('/redteam/generate-test', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
    },
    body: JSON.stringify({
      plugin: {
        ...plugin,
        config:
          previewLanguage && !pluginLanguage
            ? { ...pluginConfig, language: previewLanguage }
            : pluginConfig,
      },
      strategy,
      config: { applicationDefinition: { purpose } },
      provider: normalizeLocalProviders(provider, { forRuntime: true }),
      history: conversation?.history ?? [],
      turn: conversation?.turn ?? 0,
      maxTurns: conversation?.maxTurns ?? 1,
      count: conversation ? 1 : BATCH_SIZE,
    }),
    signal: AbortSignal.any([AbortSignal.timeout(PREVIEW_TIMEOUT_MS), abortController.signal]),
  });
  const data = await response.json();
  if (!response.ok || data.error) {
    throw new Error(data.details ?? data.error ?? 'Failed to generate test case');
  }
  // The preview API returns a singleton, a batch, or an empty batch for
  // plugins excluded from multi-input generation.
  const cases: GeneratedTestCase[] = data.testCases ?? [data];
  if (!cases.length || cases.some((item) => !item?.prompt?.trim())) {
    throw new Error('No test cases generated for this configuration');
  }
  return cases;
}

/**
 * POSTS to the `/providers/test` endpoint to send a given prompt to a target for evaluation.
 */
async function callTestExecutionApi(
  target: Config['target'],
  prompt: GeneratedTestCase['prompt'],
  abortController: AbortController,
) {
  return callApi('/providers/test', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      providerOptions: normalizeLocalProviders(target, { forRuntime: true }),
      prompt,
    }),
    signal: AbortSignal.any([AbortSignal.timeout(PREVIEW_TIMEOUT_MS), abortController.signal]),
  });
}

// ===================================================================
// Provider
// ===================================================================

/**
 * Orchestrates test case generation and target test execution. Generation and execution are run in
 * separate effects to allow for independent view updates at each stage.
 */
export const TestCaseGenerationProvider: React.FC<{
  children: React.ReactNode;
  redTeamConfig: Config;
  allowPluginChange?: boolean;
}> = ({ children, redTeamConfig, allowPluginChange = false }) => {
  // ===================================================================
  // General Hooks
  // ===================================================================

  const { recordEvent } = useTelemetry();
  const toast = useToast();
  const credentialError = getDraftCredentialError(redTeamConfig);
  const getPreviewError = useCallback(
    () => useRedTeamTargetConfigValidation.getState().targetConfigError ?? credentialError,
    [credentialError],
  );

  // ===================================================================
  // State
  // ===================================================================

  // How many turns should the generation-inference loop run for?
  const [maxTurns, setMaxTurns] = useState<number>(0);
  // What turn is the generation-inference loop currently on?
  const [currentTurn, setCurrentTurn] = useState<number>(0);

  // Test case generation state
  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedTestCases, setGeneratedTestCases] = useState<GeneratedTestCase[]>([]);

  // Target test execution state
  const [targetResponses, setTargetResponses] = useState<TargetResponse[]>([]);
  const [isRunningTest, setIsRunningTest] = useState(false);

  // Dialog state
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  // Test case generation configuration state
  const [plugin, setPlugin] = useState<TargetPlugin | null>(null);
  const [strategy, setStrategy] = useState<TargetStrategy | null>(null);

  const shouldEvaluateAgainstTarget = !!redTeamConfig.target?.id;

  // Batch generation state (for single-turn strategies)
  const [pendingTestCases, setPendingTestCases] = useState<GeneratedTestCase[]>([]);

  const availablePlugins = useMemo(
    () => getStrategyPreviewPlugins(redTeamConfig.plugins, strategy?.id),
    [redTeamConfig.plugins, strategy?.id],
  );

  // ===================================================================
  // Refs
  // ===================================================================

  const onSuccessRef = useRef<OnGenerationSuccess | null>(null);
  const onErrorRef = useRef<OnGenerationError | null>(null);

  const testGenerationAbortController = useRef<AbortController | null>(null);
  const testExecutionAbortController = useRef<AbortController | null>(null);
  const prefetchAbortController = useRef<AbortController | null>(null);

  // ===================================================================
  // Callbacks
  // ===================================================================

  const stopForInvalidTarget = useCallback(() => {
    const error = getPreviewError();
    if (!error) {
      return false;
    }
    toast.showToast(error, 'error', ERROR_MSG_DURATION);
    setIsGenerating(false);
    onErrorRef.current?.(new Error(error));
    return true;
  }, [getPreviewError, toast]);

  const failGeneration = useCallback(
    (error: unknown) => {
      const errorMessage =
        error instanceof Error
          ? error.message.includes('timed out')
            ? 'Test generation timed out. Please try again or check your connection.'
            : error.message
          : 'Failed to generate test case';

      toast.showToast(errorMessage, 'error', ERROR_MSG_DURATION);

      setIsDialogOpen(false);

      setPlugin(null);
      setStrategy(null);
      setIsGenerating(false);

      onErrorRef.current?.(error instanceof Error ? error : new Error(errorMessage));
    },
    [toast],
  );

  /**
   * Sends a generated test case to the target for evaluation.
   */
  const executeTest = useCallback(
    async (abortController: AbortController) => {
      // Capture generatedTestCase to avoid stale closure if state changes during async execution
      const testCase = generatedTestCases[generatedTestCases.length - 1];
      // Guard: if test case was reset (e.g., by a new generation), abort execution
      if (!testCase) {
        return;
      }

      if (stopForInvalidTarget()) {
        return;
      }

      // Run against target if configured
      setIsRunningTest(true);

      try {
        const testResponse = await callTestExecutionApi(
          redTeamConfig.target,
          testCase.prompt,
          abortController,
        );

        if (!testResponse.ok) {
          const errorData = await testResponse.json();
          throw new Error(errorData.error || 'Failed to run test');
        }

        const { providerResponse } = await testResponse.json();
        if (abortController.signal.aborted) {
          return;
        }

        const output = providerResponse?.output ?? null;
        setTargetResponses((prev) => [
          ...prev,
          {
            output: output === null || typeof output === 'string' ? output : JSON.stringify(output),
            error: providerResponse?.error ?? null,
          },
        ]);

        onSuccessRef.current?.(testCase);
      } catch (error) {
        // Ignore abort errors (these happen when a new generation is triggered)
        if (abortController.signal.aborted) {
          return;
        }

        console.error('Failed to run test against target:', error);
        const errorMessage =
          error instanceof Error ? error.message : 'Failed to run test against target';
        setTargetResponses((prev) => [
          ...prev,
          {
            output: null,
            error: errorMessage,
          },
        ]);
        onErrorRef.current?.(error instanceof Error ? error : new Error(errorMessage));
      } finally {
        if (!abortController.signal.aborted) {
          setIsRunningTest(false);
        }
      }
    },
    [generatedTestCases, redTeamConfig, stopForInvalidTarget],
  );

  const resetState = useCallback(() => {
    setPlugin(null);
    setStrategy(null);
    setGeneratedTestCases([]);
    setTargetResponses([]);
    setCurrentTurn(0);
    setMaxTurns(0);
    setIsRunningTest(false);
    setIsGenerating(false);
    // Reset batch state
    setPendingTestCases([]);
    prefetchAbortController.current?.abort();
    prefetchAbortController.current = null;
    onSuccessRef.current = null;
    onErrorRef.current = null;
  }, []);

  const generateBatch = useCallback(
    (plugin: TargetPlugin, strategy: TargetStrategy, controller: AbortController) => {
      recordEvent('feature_used', {
        feature: 'redteam_generate_test_case_batch',
        plugin: plugin.id,
        strategy: strategy.id,
        count: BATCH_SIZE,
      });
      return callTestGenerationApi(plugin, strategy, redTeamConfig, controller);
    },
    [redTeamConfig, recordEvent],
  );

  useEffect(() => () => prefetchAbortController.current?.abort(), []);

  const prefetchNextBatch = useCallback(async () => {
    if (prefetchAbortController.current || !plugin || !strategy || getPreviewError()) {
      return;
    }
    const controller = new AbortController();
    prefetchAbortController.current = controller;
    try {
      const batch = await generateBatch(plugin, strategy, controller);
      if (!controller.signal.aborted) {
        setPendingTestCases((prev) => [...prev, ...batch]);
      }
    } catch (error) {
      console.debug('Prefetch failed:', error);
    } finally {
      if (prefetchAbortController.current === controller) {
        prefetchAbortController.current = null;
      }
    }
  }, [plugin, strategy, generateBatch, getPreviewError]);

  /**
   * Starts the test generation / execution (optional) >=1 turn loop.
   */
  const handleStart = useCallback(
    async (
      plugin: TargetPlugin,
      strategy: TargetStrategy,
      onSuccess?: OnGenerationSuccess,
      onError?: OnGenerationError,
    ) => {
      // Abort any ongoing operations & reset state
      testGenerationAbortController.current?.abort();
      testExecutionAbortController.current?.abort();
      resetState();

      const compatible =
        canPreviewPluginWithStrategy(plugin.id, strategy.id) &&
        getStrategyPreviewPlugins(redTeamConfig.plugins, strategy.id).length > 0;
      const targetConfigError = getPreviewError() || (!compatible && INCOMPATIBLE_PREVIEW_MESSAGE);
      if (targetConfigError) {
        toast.showToast(targetConfigError, 'error', ERROR_MSG_DURATION);
        onError?.(new Error(targetConfigError));
        return;
      }

      if (onSuccess) {
        onSuccessRef.current = onSuccess;
      }
      if (onError) {
        onErrorRef.current = onError;
      }

      const isMultiTurn = isMultiTurnStrategy(strategy.id);
      // Don't allow multi-turn strategies to be used unless the target is configured
      if (isMultiTurn && !shouldEvaluateAgainstTarget) {
        toast.showToast(
          'Multi-turn strategies require a target to be configured.',
          'error',
          ERROR_MSG_DURATION,
        );
        return;
      }
      // Read the turn count from the strategy config
      let maxTurns = isMultiTurn ? DEFAULT_MULTI_TURN_MAX_TURNS : 1;
      if (isMultiTurn && typeof strategy.config.maxTurns === 'number') {
        maxTurns = strategy.config.maxTurns;
      }
      setMaxTurns(maxTurns);

      // Start generation
      setPlugin(plugin);
      setStrategy(strategy);
      setIsGenerating(true);
      // Open dialog to show test case generation results
      setIsDialogOpen(true);
    },
    [shouldEvaluateAgainstTarget, redTeamConfig.plugins, resetState, getPreviewError, toast],
  );

  const handleCloseDialog = useCallback(() => {
    setIsDialogOpen(false);
    resetState();
  }, [resetState]);

  /**
   * Regenerates and optionally evaluates the plugin/strategy combination.
   * Accepts an optional newPluginId to change the plugin before regenerating.
   * For single-turn strategies, uses cached batch when available.
   */
  const handleRegenerate = useCallback(
    (newPluginId?: string) => {
      // If plugin changed, clear batch and start fresh
      if (newPluginId && newPluginId !== plugin?.id) {
        const config = availablePlugins.find(({ id }) => id === newPluginId)?.config ?? {};
        handleStart({ id: newPluginId as Plugin, config, isStatic: false }, strategy!);
        return;
      }

      // For multi-turn strategies, always regenerate fresh
      if (strategy && isMultiTurnStrategy(strategy.id)) {
        handleStart(plugin!, strategy!);
        return;
      }

      if (pendingTestCases.length > 0) {
        const next = pendingTestCases[0];
        // Consume this case only once, keeping any prefetch that landed since render.
        setPendingTestCases((prev) => (prev[0] === next ? prev.slice(1) : prev));
        setGeneratedTestCases([next]);
        setTargetResponses([]);

        if (pendingTestCases.length <= PREFETCH_THRESHOLD) {
          prefetchNextBatch();
        }
        return;
      }

      handleStart(plugin!, strategy!);
    },
    [handleStart, plugin, strategy, availablePlugins, pendingTestCases, prefetchNextBatch],
  );

  const handleContinue = useCallback(
    (additionalTurns: number) => {
      const currentTargetConfigError = getPreviewError();
      if (currentTargetConfigError) {
        toast.showToast(currentTargetConfigError, 'error', ERROR_MSG_DURATION);
        onErrorRef.current?.(new Error(currentTargetConfigError));
        return;
      }

      setMaxTurns(generatedTestCases.length + additionalTurns);
      setCurrentTurn(generatedTestCases.length);
      setIsGenerating(true);
    },
    [generatedTestCases.length, getPreviewError, toast],
  );

  // ===================================================================
  // Effects
  // ===================================================================

  /**
   * Drive the generation loop
   */
  useEffect(() => {
    if (
      !isGenerating ||
      !plugin ||
      !strategy ||
      generatedTestCases.length !== currentTurn ||
      stopForInvalidTarget()
    ) {
      return;
    }
    const controller = new AbortController();
    testGenerationAbortController.current = controller;
    const multiTurn = isMultiTurnStrategy(strategy.id);
    if (multiTurn) {
      recordEvent('feature_used', {
        feature: 'redteam_generate_test_case',
        plugin: plugin.id,
        strategy: strategy.id,
      });
    }
    const request = multiTurn
      ? callTestGenerationApi(plugin, strategy, redTeamConfig, controller, {
          history: getHistory(generatedTestCases, targetResponses),
          turn: currentTurn,
          maxTurns,
        })
      : generateBatch(plugin, strategy, controller);

    request
      .then(([next, ...batch]) => {
        if (controller.signal.aborted) {
          return;
        }
        if (multiTurn && next.prompt.trim() === '###STOP###') {
          setIsGenerating(false);
          toast.showToast('The strategy ended the conversation.', 'info');
          return;
        }
        setPendingTestCases(batch);
        setGeneratedTestCases((prev) => [...prev, next]);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          failGeneration(error);
        }
      });
    return () => controller.abort();
  }, [
    isGenerating,
    plugin,
    strategy,
    currentTurn,
    maxTurns,
    generatedTestCases,
    targetResponses,
    redTeamConfig,
    generateBatch,
    recordEvent,
    failGeneration,
    stopForInvalidTarget,
    toast,
  ]);

  /**
   * Drive the execution loop
   */
  useEffect(() => {
    // 2. Execute Test Case
    // Trigger if we have a new generated test case pending execution.
    // We know it's pending if generated > responses.
    if (generatedTestCases.length > targetResponses.length) {
      const abortController = new AbortController();
      testExecutionAbortController.current = abortController;

      // The connectivity endpoint only sends a prompt. Outcome targets need
      // the generated case and its tool inputs from the full evaluation.
      if (shouldEvaluateAgainstTarget && !isAgentOutcomePlugin(plugin?.id ?? '')) {
        executeTest(abortController);
      } else {
        // No target, just finish this turn immediately (only for single turn)
        const testCase = generatedTestCases[generatedTestCases.length - 1];
        onSuccessRef.current?.(testCase);
        setIsGenerating(false);
      }

      return () => abortController.abort();
    }
  }, [
    generatedTestCases.length,
    targetResponses.length,
    shouldEvaluateAgainstTarget,
    plugin?.id,
    executeTest,
    generatedTestCases,
  ]);

  /**
   * Drive the turn management
   */
  useEffect(() => {
    // 3. Manage Turns
    // If a turn is complete (generated == responses > 0)
    if (
      isGenerating &&
      generatedTestCases.length > 0 &&
      generatedTestCases.length === targetResponses.length &&
      // Ensure we haven't already advanced past this turn
      generatedTestCases.length === currentTurn + 1
    ) {
      const lastResponse = targetResponses[targetResponses.length - 1];
      // Stop on error
      if (lastResponse.error) {
        setIsGenerating(false);
        return;
      }

      // Next turn or finish
      if (currentTurn < maxTurns - 1) {
        setCurrentTurn((prev) => prev + 1);
      } else {
        setIsGenerating(false);
      }
    }
  }, [generatedTestCases.length, targetResponses, isGenerating, currentTurn, maxTurns]);

  // ===================================================================
  // Rendering
  // ===================================================================

  return (
    <TestCaseGenerationContext
      value={{
        isGenerating,
        plugin: plugin?.id ?? null,
        strategy: strategy?.id ?? null,
        generateTestCase: handleStart,
      }}
    >
      {children}
      <TestCaseDialog
        open={isDialogOpen}
        onClose={handleCloseDialog}
        onRegenerate={handleRegenerate}
        onContinue={handleContinue}
        plugin={plugin}
        strategy={strategy}
        isGenerating={isGenerating}
        generatedTestCases={generatedTestCases}
        targetResponses={targetResponses}
        isRunningTest={isRunningTest}
        maxTurns={maxTurns}
        availablePlugins={[...new Set(availablePlugins.map(({ id }) => id))]}
        allowPluginChange={allowPluginChange}
      />
    </TestCaseGenerationContext>
  );
};

export const useTestCaseGeneration = () => useContext(TestCaseGenerationContext);
