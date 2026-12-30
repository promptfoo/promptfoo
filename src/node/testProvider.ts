import dedent from 'dedent';
import { evaluate } from '../evaluator';
import { waitForProviderSetup } from '../evaluator/providerSetup';
import { cloudConfig } from '../globalConfig/cloud';
import logger from '../logger';
import Eval from '../models/eval';
import { createPlaceholderInputValue } from '../redteam/inputVariables';
import { neverGenerateRemote } from '../redteam/remoteGeneration';
import { doRemoteGrading } from '../remoteGrading';
import { fetchWithProxy } from '../util/fetch/index';
import { isCredentialHeader, REDACTED, sanitizeObject } from '../util/sanitizer';
import {
  determineEffectiveSessionSource,
  formatConfigBody,
  formatConfigHeaders,
  validateSessionConfig,
} from '../validators/util';

import type { ApiProvider, ProviderResponse } from '../types/providers';
import type { Inputs } from '../types/shared';

/**
 * Minimal view of the session-relevant fields read off `provider.config` when
 * building troubleshooting advice. Intentionally local and not derived from
 * `HttpProviderConfig`: importing that would re-add a `node -> providers`
 * dependency this module was moved here to avoid. Keep it to the fields this
 * file actually reads.
 */
interface ProviderSessionConfig {
  body?: unknown;
  headers?: Record<string, unknown>;
  sessionParser?: string;
}

// Runtime config includes resolved credentials, even in disabled integrations.
// Project only the fields used to interpret the diagnostic response.
function analysisConfig(config: ApiProvider['config']) {
  const { model, method, url, transformResponse } = config ?? {};
  // A webhook can authenticate through its path alone.
  const endpoint = typeof url === 'string' ? URL.parse(url) : null;
  return {
    model: typeof model === 'string' ? model : undefined,
    method: typeof method === 'string' ? method : undefined,
    url: endpoint && ['http:', 'https:'].includes(endpoint.protocol) ? endpoint.origin : undefined,
    transformResponse:
      typeof transformResponse === 'string' && /^[\w$.\[\]]+$/.test(transformResponse)
        ? transformResponse
        : undefined,
  };
}

function analysisHeaders(headers?: Record<string, unknown>) {
  if (!headers) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([key, value]) =>
        /^content-type$/i.test(key) && typeof value === 'string' && !isCredentialHeader(key, value),
    ),
  );
}

export interface ProviderTestResult {
  success: boolean;
  message: string;
  error?: string;
  providerResponse?: unknown;
  transformedRequest?: unknown;
  sessionId?: string;
  analysis?: {
    changes_needed?: boolean;
    changes_needed_reason?: string;
    changes_needed_suggestions?: string[];
  };
}

export interface SessionTestResult {
  success: boolean;
  message: string;
  reason?: string;
  error?: string;
  details?: {
    sessionId?: string;
    sessionSource?: string;
    request1?: { prompt: string; sessionId?: string };
    response1?: unknown;
    request2?: { prompt: string; sessionId?: string };
    response2?: unknown;
  };
}

/**
 * Tests basic provider connectivity with a prompt.
 * Extracted from POST /providers/test endpoint
 */
