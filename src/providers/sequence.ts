import logger from '../logger';
import {
  getProviderCallExecutionContext,
  getTargetResponseRecord,
  type TargetResponseMetadata,
  withProviderCallExecutionContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';
import invariant from '../util/invariant';
import { getNunjucksEngine } from '../util/templates';
import { accumulateResponseTokenUsage, createEmptyTokenUsage } from '../util/tokenUsageUtils';
import { getCallerAbortError, isCallerAbortError } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

interface SequenceProviderConfig {
  inputs: string[];
  separator?: string;
}

function createChildResponseMetadata(
  scope: object,
  response: ProviderResponse,
  replacingChild: boolean,
  previousScopes: readonly object[],
  nestedRetainedScopes: readonly object[] = [],
): TargetResponseMetadata {
  // An error response contains only this child, so its enclosing aggregate
  // must keep earlier paid steps and any work omitted by a nested error.
  const retains = [...nestedRetainedScopes, ...(response.error ? previousScopes : [])];
  return {
    scopes: [scope],
    ...(replacingChild || response.error ? { replaces: scope } : {}),
    ...(retains.length > 0 && { retains }),
  };
}

function hasKnownTargetCosts(response: ProviderResponse, metadata?: TargetResponseMetadata) {
  return (
    !metadata?.aggregateOnly && (response.cost !== undefined || response.incurredCost !== undefined)
  );
}

function getRetainedChildScopes(
  response: ProviderResponse,
  reportedResponse: { scope: object; metadata?: TargetResponseMetadata } | undefined,
  reportedScopes: readonly object[],
) {
  const retains = [...(reportedResponse?.metadata?.retains ?? [])];
  if (
    response.error &&
    !reportedResponse?.metadata?.replaces &&
    !reportedResponse?.metadata?.aggregateOnly
  ) {
    // An ordinary terminal error does not cover this invocation's paid prefix.
    // Only its last identical notification is the same return; earlier calls
    // may legitimately reuse that response object.
    retains.push(...reportedScopes.filter((scope) => scope !== reportedResponse?.scope));
  }
  return retains;
}

export class SequenceProvider implements ApiProvider {
  readonly orchestratesTargetTurns = true;
  private readonly sequenceInputs: string[];
  private readonly separator: string;
  private readonly identifier: string;

  constructor({ id, config }: ProviderOptions) {
    invariant(
      config && Array.isArray(config.inputs),
      'Expected sequence provider config to contain an array of inputs',
    );

    const typedConfig = config as SequenceProviderConfig;
    this.sequenceInputs = typedConfig.inputs;
    this.separator = typedConfig.separator || '\n---\n';
    this.identifier = id || 'sequence-provider';
  }

  id() {
    return this.identifier;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    invariant(context?.originalProvider, 'Expected originalProvider to be set');

    const targetProvider = context.originalProvider;
    const executionContext = getProviderCallExecutionContext();
    const isTargetCall = executionContext?.targetProvider === this;
    const onTargetResponse = isTargetCall ? executionContext?.onTargetResponse : undefined;
    const signal = options?.abortSignal ?? executionContext?.abortSignal;
    const responseScope = {};
    const targetResponses: {
      prompt: string;
      response: ProviderResponse;
      metadata?: TargetResponseMetadata;
    }[] = [];
    let published = 0;
    let settled = false;
    let abortFlushScheduled = false;
    let abortFlushStarted = false;
    let completedSequence = false;
    let retainedErrorScopes: readonly object[] | undefined;
    const publishResponses = () => {
      if (settled || !onTargetResponse) {
        return;
      }
      while (published < targetResponses.length) {
        const { prompt: targetPrompt, response, metadata } = targetResponses[published++];
        onTargetResponse(targetPrompt, response, {
          ...metadata,
          scopes: [responseScope, ...(metadata?.scopes ?? [])],
        });
      }
    };
    const onAbort = () => {
      if (abortFlushScheduled) {
        return;
      }
      abortFlushScheduled = true;
      // Let this turn's Promise reactions finish a successful aggregate before
      // publishing its children, but run before the scheduler's setImmediate abort.
      queueMicrotask(() => {
        process.nextTick(() => {
          if (settled) {
            return;
          }
          abortFlushStarted = true;
          publishResponses();
        });
      });
    };
    const callSequence = async () => {
      const nunjucks = getNunjucksEngine(context.filters);
      const responses: string[] = [];
      const accumulatedTokenUsage = createEmptyTokenUsage();
      const completedChildScopes: object[] = [];

      // Send each input to the original provider
      for (const input of this.sequenceInputs) {
        const renderedInput = nunjucks.renderString(input, {
          ...context?.vars,
          prompt,
        });

        logger.debug(`Sequence provider sending input: ${renderedInput}`);

        const start = targetResponses.length;
        const childScope = {};
        const childExecutionContext = getProviderCallExecutionContext();
        const reportedScopes: object[] = [];
        const returnedResponses = new WeakMap<
          ProviderResponse,
          { scope: object; metadata?: TargetResponseMetadata }
        >();
        const call = () => targetProvider.callApi(renderedInput, context, options);
        const callChild = () => withTargetProviderCall(targetProvider, call);
        const invokeChild = isTargetCall ? callChild : call;
        const response = onTargetResponse
          ? await withProviderCallExecutionContext(
              {
                ...childExecutionContext,
                onTargetResponse: (prompt, response, metadata) => {
                  const scope = {};
                  reportedScopes.push(scope);
                  returnedResponses.set(response, { scope, metadata });
                  childExecutionContext?.onTargetResponse?.(prompt, response, {
                    ...metadata,
                    scopes: [childScope, scope, ...(metadata?.scopes ?? [])],
                  });
                },
              },
              callChild,
            )
          : await invokeChild();
        if (onTargetResponse) {
          const replacingPublishedChild = start < published;
          const nestedRetainedScopes = getRetainedChildScopes(
            response,
            getTargetResponseRecord(returnedResponses, response),
            reportedScopes,
          );
          const preserveChildCosts =
            !response.error &&
            (response.cost === undefined || response.incurredCost === undefined) &&
            targetResponses
              .slice(start)
              .some(({ response, metadata }) => hasKnownTargetCosts(response, metadata));
          const completedChild = {
            prompt: renderedInput,
            response,
            metadata: createChildResponseMetadata(
              childScope,
              response,
              replacingPublishedChild || preserveChildCosts,
              completedChildScopes,
              nestedRetainedScopes,
            ),
          };
          if (
            replacingPublishedChild ||
            preserveChildCosts ||
            (response.error && nestedRetainedScopes?.length)
          ) {
            // A later full response can add work beyond an already-published
            // partial snapshot. Keep buffered costs and nested error prefixes
            // available for scoped reconciliation by the recorder.
            targetResponses.push(completedChild);
          } else {
            targetResponses.splice(start, targetResponses.length - start, completedChild);
          }
          retainedErrorScopes = completedChild.metadata.retains;
          if (signal?.aborted) {
            if (abortFlushStarted) {
              publishResponses();
            } else {
              onAbort();
            }
          }
        }

        if (response.error) {
          return response;
        }

        responses.push(response.output);
        completedChildScopes.push(childScope);

        accumulateResponseTokenUsage(accumulatedTokenUsage, response);
      }

      completedSequence = true;
      return {
        output: responses.join(this.separator),
        tokenUsage: accumulatedTokenUsage,
      };
    };

    if (!onTargetResponse) {
      return callSequence();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await withProviderCallExecutionContext(
        {
          ...executionContext,
          onTargetResponse: (targetPrompt, response, metadata) => {
            if (settled) {
              return;
            }
            targetResponses.push({ prompt: targetPrompt, response, metadata });
            if (signal?.aborted) {
              if (abortFlushStarted) {
                publishResponses();
              } else {
                onAbort();
              }
            }
          },
        },
        callSequence,
      );
      const hasKnownChildCosts = targetResponses.some(({ response, metadata }) =>
        hasKnownTargetCosts(response, metadata),
      );
      if (completedSequence && (published > 0 || hasKnownChildCosts)) {
        // Reconcile known child costs through the existing recorder, including
        // nested replacements and snapshots published by an earlier abort flush.
        // The successful public response keeps its original costless contract.
        publishResponses();
        onTargetResponse(prompt, response, { scopes: [responseScope], replaces: responseScope });
      } else if (response.error) {
        // A normal error omits earlier completed steps. Keep their snapshots for
        // a later strategy pause, while marking the returned error as represented.
        publishResponses();
        onTargetResponse(prompt, response, {
          scopes: [responseScope],
          aggregateOnly: true,
          ...(retainedErrorScopes && { retains: retainedErrorScopes }),
        });
      }
      return response;
    } catch (error) {
      if (signal && isCallerAbortError(error, signal)) {
        // Completed sequences are recorded by their caller. Only publish the
        // buffered steps when cancellation prevents that final response.
        publishResponses();
        throw getCallerAbortError(signal);
      }
      throw error;
    } finally {
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      targetResponses.length = 0;
    }
  }

  toString() {
    return `[Sequence Provider]`;
  }
}
