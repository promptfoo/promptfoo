import logger from '../logger';
import {
  getProviderCallExecutionContext,
  type TargetResponseMetadata,
  withProviderCallExecutionContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';
import { getCallerAbortError, isCallerAbortError } from '../util/fetch/requestSignal';
import invariant from '../util/invariant';
import { getNunjucksEngine } from '../util/templates';
import { accumulateResponseTokenUsage, createEmptyTokenUsage } from '../util/tokenUsageUtils';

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
  replacingPublishedChild: boolean,
  previousScopes: readonly object[],
  nestedRetainedScopes: readonly object[] = [],
): TargetResponseMetadata {
  // An error response contains only this child, so its enclosing aggregate
  // must keep earlier paid steps and any work omitted by a nested error.
  const retains = [...nestedRetainedScopes, ...(response.error ? previousScopes : [])];
  return {
    scopes: [scope],
    ...(replacingPublishedChild || response.error ? { replaces: scope } : {}),
    ...(retains.length > 0 && { retains }),
  };
}

export class SequenceProvider implements ApiProvider {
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
      const nunjucks = getNunjucksEngine();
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
        const returnedResponseScopes = new WeakMap<ProviderResponse, readonly object[]>();
        const call = () => targetProvider.callApi(renderedInput, context, options);
        const callChild = () => withTargetProviderCall(targetProvider, call);
        const invokeChild = isTargetCall ? callChild : call;
        const response = onTargetResponse
          ? await withProviderCallExecutionContext(
              {
                ...childExecutionContext,
                onTargetResponse: (prompt, response, metadata) => {
                  if (metadata?.retains) {
                    returnedResponseScopes.set(response, metadata.retains);
                  } else {
                    returnedResponseScopes.delete(response);
                  }
                  childExecutionContext?.onTargetResponse?.(prompt, response, {
                    ...metadata,
                    scopes: [childScope, ...(metadata?.scopes ?? [])],
                  });
                },
              },
              callChild,
            )
          : await invokeChild();
        if (onTargetResponse) {
          const replacingPublishedChild = start < published;
          const completedChild = {
            prompt: renderedInput,
            response,
            metadata: createChildResponseMetadata(
              childScope,
              response,
              replacingPublishedChild,
              completedChildScopes,
              returnedResponseScopes.get(response),
            ),
          };
          if (replacingPublishedChild) {
            // A later full response can add work beyond an already-published
            // partial snapshot, including when this child returns an error.
            targetResponses.push(completedChild);
          } else {
            targetResponses.splice(start, targetResponses.length - start, completedChild);
          }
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
      if (published > 0 && completedSequence) {
        // A later nextTick can fulfill after cancellation has already published
        // children. Replace only this invocation's snapshots with its full usage.
        onTargetResponse(prompt, response, { scopes: [responseScope], replaces: responseScope });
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
