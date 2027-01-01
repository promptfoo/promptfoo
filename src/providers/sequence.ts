import logger from '../logger';
import { preserveResponseHeaderState } from '../util/fetch/responseHeadersObserver';
import invariant from '../util/invariant';
import { ProviderCosts } from '../util/providerCosts';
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
    let cached = this.sequenceInputs.length > 0;
    const costs = new ProviderCosts();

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

      costs.add(response);
      if (response.error) {
        const result = costs.apply({ ...response, cached, tokenUsage: accumulatedTokenUsage });
        return preserveResponseHeaderState(response, result);
      }
      responses.push(response.output);
    }

    return costs.apply({
      output: responses.join(this.separator),
      cached,
      tokenUsage: accumulatedTokenUsage,
    });
  }

  toString() {
    return `[Sequence Provider]`;
  }
}
