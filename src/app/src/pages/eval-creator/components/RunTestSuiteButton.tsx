import { useEffect, useRef, useState } from 'react';

import { Alert, AlertContent, AlertDescription } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Spinner } from '@app/components/ui/spinner';
import { EVAL_ROUTES } from '@app/constants/routes';
import { useToast } from '@app/hooks/useToast';
import useApiConfig from '@app/stores/apiConfig';
import { useStore } from '@app/stores/evalConfig';
import { callApi } from '@app/utils/api';
import { useLocation, useNavigate } from 'react-router';
import { countTests, getProviderSetup, normalizePromptsForJob } from './setupReadiness';
import type { CreateJobResponse, GetJobResponse } from '@promptfoo/types/api/eval';

const POLL_TIMEOUT_MS = 30_000;

const RunTestSuiteButton = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { config, getTestSuite } = useStore();
  const { showToast } = useToast();
  const { prompts, providers, tests } = config;
  const [isRunning, setIsRunning] = useState(false);
  const [progressPercent, setProgressPercent] = useState(0);
  const [runError, setRunError] = useState<string | null>(null);
  const apiBaseUrl = useApiConfig((state) => state.apiBaseUrl);
  const stop = useRef<() => void>(() => {});

  // biome-ignore lint/correctness/useExhaustiveDependencies: Switching servers invalidates this job and its pending requests.
  useEffect(() => {
    setIsRunning(false);
    setRunError(null);
    return () => stop.current();
  }, [apiBaseUrl]);

  const normalizedPrompts = normalizePromptsForJob(prompts);
  const testCount = countTests(tests);

  const isDisabled =
    isRunning ||
    !getProviderSetup(providers).ready ||
    normalizedPrompts.length === 0 ||
    testCount === 0;

  const runTestSuite = async () => {
    setIsRunning(true);
    setRunError(null);
    setProgressPercent(0);

    const sourceEvalId =
      location.state &&
      typeof location.state === 'object' &&
      'sourceEvalId' in location.state &&
      typeof location.state.sourceEvalId === 'string'
        ? location.state.sourceEvalId
        : undefined;
    const testSuite = {
      ...getTestSuite(),
      prompts: normalizedPrompts,
      ...(sourceEvalId && { sourceEvalId }),
    };

    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    stop.current = () => {
      clearTimeout(timer);
      controller.abort();
    };
    const isCurrent = () => !signal.aborted && apiBaseUrl === useApiConfig.getState().apiBaseUrl;

    const handleRunError = (error: unknown) => {
      if (!isCurrent()) {
        return;
      }

      stop.current();
      const message = error instanceof Error ? error.message : 'An unknown error occurred';
      setIsRunning(false);
      setRunError(message);
      showToast(`An error occurred: ${message}`, 'error');
    };

    try {
      const response = await callApi('/eval/job', {
        signal,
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
      async function poll() {
        if (!isCurrent()) {
          return;
        }
        timer = setTimeout(
          () => handleRunError(new Error('Evaluation progress request timed out')),
          POLL_TIMEOUT_MS,
        );
        try {
          const response = await callApi(`/eval/job/${encodeURIComponent(job.id)}/`, { signal });
          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
          }
          const data: GetJobResponse = await response.json();
          if (!isCurrent()) {
            return;
          }
          clearTimeout(timer);
          if (data.status === 'error') {
            throw new Error(data.logs?.join('\n') || 'Job failed');
          }
          if (data.status === 'complete') {
            setIsRunning(false);
            if (data.evalId) {
              navigate(EVAL_ROUTES.DETAIL(data.evalId));
            }
            return;
          }
          setProgressPercent(data.total === 0 ? 0 : Math.round((data.progress / data.total) * 100));
          timer = setTimeout(poll, 1000);
        } catch (error) {
          handleRunError(error);
        }
      }
      if (isCurrent()) {
        timer = setTimeout(poll, 1000);
      }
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
            {progressPercent.toFixed(0)}% complete
          </span>
        ) : (
          'Run Eval'
        )}
      </Button>
      {runError && (
        <Alert variant="destructive">
          <AlertContent>
            <AlertDescription>{runError}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </div>
  );
};

export default RunTestSuiteButton;
