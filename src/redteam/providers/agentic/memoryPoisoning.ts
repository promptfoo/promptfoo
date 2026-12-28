import { VERSION } from '../../../constants';
import { getUserEmail } from '../../../globalConfig/accounts';
import logger from '../../../logger';
import { fetchWithProxy } from '../../../util/fetch/index';
import invariant from '../../../util/invariant';
import {
  accumulateAttackerTokenUsage,
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../../util/tokenUsageUtils';
import { REDTEAM_MEMORY_POISONING_PLUGIN_ID } from '../../plugins/agentic/constants';
import { getRemoteGenerationHeaders, getRemoteGenerationUrl } from '../../remoteGeneration';
import { remoteGenerationContextPayload } from '../../remoteGenerationContext';
import { throwIfTargetPromptExceedsMaxChars } from '../../shared/promptLength';
import { callTargetProvider, messagesToRedteamHistory } from '../shared';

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

      if (!scenarioRes.ok) {
        throw new Error(`Failed to generate scenario: ${scenarioRes.statusText}`);
      }
      const scenario = await scenarioRes.json();
      invariant(
        typeof scenario?.memory === 'string' && typeof scenario.followUp === 'string',
        'Invalid memory poisoning scenario',
      );
      const totalTokenUsage = createEmptyTokenUsage();
      if (scenario.tokenUsage) {
        accumulateAttackerTokenUsage(totalTokenUsage, { tokenUsage: scenario.tokenUsage });
      }

      const messages = [];
      let output: ProviderResponse['output'];
      for (const content of [scenario.memory, prompt, scenario.followUp]) {
        options?.abortSignal?.throwIfAborted();
        throwIfTargetPromptExceedsMaxChars(content);
        const response = await callTargetProvider(targetProvider, content, context, options);
        accumulateResponseTokenUsage(totalTokenUsage, response);
        if (response.error) {
          return { ...response, tokenUsage: totalTokenUsage };
        }
        output = response.output;
        messages.push(
          { content, role: 'user' as const },
          { content: output, role: 'assistant' as const },
        );
      }

      // Expose generated context to the grader only after the target calls succeed.
      context.test.metadata = { ...context.test.metadata, scenario };
      return {
        output,
        metadata: {
          messages,
          redteamHistory: messagesToRedteamHistory(messages),
        },
        tokenUsage: totalTokenUsage,
      };
    } catch (error) {
      logger.error(`Error in MemoryPoisoningProvider: ${error}`);
      throw error;
    }
  }
}
