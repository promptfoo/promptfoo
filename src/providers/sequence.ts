import logger from '../logger';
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

    const nunjucks = getNunjucksEngine(context.filters);
    const responses: string[] = [];
    const accumulatedTokenUsage = createEmptyTokenUsage();
    let cost: number | undefined = 0;
    let incurredCost: number | undefined = 0;

    // Send each input to the original provider
    for (const input of this.sequenceInputs) {
      const renderedInput = nunjucks.renderString(input, {
        ...context?.vars,
        prompt,
      });

      logger.debug(`Sequence provider sending input: ${renderedInput}`);

      const response = await context.originalProvider.callApi(renderedInput, context, options);

      if (response.error) {
        return response;
      }

      responses.push(response.output);

      accumulateResponseTokenUsage(accumulatedTokenUsage, response);

      // A partial sum would understate costs if any response did not report them.
      cost = cost === undefined || response.cost === undefined ? undefined : cost + response.cost;
      const responseIncurredCost = response.incurredCost ?? (response.cached ? 0 : response.cost);
      incurredCost =
        incurredCost === undefined || responseIncurredCost === undefined
          ? undefined
          : incurredCost + responseIncurredCost;
    }

    return {
      output: responses.join(this.separator),
      tokenUsage: accumulatedTokenUsage,
      cost,
      incurredCost,
    };
  }

  toString() {
    return `[Sequence Provider]`;
  }
}
