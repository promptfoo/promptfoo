import { importModule } from '../../esm';
import invariant from '../../util/invariant';

import type { ApiProvider, Prompt, PromptFunctionContext, VarValue } from '../../types/index';

export const transformContext = (
  context: {
    vars: Record<string, VarValue>;
    provider?: ApiProvider;
    config?: Record<string, unknown>;
  },
  config = context.config ?? {},
): PromptFunctionContext => {
  invariant(context.provider, 'Provider is required');
  return {
    // Forward vars lazily so the evaluator can distinguish a fixed template
    // from a result that may contain data copied by the user function.
    get vars() {
      return context.vars;
    },
    set vars(value) {
      context.vars = value;
    },
    provider: { id: context.provider.id(), label: context.provider.label },
    config,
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
  return [
    {
      raw: String(promptFunction),
      label: prompt.label
        ? prompt.label
        : functionName
          ? `${labelPath}:${functionName}`
          : labelPath,
      function: (context) => promptFunction(transformContext(context, prompt.config)),
      config: prompt.config ?? {},
    },
  ];
}
