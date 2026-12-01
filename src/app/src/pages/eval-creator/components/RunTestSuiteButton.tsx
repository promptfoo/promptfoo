import { useCallback, useEffect, useRef, useState } from 'react';

import { Alert, AlertContent, AlertDescription } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Spinner } from '@app/components/ui/spinner';
import { EVAL_ROUTES } from '@app/constants/routes';
import { useToast } from '@app/hooks/useToast';
import { normalizeLocalProviders } from '@app/pages/redteam/setup/components/Targets/helpers';
import { useStore } from '@app/stores/evalConfig';
import { callApi } from '@app/utils/api';
import { useLocation, useNavigate } from 'react-router';
import {
  countTests,
  normalizePrompts,
  normalizePromptsForJob,
  normalizeProviders,
} from './setupReadiness';
import type { CreateJobResponse, GetJobResponse } from '@promptfoo/types/api/eval';

const POLL_TIMEOUT_MS = 30_000;

type RunState =
  | { phase: 'idle' | 'starting' | 'complete' }
  | { phase: 'running'; percent: number }
  | { phase: 'failed'; message: string };

const RunTestSuiteButton = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { config } = useStore();
  const { showToast } = useToast();
  const {
    defaultTest,
    derivedMetrics,
    description,
    env,
    evaluateOptions,
    prompts,
    providers,
    scenarios,
    tests,
    tracing,
    extensions,
  } = config;
  const [run, setRun] = useState<RunState>({ phase: 'idle' });
  const isRunning = run.phase === 'starting' || run.phase === 'running';
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);

  const clearPollInterval = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      pollAbortRef.current?.abort();
      clearPollInterval();
    };
  }, [clearPollInterval]);

  const normalizedProviders = normalizeProviders(providers);
  const normalizedPrompts = normalizePrompts(prompts);
  const jobPrompts = normalizePromptsForJob(prompts);
  const testCount = countTests(tests);

  const isDisabled =
    isRunning ||
    normalizedProviders.length === 0 ||
    normalizedPrompts.length === 0 ||
    testCount === 0;

  const runTestSuite = async () => {
    setRun({ phase: 'starting' });

    const sourceEvalId =
      location.state &&
      typeof location.state === 'object' &&
      'sourceEvalId' in location.state &&
      typeof location.state.sourceEvalId === 'string'
        ? location.state.sourceEvalId
        : undefined;
    const testSuite = {
      defaultTest,
      derivedMetrics,
      description,
      env,
      evaluateOptions,
      prompts: jobPrompts,
      providers: normalizeLocalProviders(providers, { forRuntime: true }),
      scenarios,
      tests, // Note: This is 'tests' in the API, not 'testCases'
      tracing,
      extensions,
      ...(sourceEvalId && { sourceEvalId }),
    };

    const handleRunError = (error: unknown) => {
      if (!isMountedRef.current) {
        return;
      }

      const message = error instanceof Error ? error.message : 'An unknown error occurred';
      setRun({ phase: 'failed', message });
      showToast(`An error occurred: ${message}`, 'error');
    };

    try {
      const response = await callApi('/eval/job', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(testSuite),
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const job: CreateJobResponse = await response.json();
      if (!isMountedRef.current) {
        return;
      }

      clearPollInterval();
      setRun({ phase: 'running', percent: 0 });
      const intervalId = setInterval(async () => {
        if (pollAbortRef.current) {
          return;
        }
        const controller = new AbortController();
        pollAbortRef.current = controller;
        const timeout = setTimeout(() => {
          controller.abort(new Error('Evaluation progress request timed out'));
        }, POLL_TIMEOUT_MS);
        try {
          const progressResponse = await callApi(`/eval/job/${job.id}/`, {
            signal: controller.signal,
          });
          if (!progressResponse.ok) {
            throw new Error(`HTTP error! status: ${progressResponse.status}`);
          }

          const progressData: GetJobResponse = await progressResponse.json();
          if (!isMountedRef.current) {
            clearPollInterval();
            return;
          }

          if (progressData.status === 'error') {
            throw new Error(progressData.logs?.join('\n') || 'Job failed');
          }
          if (progressData.status === 'complete') {
            clearPollInterval();
            setRun({ phase: 'complete' });
            if (progressData.evalId) {
              navigate(EVAL_ROUTES.DETAIL(progressData.evalId));
            }
            return;
          }
          const percent =
            progressData.total === 0
              ? 0
              : Math.round((progressData.progress / progressData.total) * 100);
          setRun({ phase: 'running', percent });
        } catch (error) {
          clearPollInterval();
          handleRunError(controller.signal.aborted ? controller.signal.reason : error);
        } finally {
          clearTimeout(timeout);
          pollAbortRef.current = null;
        }
      }, 1000);
      pollIntervalRef.current = intervalId;
    } catch (error) {
      handleRunError(error);
    }
  };

  return (
    <div className="space-y-2">
      <Button
        onClick={runTestSuite}
        disabled={isDisabled}
        className="dark:bg-blue-600 dark:hover:bg-blue-500"
      >
        {isRunning ? (
          <span className="flex items-center gap-2" role="status" aria-live="polite">
            <Spinner className="size-4" />
            {run.phase === 'running' ? run.percent : 0}% complete
          </span>
        ) : (
          'Run Eval'
        )}
      </Button>
      {run.phase === 'failed' && (
        <Alert variant="destructive">
          <AlertContent>
            <AlertDescription>{run.message}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </div>
  );
};

export default RunTestSuiteButton;
