import logger from '../logger';
import invariant from '../util/invariant';
import { getNunjucksEngine } from '../util/templates';
import { accumulateResponseTokenUsage, createEmptyTokenUsage } from '../util/tokenUsageUtils';
import { isSafeCost } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

function addCost(total: number | undefined, amount: number | undefined): number | undefined {
  if (total === undefined || !isSafeCost(amount)) {
    return undefined;
  }
  const sum = total + amount;
  return Number.isFinite(sum) ? sum : undefined;
}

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
    let cached = this.sequenceInputs.length > 0;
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

      accumulateResponseTokenUsage(accumulatedTokenUsage, response);
      cached &&= response.cached === true;

      if (response.error && response.metadata?.costIncomplete === true) {
        const { knownCost } = response.metadata;
        return {
          ...response,
          cached,
          tokenUsage: accumulatedTokenUsage,
          cost: undefined,
          incurredCost: addCost(
            incurredCost,
            response.incurredCost ?? (response.cached ? 0 : undefined),
          ),
          metadata: {
            ...response.metadata,
            knownCost: addCost(cost ?? 0, isSafeCost(knownCost) ? knownCost : 0),
          },
        };
      }

      // A failed request without a charge should preserve earlier steps' costs.
      const stepCost = response.cost ?? (response.error && responses.length > 0 ? 0 : undefined);
      cost = addCost(cost, stepCost);
      const responseIncurredCost = response.incurredCost ?? (response.cached ? 0 : stepCost);
      incurredCost = addCost(incurredCost, responseIncurredCost);

      if (response.error) {
        return { ...response, cached, tokenUsage: accumulatedTokenUsage, cost, incurredCost };
      }
      responses.push(response.output);
    }

    return {
      output: responses.join(this.separator),
      cached,
      tokenUsage: accumulatedTokenUsage,
      cost,
      incurredCost,
    };
  }

  toString() {
    return `[Sequence Provider]`;
  }
}
