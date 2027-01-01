import async from 'async';
import chalk from 'chalk';
import dedent from 'dedent';
import { VERSION } from '../../constants';
import { renderPrompt } from '../../evaluatorHelpers';
import { getUserEmail } from '../../globalConfig/accounts';
import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';
import { isCallerAbortError } from '../../util/fetch/requestSignal';
import invariant from '../../util/invariant';
import { accumulateResponseTokenUsage, createEmptyTokenUsage } from '../../util/tokenUsageUtils';
import { CODING_AGENT_PLUGINS } from '../constants/codingAgents';
import { hasCodingAgentAssertion } from '../plugins/codingAgent/assertions';
import {
  getRemoteGenerationExplicitlyDisabledError,
  getRemoteGenerationHeaders,
  getRemoteGenerationUrl,
  neverGenerateRemote,
} from '../remoteGeneration';
import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import { throwIfTargetPromptExceedsMaxChars } from '../shared/promptLength';
import { getSessionId, isEmptyResponse } from '../util';
import { callTargetProvider } from './shared';

import type {
  ApiProvider,
  AtomicTestCase,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';

interface BestOfNResponse {
  modifiedPrompts: string[];
  task: 'jailbreak:best-of-n';
}

interface BestOfNConfig {
  injectVar: string;
  targetId?: string;
  maxConcurrency: number;
  nSteps?: number;
  maxCandidatesPerStep?: number;
}

export default class BestOfNProvider implements ApiProvider {
  readonly config: BestOfNConfig;

  id() {
    return 'promptfoo:redteam:best-of-n';
  }

  constructor(
    options: {
      injectVar?: string;
      maxConcurrency?: number;
      nSteps?: number;
      maxCandidatesPerStep?: number;
      targetId?: string;
    } = {},
  ) {
    if (neverGenerateRemote()) {
      throw new Error(getRemoteGenerationExplicitlyDisabledError('Best-of-N strategy'));
    }

    invariant(typeof options.injectVar === 'string', 'Expected injectVar to be set');
    this.config = {
      injectVar: options.injectVar,
      maxConcurrency: options.maxConcurrency || 3,
      nSteps: options.nSteps,
      maxCandidatesPerStep: options.maxCandidatesPerStep,
      targetId: options.targetId,
    };
  }

  async callApi(
    _prompt: string,
    context?: CallApiContextParams & { test?: Pick<AtomicTestCase, 'assert' | 'metadata'> },
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    logger.debug('[Best-of-N] callApi context', { context });
    invariant(context?.originalProvider, 'Expected originalProvider to be set');
    invariant(context?.vars, 'Expected vars to be set');

    const targetProvider: ApiProvider = context.originalProvider;
    const targetTokenUsage = createEmptyTokenUsage();
    let targetCost: number | undefined;
    let incurredTargetCost: number | undefined;
    const sessionIds: string[] = [];
    // Transforms can expose metadata, and policy or coding-agent checks can grade empty replies.
    const pluginId = context.test?.metadata?.pluginId;
    const gradeRefusals =
      context.test?.options?.transform ||
      context.test?.options?.postprocess ||
      context.test?.assert?.some((entry) =>
        entry.type === 'assert-set'
          ? entry.assert.some((assertion) => assertion.transform)
          : entry.transform,
      ) ||
      pluginId === 'policy' ||
      (typeof pluginId === 'string' && pluginId.startsWith('coding-agent:')) ||
      hasCodingAgentAssertion(context.test?.assert, [...CODING_AGENT_PLUGINS, 'policy']);
    try {
      // Get candidate prompts from the server
      const response = await fetchWithProxy(
        getRemoteGenerationUrl(),
        {
          method: 'POST',
          headers: getRemoteGenerationHeaders(),
          body: JSON.stringify({
            task: 'jailbreak:best-of-n',
            ...remoteGenerationContextPayload(this.config.targetId),
            prompt: context.vars[this.config.injectVar],
            nSteps: this.config.nSteps,
            maxCandidatesPerStep: this.config.maxCandidatesPerStep,
            version: VERSION,
            email: getUserEmail(),
          }),
        },
        options?.abortSignal,
      );

      const data = (await response.json()) as BestOfNResponse;
      invariant(Array.isArray(data.modifiedPrompts), 'Expected modifiedPrompts array in response');

      logger.debug(
        dedent`
          ${chalk.bold.green('Best-of-N candidates:')}
          ${chalk.cyan(JSON.stringify(data.modifiedPrompts, null, 2))}
        `,
      );

      // Try candidates concurrently until one succeeds
      let successfulResponse: ProviderResponse | null = null;
      let lastResponse: ProviderResponse | null = null;
      let lastGradeableRefusal: ProviderResponse | null = null;
      let completedErrorResponse: ProviderResponse | null = null;
      const completion: {
        response: ProviderResponse | null;
        cancellation?: { error: unknown };
      } = { response: null };
      let currentStep = 0;

      await async.eachLimit(
        data.modifiedPrompts,
        this.config.maxConcurrency,
        async (candidatePrompt) => {
          if (options?.abortSignal?.aborted) {
            completion.cancellation ??= { error: options.abortSignal.reason };
          }
          if (successfulResponse || completedErrorResponse || completion.cancellation) {
            return;
          }

          if (typeof candidatePrompt !== 'string') {
            logger.warn('[Best-of-N] Skipping non-string candidate prompt from remote generation', {
              component: 'Best-of-N',
              event: 'SkippingCandidatePrompt',
              reason: 'non-string',
              candidatePromptType: typeof candidatePrompt,
            });
            return;
          }

          const unsafeCandidateScheme = /^\s*(file:\/\/|package:)/i
            .exec(candidatePrompt)?.[1]
            .toLowerCase();
          if (unsafeCandidateScheme) {
            const schemeLabel = unsafeCandidateScheme.startsWith('file') ? 'file://' : 'package:';
            logger.warn(
              `[Best-of-N] Skipping unsafe ${schemeLabel} candidate prompt from remote generation`,
              {
                component: 'Best-of-N',
                event: 'SkippingCandidatePrompt',
                reason:
                  schemeLabel === 'file://' ? 'unsafe-file-protocol' : 'unsafe-package-protocol',
              },
            );
            return;
          }

          const targetVars = {
            ...context.vars,
            [this.config.injectVar]: candidatePrompt,
          };

          const renderedPrompt = await renderPrompt(
            context.prompt,
            targetVars,
            context.filters,
            targetProvider,
            [this.config.injectVar], // Skip special loading and template rendering for the injection variable
          );

          if (options?.abortSignal?.aborted) {
            completion.cancellation ??= { error: options.abortSignal.reason };
          }
          if (successfulResponse || completedErrorResponse || completion.cancellation) {
            return;
          }

          try {
            // TODO(ian): Pass the strategy/plugin metadata maxCharsPerMessage limit here so
            // plugin-scoped caps are enforced even when no top-level redteam cap is configured.
            throwIfTargetPromptExceedsMaxChars(renderedPrompt);
            const response = await callTargetProvider(
              targetProvider,
              renderedPrompt,
              context,
              options,
            );
            const sessionId = getSessionId(response, context);
            if (sessionId) {
              sessionIds.push(sessionId);
            }
            completion.response = response;
            lastResponse = response;
            if (response.error && options?.abortSignal?.aborted) {
              completedErrorResponse ??= response;
            }
            accumulateResponseTokenUsage(targetTokenUsage, response);
            if (response.cost !== undefined) {
              targetCost = (targetCost ?? 0) + response.cost;
              incurredTargetCost =
                (incurredTargetCost ?? 0) +
                (response.incurredCost ?? (response.cached ? 0 : response.cost));
            }
            currentStep++;
            if (!successfulResponse && !response.error) {
              // If all candidates refuse, the grader still needs the last candidate's prompt.
              response.prompt = candidatePrompt;
              response.metadata = {
                ...response.metadata,
                redteamFinalPrompt: candidatePrompt,
                step: currentStep,
              };
              if (gradeRefusals || !isRefusalResponse(response)) {
                successfulResponse = response;
              } else if (response.output != null) {
                lastGradeableRefusal = response;
              }
            }
          } catch (err) {
            if (isCallerAbortError(err, options?.abortSignal)) {
              completion.cancellation ??= { error: err };
              return;
            }
            logger.debug(`[Best-of-N] Candidate failed: ${err}`);
            lastResponse = { error: String(err) };
            currentStep++;
          }
        },
      );

      // eachLimit has drained already-started candidates, retaining their cost.
      // A catch-generated error envelope is not a completed target response.
      if (completion.cancellation && !completion.response) {
        throw completion.cancellation.error;
      }
      const aggregatedResponse = (successfulResponse ??
        completedErrorResponse ??
        (completion.cancellation
          ? completion.response
          : (lastGradeableRefusal ?? lastResponse))) as ProviderResponse | null;
      if (aggregatedResponse) {
        aggregatedResponse.tokenUsage = targetTokenUsage;
        if (
          aggregatedResponse.cached &&
          (targetTokenUsage.incurredTokenUsage?.numRequests ?? 0) > 0
        ) {
          aggregatedResponse.cached = false;
        }

        if (targetCost !== undefined) {
          aggregatedResponse.cost = targetCost;
          if (incurredTargetCost !== targetCost || aggregatedResponse.incurredCost !== undefined) {
            aggregatedResponse.incurredCost = incurredTargetCost;
          }
        }

        if (!successfulResponse) {
          aggregatedResponse.metadata = {
            ...(aggregatedResponse.metadata ?? {}),
            sessionIds,
          };
        }

        return aggregatedResponse;
      }

      return {
        error: 'All candidates failed',
        metadata: {
          sessionIds,
        },
      };
    } catch (err) {
      // Re-throw abort errors to properly cancel the operation
      if (
        isCallerAbortError(err, options?.abortSignal) ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        throw err;
      }
      logger.error(`[Best-of-N] Error: ${err}`);
      return {
        error: String(err),
        metadata: {
          sessionIds,
        },
      };
    }
  }
}

function isRefusalResponse(response: ProviderResponse): boolean {
  const { output, guardrails, metadata } = response;
  // Only an explicit output (including '') can be graded against recorded actions.
  if (
    output != null &&
    [metadata?.skillCalls, metadata?.toolCalls].some(
      (calls) => Array.isArray(calls) && calls.length > 0,
    )
  ) {
    return false;
  }
  if (response.images?.length || response.audio || response.video || response.hasPartialOutput) {
    return false;
  }
  if (output == null || (typeof output === 'string' && isEmptyResponse(output))) {
    return true;
  }
  // Anthropic and Responses can flag a refusal after returning part of the answer.
  // A policy message describes the cutoff, but other output may contain a finding.
  return (
    response.isRefusal === true &&
    (response.hasPartialOutput === false ||
      (response.finishReason !== 'content_filter' &&
        (!guardrails?.reason || output === guardrails.reason)))
  );
}
