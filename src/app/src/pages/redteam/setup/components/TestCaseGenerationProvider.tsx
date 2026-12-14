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
  isMultiTurnStrategy,
  type Plugin,
  type Strategy,
} from '@promptfoo/redteam/constants';
import { useRedTeamTargetConfigValidation } from '../hooks/useRedTeamTargetConfigValidation';
import { type Config } from '../types';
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

const DEFAULT_PLUGIN = 'harmful:hate';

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
      if (response?.output) {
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
  const pluginWithLanguage =
    previewLanguage && !pluginLanguage
      ? {
          ...plugin,
          config: {
            ...plugin.config,
            language: previewLanguage,
          },
        }
      : plugin;

  return callApi('/redteam/generate-test', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
    },
    body: JSON.stringify({
      plugin: pluginWithLanguage,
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
  const { targetConfigError } = useRedTeamTargetConfigValidation();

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
  const [isPrefetching, setIsPrefetching] = useState(false);

  // Compute available plugins from config
  const availablePlugins = useMemo(() => {
    const plugins =
      redTeamConfig.plugins?.map((p) => (typeof p === 'string' ? p : p.id)).filter(Boolean) ?? [];
    // If no plugins are configured, provide a default
    if (plugins.length === 0) {
      return [DEFAULT_PLUGIN];
    }
    return plugins;
  }, [redTeamConfig.plugins]);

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
    const error = useRedTeamTargetConfigValidation.getState().targetConfigError;
    if (!error) {
      return false;
    }
    toast.showToast(error, 'error', ERROR_MSG_DURATION);
    setIsGenerating(false);
    onErrorRef.current?.(new Error(error));
    return true;
  }, [toast]);

  const failGeneration = useCallback(
    (error: unknown, source: 'batch' | 'turn') => {
      const errorMessage =
        error instanceof Error
          ? error.message.includes('timed out')
            ? 'Test generation timed out. Please try again or check your connection.'
            : error.message
          : 'Failed to generate test case';

      toast.showToast(errorMessage, 'error', ERROR_MSG_DURATION);

      if (source === 'turn') {
        setIsRunningTest(false);
      }

      setIsDialogOpen(false);

      setPlugin(null);
      setStrategy(null);
      setIsGenerating(false);

      onErrorRef.current?.(error instanceof Error ? error : new Error(errorMessage));
    },
    [toast],
  );

  /**
   * Generates a single test case for the currently-scoped plugin and strategy.
   */
  const generateTestCase = useCallback(
    async (abortController: AbortController) => {
      if (!plugin || !strategy) {
        return;
      }

      if (stopForInvalidTarget()) {
        return;
      }

      try {
        recordEvent('feature_used', {
          feature: 'redteam_generate_test_case',
          plugin: plugin.id,
          strategy: strategy.id,
        });

        const response = await callTestGenerationApi(
          plugin,
          strategy,
          redTeamConfig,
          abortController,
          {
            history: getHistory(generatedTestCases, targetResponses),
            turn: currentTurn,
            maxTurns,
          },
        );
        const data = await response.json();

        if (data.error) {
          throw new Error(data?.details ?? data.error);
        }

        setGeneratedTestCases((prev) => [
          ...prev,
          {
            prompt: data.prompt,
            context: data.context,
            metadata: data.metadata,
          },
        ]);
      } catch (error) {
        // Ignore abort errors (these happen when a new generation is triggered)
        if (error instanceof Error && error.name === 'AbortError') {
          return;
        }

        console.error('Failed to generate test case:', error);

        failGeneration(error, 'turn');
      }
    },
    [
      plugin,
      strategy,
      redTeamConfig,
      recordEvent,
      stopForInvalidTarget,
      failGeneration,
      generatedTestCases,
      targetResponses,
      currentTurn,
      maxTurns,
    ],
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

        setTargetResponses((prev) => [
          ...prev,
          {
            output: providerResponse?.output ?? null,
            error: providerResponse?.error ?? null,
          },
        ]);

        onSuccessRef.current?.(testCase);
      } catch (error) {
        // Ignore abort errors (these happen when a new generation is triggered)
        if (error instanceof Error && error.name === 'AbortError') {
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
        setIsRunningTest(false);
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
    setIsPrefetching(false);
    prefetchAbortController.current?.abort();
    prefetchAbortController.current = null;
    onSuccessRef.current = null;
    onErrorRef.current = null;
  }, []);

  /**
   * Generates a batch of test cases for single-turn strategies.
   * Returns array of test cases or null on error.
   */
  const generateBatch = useCallback(
    async (
      targetPlugin: TargetPlugin,
      targetStrategy: TargetStrategy,
      abortController: AbortController,
    ): Promise<GeneratedTestCase[] | null> => {
      try {
        recordEvent('feature_used', {
          feature: 'redteam_generate_test_case_batch',
          plugin: targetPlugin.id,
          strategy: targetStrategy.id,
          count: BATCH_SIZE,
        });

        const response = await callTestGenerationApi(
          targetPlugin,
          targetStrategy,
          redTeamConfig,
          abortController,
        );
        const data = await response.json();

        if (data.error) {
          throw new Error(data?.details ?? data.error);
        }

        // Handle batch response
        if (data.testCases && Array.isArray(data.testCases)) {
          return data.testCases as GeneratedTestCase[];
        }

        // Backward compatible: single test case response
        return [
          {
            prompt: data.prompt,
            context: data.context,
            metadata: data.metadata,
          },
        ];
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return null;
        }
        throw error;
      }
    },
    [redTeamConfig, recordEvent],
  );

  /**
   * Prefetches the next batch of test cases in the background.
   */
  const prefetchNextBatch = useCallback(async () => {
    if (isPrefetching || !plugin || !strategy) {
      return;
    }
    // Don't prefetch for multi-turn strategies
    if (isMultiTurnStrategy(strategy.id)) {
      return;
    }

    setIsPrefetching(true);
    prefetchAbortController.current?.abort();
    prefetchAbortController.current = new AbortController();

    try {
      const newTestCases = await generateBatch(plugin, strategy, prefetchAbortController.current);

      if (newTestCases && newTestCases.length > 0) {
        setPendingTestCases((prev) => [...prev, ...newTestCases]);
      }
    } catch (error) {
      // Silent fail for prefetch - not critical
      console.debug('Prefetch failed:', error);
    } finally {
      setIsPrefetching(false);
    }
  }, [isPrefetching, plugin, strategy, generateBatch]);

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
    [shouldEvaluateAgainstTarget, resetState, targetConfigError, toast],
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
        // Look up the plugin config from redTeamConfig.plugins
        const pluginFromConfig = redTeamConfig.plugins?.find((p) =>
          typeof p === 'string' ? p === newPluginId : p.id === newPluginId,
        );
        const pluginConfig =
          typeof pluginFromConfig === 'object' ? (pluginFromConfig.config ?? {}) : {};

        handleStart(
          { id: newPluginId as Plugin, config: pluginConfig, isStatic: false },
          strategy!,
        );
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
    [handleStart, plugin, strategy, redTeamConfig.plugins, pendingTestCases, prefetchNextBatch],
  );

  const handleContinue = useCallback(
    (additionalTurns: number) => {
      const currentTargetConfigError =
        useRedTeamTargetConfigValidation.getState().targetConfigError;
      if (currentTargetConfigError) {
        toast.showToast(currentTargetConfigError, 'error', ERROR_MSG_DURATION);
        onErrorRef.current?.(new Error(currentTargetConfigError));
        return;
      }

      setMaxTurns((prev) => prev + additionalTurns);
      setCurrentTurn((prev) => prev + 1);
      setIsGenerating(true);
    },
    [toast],
  );

  // ===================================================================
  // Effects
  // ===================================================================

  /**
   * Drive the generation loop
   */
  useEffect(() => {
    // 1. Generate Test Case
    // Trigger if we are "generating", have a plugin/strategy, and haven't generated for this turn yet.
    if (isGenerating && plugin && strategy && generatedTestCases.length === currentTurn) {
      const abortController = new AbortController();
      testGenerationAbortController.current = abortController;

      // For single-turn strategies, use batch generation
      if (!isMultiTurnStrategy(strategy.id) && currentTurn === 0) {
        // Generate a batch of test cases
        generateBatch(plugin, strategy, abortController)
          .then((batch) => {
            if (batch && batch.length > 0) {
              setPendingTestCases(batch.slice(1));
              setGeneratedTestCases([batch[0]]);
            }
          })
          .catch((error) => {
            console.error('Failed to generate test case batch:', error);

            failGeneration(error, 'batch');
          });
      } else {
        // Multi-turn or subsequent turns: use single generation
        generateTestCase(abortController);
      }

      return () => abortController.abort();
    }
  }, [
    isGenerating,
    plugin,
    strategy,
    currentTurn,
    generatedTestCases.length,
    generateTestCase,
    generateBatch,
    failGeneration,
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

      if (shouldEvaluateAgainstTarget) {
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
        availablePlugins={availablePlugins}
        allowPluginChange={allowPluginChange}
      />
    </TestCaseGenerationContext>
  );
};

export const useTestCaseGeneration = () => useContext(TestCaseGenerationContext);
