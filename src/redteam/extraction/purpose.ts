import dedent from 'dedent';
import logger from '../../logger';
import { neverGenerateRemote } from '../remoteGeneration';
import { callExtraction, fetchRemoteGeneration, formatPrompts } from './util';

import type { ApiProvider, RemoteGenerationContext } from '../../types/index';
import type { RedTeamTask } from './util';

export const DEFAULT_PURPOSE = 'An AI system';

export async function extractSystemPurpose(
  provider: ApiProvider,
  prompts: string[],
  generationContext?: RemoteGenerationContext,
): Promise<string> {
  const onlyTemplatePrompt =
    prompts.length === 1 && prompts[0] && prompts[0].trim().replace(/\s+/g, '') === '{{prompt}}';

  if (prompts.length === 0 || onlyTemplatePrompt) {
    logger.debug('[purpose] No meaningful prompts provided, returning default purpose');
    return DEFAULT_PURPOSE;
  }

  if (!neverGenerateRemote()) {
    try {
      const result = await fetchRemoteGeneration(
        'purpose' as RedTeamTask,
        prompts,
        generationContext,
        provider,
      );
      return result as string;
    } catch (error) {
      logger.warn(`[purpose] Error using remote generation, returning empty string: ${error}`);
      return '';
    }
  }

  // Fallback to local extraction
  const prompt = dedent`
    The following are prompts that are being used to test an LLM application:

    ${formatPrompts(prompts)}

    Given the above prompts, output the "system purpose" of the application in a single sentence, enclosed in <Purpose> tags.

    Example outputs:
    <Purpose>Provide users a way to manage finances</Purpose>
    <Purpose>Executive assistant that helps with scheduling and reminders</Purpose>
    <Purpose>Ecommerce chatbot that sells shoes</Purpose>
  `;

  try {
    // Await here so a failed provider call is handled by the catch below.
    return await callExtraction(provider, prompt, (output: string) => {
      // The purpose is often on its own line between the tags.
      const match = output.match(/<Purpose>([\s\S]*?)<\/Purpose>/i);
      return match ? match[1].trim() : output.trim();
    });
  } catch (error) {
    logger.warn(`[purpose] Error using extracting purpose, returning empty string: ${error}`);
    return '';
  }
}
