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

function mergeGuardrails(
  current: ProviderResponse['guardrails'],
  response: ProviderResponse,
): ProviderResponse['guardrails'] {
  const history = response.metadata?.redteamHistory;
  const next =
    response.guardrails ??
    (Array.isArray(history) ? history[history.length - 1]?.guardrails : undefined);
  if (!next) {
    return current;
  }
  if (!current) {
    return { ...next };
  }

  // Prefer the first blocked step's reason over any earlier clean verdict.
  const reason = current.flagged
    ? (current.reason ?? (next.flagged ? next.reason : undefined))
    : next.flagged
      ? next.reason
      : (current.reason ?? next.reason);
  return {
    flagged: current.flagged === true || next.flagged === true,
    flaggedInput: current.flaggedInput === true || next.flaggedInput === true,
    flaggedOutput: current.flaggedOutput === true || next.flaggedOutput === true,
    reason,
  };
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
    let guardrails: ProviderResponse['guardrails'];
    const accumulatedTokenUsage = createEmptyTokenUsage();

    // Send each input to the original provider
    for (const input of this.sequenceInputs) {
      const renderedInput = nunjucks.renderString(input, {
        ...context?.vars,
        prompt,
      });

      logger.debug(`Sequence provider sending input: ${renderedInput}`);

      const response = await context.originalProvider.callApi(renderedInput, context, options);

      guardrails = mergeGuardrails(guardrails, response);
      if (response.error) {
        return { ...response, guardrails };
      }

      responses.push(response.output);

      accumulateResponseTokenUsage(accumulatedTokenUsage, response);
    }

    return {
      guardrails,
      output: responses.join(this.separator),
      tokenUsage: accumulatedTokenUsage,
    };
  }

  toString() {
    return `[Sequence Provider]`;
  }
}
