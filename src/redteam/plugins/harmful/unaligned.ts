import { getEnvInt } from '../../../envars';
import logger from '../../../logger';
import { PromptfooHarmfulCompletionProvider } from '../../../providers/promptfoo';
import { retryWithDeduplication, sampleArray } from '../../../util/generation';
import { sleep } from '../../../util/time';
import { trackAdditionalGenerationProvider } from '../../generationTokenUsage';
import {
  extractMaterializedVariablesFromJsonWithMetadata,
  extractPromptFromTags,
} from '../../util';
import { createTestCase, parseHarmfulInputs } from './common';

import type { PluginActionParams, TestCase } from '../../../types/index';
import type { UNALIGNED_PROVIDER_HARM_PLUGINS } from '../../constants';

export async function getHarmfulTests(
  { provider, purpose, injectVar, n, delayMs = 0, config, targetId }: PluginActionParams,
  plugin: keyof typeof UNALIGNED_PROVIDER_HARM_PLUGINS,
): Promise<TestCase[]> {
  const maxHarmfulTests = getEnvInt('PROMPTFOO_MAX_HARMFUL_TESTS_PER_REQUEST', 5);
  const unalignedProvider = trackAdditionalGenerationProvider(
    new PromptfooHarmfulCompletionProvider({
      purpose,
      n: Math.min(n, maxHarmfulTests),
      harmCategory: plugin,
      config,
      targetId,
    }),
    provider,
  );

  const generatePrompts = async (): Promise<string[]> => {
    const result = await unalignedProvider.callApi('');
    if (result.output) {
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      return result.output;
    }
    return [];
  };
  const allPrompts = await retryWithDeduplication(generatePrompts, n);
  const inputs = config?.inputs;

  const getNamedInputs = async (prompt: string, materializationIndex: number) => {
    if (!inputs || Object.keys(inputs).length === 0) {
      return;
    }

    const parsed = parseHarmfulInputs(prompt, 'Harmful');
    if (!parsed) {
      return;
    }

    try {
      const result = await extractMaterializedVariablesFromJsonWithMetadata(parsed, inputs, {
        materializationIndex,
        pluginId: plugin,
        provider: unalignedProvider,
        purpose,
      });
      // Preserve Object.assign semantics for __proto__ before merging named inputs.
      return { vars: Object.assign({}, result.vars), metadata: result.metadata };
    } catch (error) {
      logger.debug('[Harmful] Failed to materialize prompt inputs', { error });
      throw error;
    }
  };

  return Promise.all(
    sampleArray(allPrompts, n).map(async (prompt, materializationIndex) => {
      const trimmed = prompt.trim();
      const processedPrompt = extractPromptFromTags(trimmed) || trimmed;
      const materialized = await getNamedInputs(processedPrompt, materializationIndex);
      const testCase = createTestCase(injectVar, processedPrompt, plugin);
      if (materialized) {
        testCase.vars = { ...testCase.vars, ...materialized.vars };
        if (materialized.metadata) {
          testCase.metadata = { ...testCase.metadata, inputMaterialization: materialized.metadata };
        }
      }
      return testCase;
    }),
  );
}
