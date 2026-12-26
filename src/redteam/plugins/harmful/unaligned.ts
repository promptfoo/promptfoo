import { getEnvInt } from '../../../envars';
import { PromptfooHarmfulCompletionProvider } from '../../../providers/promptfoo';
import { retryWithDeduplication, sampleArray } from '../../../util/generation';
import { sleep } from '../../../util/time';
import { trackAdditionalGenerationProvider } from '../../generationTokenUsage';
import { materializeInputVariablesWithMetadata } from '../../inputVariables';
import { extractInputVarsFromPrompt, extractPromptFromTags } from '../../util';
import { createTestCase } from './common';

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
    if (result.error && result.metadata?.http?.status === 403) {
      throw new Error(result.error);
    }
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

  return Promise.all(
    sampleArray(allPrompts, n).map(async (prompt, materializationIndex) => {
      const trimmed = prompt.trim();
      const processedPrompt = extractPromptFromTags(trimmed) || trimmed;
      const inputVars = extractInputVarsFromPrompt(processedPrompt, inputs);
      const testCase = createTestCase(injectVar, processedPrompt, plugin);
      if (inputs && inputVars) {
        const materialized = await materializeInputVariablesWithMetadata(inputVars, inputs, {
          materializationIndex,
          pluginId: plugin,
          provider: unalignedProvider,
          purpose,
        });
        testCase.vars = { ...testCase.vars, ...materialized.vars };
        testCase.metadata = {
          ...testCase.metadata,
          inputVars,
          ...(materialized.metadata && { inputMaterialization: materialized.metadata }),
        };
      }
      return testCase;
    }),
  );
}
