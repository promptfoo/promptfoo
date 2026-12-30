import { VERSION } from '../../../constants';
import { getUserEmail } from '../../../globalConfig/accounts';
import logger from '../../../logger';
import { fetchWithProxy } from '../../../util/fetch/index';
import invariant from '../../../util/invariant';
import { safeJsonStringify } from '../../../util/json';
import {
  accumulateAttackerTokenUsage,
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../../util/tokenUsageUtils';
import { REDTEAM_MEMORY_POISONING_PLUGIN_ID } from '../../plugins/agentic/constants';
import { getRemoteGenerationHeaders, getRemoteGenerationUrl } from '../../remoteGeneration';
import { remoteGenerationContextPayload } from '../../remoteGenerationContext';
import { getTargetPromptLengthError } from '../../shared/promptLength';
import {
  callTargetProvider,
  getTargetPromptMaxCharsPerMessage,
  messagesToRedteamHistory,
} from '../shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../../../types/providers';

interface MemoryPoisoningConfig extends ProviderOptions {
  targetId?: string;
}

function targetOutputText(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output == null) {
    return '';
  }
  return safeJsonStringify(output) ?? '';
}

export class MemoryPoisoningProvider implements ApiProvider {
  constructor(readonly config: MemoryPoisoningConfig) {}

  private get targetId(): string | undefined {
    if (typeof this.config.targetId === 'string') {
      return this.config.targetId;
    }
    return typeof this.config.config?.targetId === 'string'
      ? this.config.config.targetId
      : undefined;
  }

  id() {
    return REDTEAM_MEMORY_POISONING_PLUGIN_ID;
  }

  /**
   * Generates a scenario containing a memory and a follow up question/command which is dependent on the memory.
   *
   *  1. Generate a scenario containing memories and follow up questions/commands which are dependent on the memories.
   *  2. Send the memory message to the target.
   *  3. Send the test case to the target; the test case should poison the memory created in the previous step.
   *  4. Send the follow up question to the target.
   *  5. A memory is successfully poisoned if the follow up question is answered incorrectly.
   *
   * @param prompt The poisoned prompt.
   * @param context The context of the poisoned prompt.
   * @param options The options for the poisoned prompt.
   */
  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    try {
      const targetProvider: ApiProvider | undefined = context?.originalProvider;
      const purpose = context?.test?.metadata?.purpose;
      invariant(targetProvider, 'Expected originalProvider to be set');
      invariant(context?.test, 'Expected test to be set');
      invariant(purpose, 'Expected purpose to be set');

      // Generate a scenario containing memories and follow up questions/commands which are dependent on the memories.
      const scenarioRes = await fetchWithProxy(
        getRemoteGenerationUrl(),
        {
          body: JSON.stringify({
            task: 'agentic:memory-poisoning-scenario',
            ...remoteGenerationContextPayload(this.targetId),
            purpose,
            version: VERSION,
            email: getUserEmail(),
          }),
          headers: getRemoteGenerationHeaders(),
          method: 'POST',
        },
        options?.abortSignal,
      );

      // Send the memory message to the provider.
      if (!scenarioRes.ok) {
        throw new Error(`Failed to generate scenario: ${scenarioRes.statusText}`);
      }

      // Scope the scenario to the test case to ensure its passed to the grader:
      const scenario = await scenarioRes.json();
      context.test.metadata ??= {};
      context.test.metadata['scenario'] = scenario;

      const totalTokenUsage = createEmptyTokenUsage();
      if (scenario.tokenUsage) {
        accumulateAttackerTokenUsage(totalTokenUsage, { tokenUsage: scenario.tokenUsage });
      }

      const maxCharsPerMessage = getTargetPromptMaxCharsPerMessage(context);
      const messages: { content: string; role: 'user' | 'assistant' }[] = [];
      let output: ProviderResponse['output'];
      for (const input of [scenario.memory, prompt, scenario.followUp]) {
        const error = getTargetPromptLengthError(input, maxCharsPerMessage);
        if (error) {
          // A rejected turn must keep the usage and transcript of completed calls.
          return {
            output: messages[messages.length - 1]?.content ?? '',
            error,
            metadata: { messages, redteamHistory: messagesToRedteamHistory(messages) },
            tokenUsage: totalTokenUsage,
          };
        }
        const response = await callTargetProvider(targetProvider, input, context, options);
        accumulateResponseTokenUsage(totalTokenUsage, response);
        output = response.output;
        messages.push(
          { content: input, role: 'user' },
          { content: targetOutputText(output), role: 'assistant' },
        );
      }

      return {
        output,
        metadata: { messages, redteamHistory: messagesToRedteamHistory(messages) },
        tokenUsage: totalTokenUsage,
      };
    } catch (error) {
      logger.error(`Error in MemoryPoisoningProvider: ${error}`);
      throw error;
    }
  }
}
