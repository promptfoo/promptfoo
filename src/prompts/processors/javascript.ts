import { importModule } from '../../esm';
import invariant from '../../util/invariant';
import { promptExportNames } from '../id';

import type { ApiProvider, Prompt, PromptFunctionContext, VarValue } from '../../types/index';

export const transformContext = (context: {
  vars: Record<string, VarValue>;
  provider?: ApiProvider;
  config?: Record<string, unknown>;
}): PromptFunctionContext => {
  invariant(context.provider, 'Provider is required');
  return {
    vars: context.vars,
    provider: { id: context.provider.id(), label: context.provider.label },
    config: context.config ?? {},
  };
};

/**
 * Processes a JavaScript file to import and execute a module function as a prompt.
 * @param filePath - Path to the JavaScript file.
 * @param functionName - Optional function name to execute.
 * @returns Promise resolving to an array of prompts.
 */
export async function processJsFile(
  filePath: string,
  prompt: Partial<Prompt>,
  functionName: string | undefined,
  labelPath: string = filePath,
): Promise<Prompt[]> {
  const promptFunction = await importModule(filePath, functionName);
  const runPrompt: Prompt['function'] = (context) =>
    promptFunction(
      transformContext({
        ...context,
        config: prompt.config ?? {},
      }),
    );
  if (functionName) {
    promptExportNames.set(runPrompt, functionName);
  }
  return [
    {
      raw: String(promptFunction),
      label: prompt.label
        ? prompt.label
        : functionName
          ? `${labelPath}:${functionName}`
          : labelPath,
      function: runPrompt,
      config: prompt.config ?? {},
    },
  ];
}
