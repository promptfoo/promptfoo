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
    const targetResponses: { prompt: string; response: ProviderResponse }[] = [];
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
        if (onTargetResponse) {
          // A completed child response already includes its own nested work.
          // Keep it once instead of retaining both child snapshots and its aggregate.
          targetResponses.splice(start, targetResponses.length - start, {
            prompt: renderedInput,
            response,
          });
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
    try {
      return await withProviderCallExecutionContext(
        {
          ...executionContext,
          onTargetResponse: (targetPrompt, response) => {
            targetResponses.push({ prompt: targetPrompt, response });
          },
        },
        callSequence,
      );
    } catch (error) {
      const signal = options?.abortSignal ?? executionContext?.abortSignal;
      if (signal && isCallerAbortError(error, signal)) {
        // Completed sequences are recorded by their caller. Only publish the
        // buffered steps when cancellation prevents that final response.
        for (const { prompt: targetPrompt, response } of targetResponses) {
          onTargetResponse(targetPrompt, response);
        }
        throw getCallerAbortError(signal);
      }
      throw error;
    }
  }

  toString() {
    return `[Sequence Provider]`;
  }
}