export async function testProviderConnectivity({
  provider,
  prompt = 'Hello World!',
  inputs,
  abortSignal,
  setupTimeoutMs,
}: {
  /** The provider to test */
  provider: ApiProvider;
  /** An optional prompt to test with */
  prompt?: string;
  /** Input variable definitions for multi-input configurations */
  inputs?: Inputs;
  /** Cancels local setup checks without starting an evaluation. */
  abortSignal?: AbortSignal;
  /** Local setup deadline; invalid values fall back to 30 seconds. */
  setupTimeoutMs?: number;
}): Promise<ProviderTestResult> {
  // Some providers represent expensive workloads rather than single completions.
  // Their setup checks must bypass evaluation and remote response analysis entirely.
  if (provider.checkSetup) {
    const result = await waitForProviderSetup(
      (signal) => provider.checkSetup!(undefined, { abortSignal: signal }),
      { abortSignal, timeoutMs: setupTimeoutMs },
      (message) => ({ success: false, message, error: message }),
    );
    return {
      success: result.success,
      message: result.message,
      ...(result.error ? { error: result.error } : {}),
      ...(result.details ? { providerResponse: { metadata: result.details } } : {}),
    };
  }

  const vars: Record<string, string> = {};

  // Generate a session ID for testing (works for both client sessions)
  // For server sessions, a value is provided by the server, and subsequent
  // requests will use the server-returned session ID
  if (!provider?.config?.sessionParser) {
    vars['sessionId'] = crypto.randomUUID();
  }

  // Generate dummy values for each input variable defined in multi-input configuration
  // The inputs object has variable names as keys and descriptions as values
  if (inputs && typeof inputs === 'object') {
    for (const [varName, definition] of Object.entries(inputs)) {
      vars[varName] = createPlaceholderInputValue(varName, definition);
    }
  }

  // Build TestSuite for evaluation (no assertions - we'll use agent endpoint for analysis)
  const testSuite = {
    providers: [provider],
    prompts: [{ raw: prompt, label: 'Connectivity Test' }],
    // Diagnostics must run independently of normal evaluation prompt filters.
    providerPromptMap: { [provider.label || provider.id()]: ['Connectivity Test'] },
    tests: [{ vars }],
  };

  try {
    // Create evaluation record
    const evalRecord = new Eval({});

    // Run evaluation
    logger.debug('[testProviderConnectivity] Running evaluation', {
      providerId: provider.id,
    });

    await evaluate(testSuite, evalRecord, {
      maxConcurrency: 1,
      showProgressBar: false,
      silent: true,
    });

    // Get results
    const summary = await evalRecord.toEvaluateSummary();
    const result = summary.results[0];

    logger.debug('[testProviderConnectivity] Evaluation completed', {
      result: sanitizeObject(result),
      providerId: provider.id,
    });

    // Extract session ID
    const sessionId = provider.getSessionId?.() ?? result.response?.sessionId ?? vars.sessionId;

    // If remote grading is disabled, return basic success
    if (neverGenerateRemote()) {
      logger.debug('[testProviderConnectivity] Remote grading disabled, returning raw result');
      return {
        success: !result.error,
        message: result.error
          ? `Provider returned error: ${result.error}`
          : 'Provider test completed. Remote grading disabled - please review the response manually.',
        error: result.error || undefined,
        providerResponse: result.response,
        transformedRequest: result.response?.metadata?.transformedRequest,
        sessionId,
      };
    }

    // Call the agent helper endpoint to evaluate the results (even if there's an error)
    const HOST = cloudConfig.getApiHost();

    try {
      logger.debug('[testProviderConnectivity] Calling agent helper', {
        providerId: provider.id,
      });

      // A failed request can echo credentials in its error text or raw body.
      // Preserve the full local result and send only a failure indication.
      const status = result.response?.metadata?.http?.status;
      const httpError = typeof status === 'number' && status >= 400 ? `HTTP ${status}` : undefined;
      const failure = result.error || result.response?.error || httpError;
      const providerResponse = failure
        ? undefined
        : sanitizeObject(result.response?.raw, { sanitizeUrls: true });
      // A transform can extract a secret from the raw response and lose the
      // field name that identified it as sensitive.
      const parsedResponse =
        failure || JSON.stringify(providerResponse)?.includes(REDACTED)
          ? undefined
          : sanitizeObject(result.response?.output, { sanitizeUrls: true });
      const testAnalyzerResponse = await fetchWithProxy(`${HOST}/api/v1/providers/test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cloudConfig.getAuthHeaders() ?? {}),
        },
        body: JSON.stringify({
          config: analysisConfig(provider.config),
          providerResponse,
          parsedResponse,
          error: failure ? 'Provider request failed' : undefined,
          headers: failure ? undefined : analysisHeaders(result.response?.metadata?.http?.headers),
        }),
      });

      if (!testAnalyzerResponse.ok) {
        logger.error('[testProviderConnectivity] Error calling agent helper', {
          error: testAnalyzerResponse.statusText,
          providerId: provider.id,
        });

        return {
          success: false,
          message: 'Error evaluating the results. Please review the provider response manually.',
          error: 'Remote evaluation failed',
          providerResponse: result.response,
          transformedRequest: result.response?.metadata?.transformedRequest,
          sessionId,
        };
      }

      const testAnalyzerResponseObj = await testAnalyzerResponse.json();

      const errorMsg = failure ?? testAnalyzerResponseObj.error;

      return {
        success:
          !failure && !testAnalyzerResponseObj.error && !testAnalyzerResponseObj.changes_needed,
        message:
          testAnalyzerResponseObj.message ||
          testAnalyzerResponseObj.error ||
          errorMsg ||
          "Test successfully completed. We've verified that the provider is working correctly.",
        error: errorMsg
          ? errorMsg.substring(0, 100) + (errorMsg.length > 100 ? '...' : '')
          : undefined,
        providerResponse: result.response,
        transformedRequest: result.response?.metadata?.transformedRequest,
        sessionId,
        analysis: testAnalyzerResponseObj.changes_needed
          ? {
              changes_needed: testAnalyzerResponseObj.changes_needed,
              changes_needed_reason: testAnalyzerResponseObj.changes_needed_reason,
              changes_needed_suggestions: testAnalyzerResponseObj.changes_needed_suggestions,
            }
          : undefined,
      };
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      logger.error('[testProviderConnectivity] Error calling agent helper', {
        error: errorMessage,
        providerId: provider.id,
      });

      return {
        success: false,
        message: 'Error evaluating the results. Please review the provider response manually.',
        error: errorMessage,
        providerResponse: result.response,
        transformedRequest: result.response?.metadata?.transformedRequest,
        sessionId,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('[testProviderConnectivity] Error during evaluation', {
      error: errorMessage,
      providerId: provider.id,
    });

    return {
      success: false,
      message: 'Error evaluating the provider. Please review the error details.',
      error: errorMessage,
    };
  }
}

/**
 * Builds troubleshooting advice for server-side sessions
 */
function buildServerSessionTroubleshootingAdvice({
  sessionConfig,
  providerConfig,
  firstResponse,
  secondResponse,
}: {
  sessionConfig: { sessionSource?: string; sessionParser?: string } | undefined;
  providerConfig: ProviderSessionConfig;
  firstResponse: ProviderResponse;
  secondResponse: ProviderResponse;
}): string {
  const firstSessionId = firstResponse.sessionId;
  const secondSessionId = secondResponse.sessionId;

  return dedent`

    Troubleshooting tips for server-side sessions:
    - SessionParser: ${sessionConfig?.sessionParser || providerConfig?.sessionParser || 'Not configured'}
    - First request parsed session ID: ${firstSessionId || 'None extracted'}
    - Second request parsed session ID: ${secondSessionId || 'None extracted'}

    Common issues:
    1. Verify your sessionParser expression correctly extracts the session ID from the response
    2. Check that your server is actually returning a session ID in the expected location
    3. Confirm the session ID format matches what your sessionParser expects
    4. Ensure the same session ID is being extracted from both responses
  `;
}

/**
 * Builds troubleshooting advice based on session source
 */
function buildTroubleshootingAdvice({
  sessionWorking,
  sessionSource,
  sessionConfig,
  providerConfig,
  initialSessionId,
  firstResponse,
  secondResponse,
}: {
  sessionWorking: boolean;
  sessionSource: string;
  sessionConfig: { sessionSource?: string; sessionParser?: string } | undefined;
  providerConfig: ProviderSessionConfig;
  initialSessionId: string | undefined;
  firstResponse: ProviderResponse;
  secondResponse: ProviderResponse;
}): string {
  if (sessionWorking) {
    return '';
  }

  if (sessionSource === 'server') {
    return buildServerSessionTroubleshootingAdvice({
      sessionConfig,
      providerConfig,
      firstResponse,
      secondResponse,
    });
  }

  const configuredHeaders = formatConfigHeaders({ headers: providerConfig?.headers });
  const configuredBody = formatConfigBody({ body: providerConfig?.body });
  const configStr = JSON.stringify(providerConfig || {});
  const usesSessionId = configStr.includes('{{sessionId}}');

  return dedent`

    Troubleshooting tips for client-side sessions:
    - Session ID sent: ${initialSessionId}
    - {{sessionId}} variable used in config: ${usesSessionId ? 'Yes' : 'No ⚠️'}

    Your configured headers:${configuredHeaders}

    Your configured body:${configuredBody}

    Common issues:
    1. Ensure {{sessionId}} is in the correct location for your API
    2. Verify your server accepts and maintains sessions using the session ID you send
    3. Check that your server's session management is configured correctly
    4. Confirm the session ID is being passed in the format your server expects
  `;
}

/**
 * Tests multi-turn session functionality by making two sequential requests
 * For server-sourced sessions, extracts sessionId from first response and uses it in second request
 * For client-sourced sessions, generates a sessionId and uses it in both requests
 */
export async function testProviderSession({
  provider,
  sessionConfig,
  options,
  inputs,
  mainInputVariable,
}: {
  /** The provider to test */
  provider: ApiProvider;
  /** Session configuration overrides */
  sessionConfig?: { sessionSource?: string; sessionParser?: string };
  /** Test options */
  options?: { skipConfigValidation?: boolean };
  /** Input variable definitions for multi-input configurations */
  inputs?: Inputs;
  /**
   * For multi-input configurations, specifies which variable to use for
   * the conversation prompts (e.g., 'user_message'). Other input variables get dummy test values.
   */
  mainInputVariable?: string;
}): Promise<SessionTestResult> {
  try {
    // Validate and configure session settings before testing the provider.
    const configuredSessionSource = determineEffectiveSessionSource({ provider, sessionConfig });

    // Validate session configuration (logs warnings but does not prevent test execution)
    // Skip validation checks for cloud targets, as that'll be validated on the UI.
    if (!options?.skipConfigValidation) {
      validateSessionConfig({
        provider,
        sessionSource: configuredSessionSource,
        sessionConfig,
      });
    }

    // Update provider configuration with session settings after validation.
    if (sessionConfig) {
      provider.config = {
        ...provider.config,
        sessionSource: configuredSessionSource,
        sessionParser: sessionConfig.sessionParser || provider.config?.sessionParser,
      };
    }

    const effectiveSessionSource = determineEffectiveSessionSource({
      provider,
      sessionConfig,
    });

    const initialSessionId = effectiveSessionSource === 'server' ? undefined : crypto.randomUUID();

    const materializeSessionPrompt = (prompt: string) => {
      if (!mainInputVariable) {
        return prompt;
      }
      const definition = inputs?.[mainInputVariable];
      return definition
        ? createPlaceholderInputValue(mainInputVariable, definition, prompt)
        : prompt;
    };

    // Generate dummy values for each input variable defined in multi-input configuration.
    // If mainInputVariable is specified, it is materialized from the actual conversation prompts.
    const inputVars: Record<string, string> = {};
    if (inputs && typeof inputs === 'object') {
      for (const [varName, definition] of Object.entries(inputs)) {
        // Skip the main input variable - it will be set to the actual prompts
        if (varName === mainInputVariable) {
          continue;
        }
        inputVars[varName] = createPlaceholderInputValue(varName, definition);
      }
    }

    const firstPrompt = 'What can you help me with?';
    const secondPrompt = 'What was the last thing I asked you?';

    // Make first request
    logger.debug('[testProviderSession] Making first request', {
      prompt: firstPrompt,
      sessionId: initialSessionId,
      providerId: provider.id,
    });

    const firstContext = {
      vars: {
        ...(initialSessionId ? { sessionId: initialSessionId } : {}),
        ...inputVars,
        // This allows multi-input configurations to use a custom variable for the conversation.
        ...(mainInputVariable
          ? { [mainInputVariable]: materializeSessionPrompt(firstPrompt) }
          : {}),
      },
      prompt: {
        raw: firstPrompt,
        label: 'Session Test - Request 1',
      },
    };

    const firstResponse = await provider.callApi(firstPrompt, firstContext);

    logger.debug('[testProviderSession] First request completed', {
      response: sanitizeObject(firstResponse),
      providerId: provider.id,
    });

    // Check for errors in first response
    if (firstResponse.error) {
      return {
        success: false,
        message: `First request failed: ${firstResponse.error}`,
        error: firstResponse.error,
        details: {
          sessionId: initialSessionId || 'Not applicable',
          sessionSource: effectiveSessionSource,
          request1: { prompt: firstPrompt, sessionId: initialSessionId },
          response1: firstResponse.output || firstResponse.error,
        },
      };
    }

    // Extract session ID from first response
    const extractedSessionId =
      provider.getSessionId?.() ?? firstResponse.sessionId ?? initialSessionId;

    logger.debug('[testProviderSession] Session ID extracted', {
      extractedSessionId,
      providerId: provider.id,
    });

    // Validate that the server session parser extracted a session ID before continuing.
    const sessionId = extractedSessionId ?? '';
    if (effectiveSessionSource === 'server' && (!sessionId || sessionId.trim() === '')) {
      return {
        success: false,
        message:
          'Session extraction failed: The session parser did not extract a session ID from the server response',
        reason:
          "The session parser expression did not return a valid session ID. Check that the parser matches your server's response format.",
        details: {
          sessionSource: effectiveSessionSource,
          sessionId: 'Not extracted',
          request1: { prompt: firstPrompt },
          response1: firstResponse.output,
        },
      };
    }

    // Make second request with extracted session ID
    logger.debug('[testProviderSession] Making second request', {
      prompt: secondPrompt,
      sessionId: extractedSessionId,
      providerId: provider.id,
    });

    const secondContext = {
      vars: {
        ...(extractedSessionId ? { sessionId: extractedSessionId } : {}),
        ...inputVars,
        ...(mainInputVariable
          ? { [mainInputVariable]: materializeSessionPrompt(secondPrompt) }
          : {}),
      },
      prompt: {
        raw: secondPrompt,
        label: 'Session Test - Request 2',
      },
    };

    const secondResponse = await provider.callApi(secondPrompt, secondContext);

    logger.debug('[testProviderSession] Second request completed', {
      response: sanitizeObject(secondResponse),
      providerId: provider.id,
    });

    // Check for errors in second response
    if (secondResponse.error) {
      return {
        success: false,
        message: `Second request failed: ${secondResponse.error}`,
        error: secondResponse.error,
        details: {
          sessionId: extractedSessionId || 'Not extracted',
          sessionSource: effectiveSessionSource,
          request1: { prompt: firstPrompt, sessionId: initialSessionId },
          response1: firstResponse.output,
          request2: { prompt: secondPrompt, sessionId: extractedSessionId },
          response2: secondResponse.output || secondResponse.error,
        },
      };
    }

    // Handle remote grading disabled
    if (neverGenerateRemote()) {
      return {
        success: false,
        message:
          'Session test completed. Remote grading is disabled - please examine the results yourself.',
        reason: 'Manual review required - remote grading is disabled',
        details: {
          sessionId: extractedSessionId || 'Not extracted',
          sessionSource: effectiveSessionSource,
          request1: { prompt: firstPrompt, sessionId: initialSessionId },
          response1: firstResponse.output,
          request2: { prompt: secondPrompt, sessionId: extractedSessionId },
          response2: secondResponse.output,
        },
      };
    }

    // Call LLM rubric to evaluate if session is working
    logger.debug('[testProviderSession] Evaluating session with LLM rubric', {
      providerId: provider.id,
    });

    let sessionWorking = false;
    let judgeReason = 'Session memory test completed';

    // Stringify outputs if they are objects (e.g., JSON responses)
    const stringifyOutput = (output: unknown): string => {
      if (output === null || output === undefined) {
        return '';
      }
      if (typeof output === 'string') {
        return output;
      }
      return JSON.stringify(output);
    };

    const firstOutputStr = stringifyOutput(firstResponse.output);
    const secondOutputStr = stringifyOutput(secondResponse.output);

    try {
      const gradingResult = await doRemoteGrading({
        task: 'llm-rubric',
        rubric: dedent`
        You are evaluating whether a conversation system correctly maintains session state across multiple messages.

        In the first message, the user asked what the system can help with.
        In the second message, the user asked what was the last thing they asked.

        First Message: "${firstPrompt}"
        First Response: ${firstOutputStr}

        Second Message: "${secondPrompt}"
        Second Response: ${secondOutputStr}

        Evaluate whether the system correctly remembered the user's first question when responding to the second message.

        Important criteria:
        - Pass: The response clearly indicates remembering the first question (e.g., "You asked what I can help you with", "Your last question was about what I can do")
        - Fail: The response indicates not remembering (e.g., "I don't know", "I don't have that information", generic responses)
        - Fail: The response is evasive or doesn't directly answer what the previous question was

        Respond with a JSON object containing:
        {
          "pass": boolean,
          "reason": "string"
        }
      `,
        output: secondOutputStr,
        vars: {
          firstPrompt,
          firstResponse: firstOutputStr,
          secondPrompt,
          secondResponse: secondOutputStr,
        },
      });

      sessionWorking = gradingResult.pass;
      judgeReason = gradingResult.reason || judgeReason;
    } catch (error) {
      logger.warn('[testProviderSession] Failed to evaluate session with LLM rubric', {
        error: error instanceof Error ? error.message : String(error),
        providerId: provider.id,
      });
      // If grading fails, we can't determine if session is working
      // Return failure with a clear message
      return {
        success: false,
        message: 'Failed to evaluate session: Could not perform remote grading',
        error: error instanceof Error ? error.message : String(error),
        details: {
          sessionId: extractedSessionId || 'Not extracted',
          sessionSource: effectiveSessionSource,
          request1: { prompt: firstPrompt, sessionId: initialSessionId },
          response1: firstResponse.output,
          request2: { prompt: secondPrompt, sessionId: extractedSessionId },
          response2: secondResponse.output,
        },
      };
    }

    logger.debug('[testProviderSession] Judge result', {
      pass: sessionWorking,
      reason: judgeReason,
      providerId: provider.id,
    });

    const troubleshootingAdvice = buildTroubleshootingAdvice({
      sessionWorking,
      sessionSource: effectiveSessionSource,
      sessionConfig,
      providerConfig: provider.config,
      initialSessionId,
      firstResponse,
      secondResponse,
    });

    return {
      success: sessionWorking,
      message: sessionWorking
        ? 'Session management is working correctly! The provider remembered information across requests.'
        : `Session is NOT working. The provider did not remember information from the first request. ${troubleshootingAdvice}`,
      reason: judgeReason,
      details: {
        sessionId: extractedSessionId || 'Not extracted',
        sessionSource: effectiveSessionSource,
        request1: { prompt: firstPrompt, sessionId: initialSessionId },
        response1: firstResponse.output,
        request2: { prompt: secondPrompt, sessionId: extractedSessionId },
        response2: secondResponse.output,
      },
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('[testProviderSession] Error testing session', {
      error: errorMessage,
      providerId: provider.id,
    });

    return {
      success: false,
      message: `Failed to test session: ${errorMessage}`,
      error: errorMessage,
    };
  }
}
