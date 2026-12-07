import logger from '../logger';
import {
  getProviderCallExecutionContext,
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
    const targetResponses: { prompt: string; response: ProviderResponse }[] = [];
    let published = 0;
    let settled = false;
    let abortFlushScheduled = false;
    let abortFlushStarted = false;
    const publishResponses = () => {
      if (settled || !onTargetResponse) {
        return;
      }
      while (published < targetResponses.length) {
        const { prompt: targetPrompt, response } = targetResponses[published++];
        onTargetResponse(targetPrompt, response);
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

      // Send each input to the original provider
      for (const input of this.sequenceInputs) {
        const renderedInput = nunjucks.renderString(input, {
          ...context?.vars,
          prompt,
        });

        logger.debug(`Sequence provider sending input: ${renderedInput}`);

        const start = targetResponses.length;
        const call = () => targetProvider.callApi(renderedInput, context, options);
        const response = isTargetCall
          ? await withTargetProviderCall(targetProvider, call)
          : await call();
        if (onTargetResponse && start >= published) {
          // A completed child response includes its nested work. Replace only
          // snapshots that have not already been published during cancellation.
          targetResponses.splice(start, targetResponses.length - start, {
            prompt: renderedInput,
            response,
          });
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

        accumulateResponseTokenUsage(accumulatedTokenUsage, response);
      }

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
      return await withProviderCallExecutionContext(
        {
          ...executionContext,
          onTargetResponse: (targetPrompt, response) => {
            if (settled) {
              return;
            }
            targetResponses.push({ prompt: targetPrompt, response });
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
