/**
 * Scan Request Building and Execution
 *
 * Handles building scan requests and executing them via the agent client.
 */

import logger from '../../logger';
import { type AgentClient, createAgentClient } from '../../util/agent/agentClient';
import { sleepWithAbort } from '../../util/time';
import type ora from 'ora';

import type { AgentErrorPayload } from '../../types/agent';
import type {
  FileRecord,
  GitMetadata,
  PullRequestContext,
  ScanRequest,
  ScanResponse,
  SocketAuthCredentials,
} from '../../types/codeScan';
import type { Config } from '../config/schema';

// Capacity error detection and retry configuration
const CAPACITY_ERROR_MESSAGE = 'Server at capacity';
const MCP_REQUEST_TIMEOUT_ERROR_MESSAGE = 'MCP error -32001: Request timed out';
const MAX_CAPACITY_ATTEMPTS = 7;
const MAX_MCP_TIMEOUT_ATTEMPTS = 2;
const BASE_DELAY_MS = 1000;

/** Connect the hosted code scanner using the credentials selected by the runner. */
export function connectScanClient(host: string | undefined, auth: SocketAuthCredentials) {
  return createAgentClient({ agent: 'code-scan', host: host || 'https://api.promptfoo.app', auth });
}

/**
 * Options for scan execution
 */
export interface ScanExecutionOptions {
  spinner?: ReturnType<typeof ora>;
  abortController: AbortController;
}

/**
 * Build scan request from inputs
 *
 * @param files - Files to scan
 * @param metadata - Git metadata
 * @param config - Scan configuration
 * @param sessionId - Session ID for scan tracking and cancellation
 * @param pullRequest - Optional PR context
 * @param guidance - Optional custom guidance
 * @returns Scan request object
 */
export function buildScanRequest(
  files: FileRecord[],
  metadata: GitMetadata,
  config: Config,
  sessionId: string,
  pullRequest?: PullRequestContext,
  guidance?: string,
): ScanRequest {
  return {
    files,
    metadata,
    config: {
      minimumSeverity: config.minimumSeverity,
      diffsOnly: config.diffsOnly,
      guidance,
    },
    sessionId, // Always included for scan tracking and cancellation
    pullRequest, // Include PR context if --github-pr flag provided
  };
}

function startHeartbeat(spinner: ReturnType<typeof ora>) {
  let timer: NodeJS.Timeout;
  const pulse = () => {
    spinner.text = 'Still scanning...';
    timer = setTimeout(() => {
      if (spinner.isSpinning) {
        spinner.text = 'Scanning...';
      }
      timer = setTimeout(pulse, 8000);
    }, 4000);
  };
  spinner.text = 'Scanning...';
  timer = setTimeout(pulse, 8000);
  return () => clearTimeout(timer);
}

/** Submit one attempt and release its listeners before a retry can start. */
export async function executeScanRequest(
  client: AgentClient,
  request: ScanRequest,
  options: ScanExecutionOptions,
): Promise<ScanResponse> {
  const { spinner, abortController } = options;
  const { signal } = abortController;
  const { socket } = client;
  if (signal.aborted) {
    throw new Error('cancelled by user');
  }

  return new Promise<ScanResponse>((resolve, reject) => {
    const stopHeartbeat = spinner && startHeartbeat(spinner);
    const cleanup = () => {
      stopHeartbeat?.();
      signal.removeEventListener('abort', onAbort);
      socket.io.off('reconnect_failed', onReconnectFailed);
      socket.off('agent:complete', onComplete);
      socket.off('agent:error', onError);
      socket.off('agent:cancelled', onCancelled);
    };
    const onComplete = (response: unknown) => {
      cleanup();
      resolve(response as ScanResponse);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const onError = (error: AgentErrorPayload) => fail(new Error(error.message || error.type));
    const onCancelled = () => fail(new Error('Scan cancelled by server'));
    const onReconnectFailed = () => fail(new Error('Lost connection to server during scan'));
    const onAbort = () => {
      fail(new Error('cancelled by user'));
      client.cancel();
    };

    try {
      client.onComplete(onComplete);
      client.onError(onError);
      client.onCancelled(onCancelled);
      socket.io.once('reconnect_failed', onReconnectFailed);
      signal.addEventListener('abort', onAbort);
      client.start(request);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * Execute scan request with retry for transient scanner errors
 *
 * When the server is at capacity, it returns "Server at capacity. Please retry."
 * This wrapper retries with exponential backoff + jitter to spread load. Remote
 * MCP request timeouts get one retry because each failed attempt already waited
 * on the server-side request timeout.
 *
 * Capacity backoff schedule: ~1s, ~2s, ~4s, ~8s, ~16s, ~32s (up to 7 attempts, ~63s max)
 * MCP timeout backoff: ~1s (up to 2 attempts)
 *
 * @param client - Connected agent client
 * @param request - Scan request to send
 * @param options - Execution options
 * @returns Promise resolving to scan response
 * @throws Error if scan fails after all retries
 */
export async function executeScanRequestWithRetry(
  client: AgentClient,
  request: ScanRequest,
  options: ScanExecutionOptions,
): Promise<ScanResponse> {
  const { spinner } = options;

  const attemptsByPolicy = new Map<string, number>();

  while (true) {
    try {
      return await executeScanRequest(client, request, options);
    } catch (error) {
      const getRetryPolicy = () => {
        if (error instanceof Error && error.message.includes(CAPACITY_ERROR_MESSAGE)) {
          return {
            key: 'capacity',
            maxAttempts: MAX_CAPACITY_ATTEMPTS,
            status: 'Server busy',
            waitStatus: 'Server busy',
          };
        }

        if (error instanceof Error && error.message.includes(MCP_REQUEST_TIMEOUT_ERROR_MESSAGE)) {
          return {
            key: 'mcp_timeout',
            maxAttempts: MAX_MCP_TIMEOUT_ATTEMPTS,
            status: 'Code scan timed out waiting for repository access',
            waitStatus: 'Repository access timed out',
          };
        }

        return undefined;
      };

      const retryPolicy = getRetryPolicy();

      // Only retry known transient scanner errors, not other failures.
      if (!retryPolicy) {
        throw error;
      }

      // Track attempts per error type so mixed error sequences respect each policy's budget.
      const policyAttempts = (attemptsByPolicy.get(retryPolicy.key) ?? 0) + 1;
      attemptsByPolicy.set(retryPolicy.key, policyAttempts);

      if (policyAttempts >= retryPolicy.maxAttempts) {
        throw error;
      }

      // Exponential backoff with jitter: base * 2^(per-policy attempt) * (0.7 to 1.3)
      const delay = BASE_DELAY_MS * Math.pow(2, policyAttempts - 1) * (0.7 + 0.6 * Math.random());

      logger.debug(
        `${retryPolicy.status}, retrying in ${Math.round(delay / 1000)}s (attempt ${policyAttempts}/${retryPolicy.maxAttempts})`,
      );

      // Update spinner during retry wait (abort-aware)
      if (spinner) {
        const originalText = spinner.text;
        spinner.text = `${retryPolicy.waitStatus}, retrying in ${Math.round(delay / 1000)}s...`;
        await sleepWithAbort(delay, options.abortController.signal);
        spinner.text = originalText;
      } else {
        await sleepWithAbort(delay, options.abortController.signal);
      }
    }
  }
}
