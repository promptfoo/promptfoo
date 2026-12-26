import * as fs from 'fs';

import { PythonShell } from 'python-shell';
import { getEnvString } from '../../envars';
import logger from '../../logger';
import { runPython } from '../../python/pythonUtils';
import { safeJsonStringify } from '../../util/json';
import { promptExportNames } from '../id';
import { type ScriptPromptInput, toScriptContext } from '../utils';
import type { Options as PythonShellOptions } from 'python-shell';

import type { Prompt } from '../../types/index';

/**
 * Python prompt function. Runs a specific function from the python file.
 * @param filePath - Path to the Python file.
 * @param functionName - Function name to execute.
 * @param context - Context for the prompt.
 * @returns The prompts
 */
export const pythonPromptFunction = async (
  filePath: string,
  functionName: string,
  context: ScriptPromptInput,
) => runPython(filePath, functionName, [toScriptContext(context)]);

/**
 * Legacy Python prompt function. Runs the whole python file.
 * @param filePath - Path to the Python file.
 * @param context - Context for the prompt.
 * @returns The prompts
 */
export const pythonPromptFunctionLegacy = async (
  filePath: string,
  context: ScriptPromptInput<Record<string, unknown>>,
): Promise<string> => {
  const transformedContext = toScriptContext(context);
  const env = PythonShell.defaultOptions.env ?? process.env;
  const options: PythonShellOptions = {
    mode: 'text',
    // PythonShell decodes redirected output as UTF-8, even when Python's locale differs.
    env: { ...env, PYTHONIOENCODING: env.PYTHONIOENCODING || 'utf-8' },
    pythonPath: getEnvString('PROMPTFOO_PYTHON', 'python'),
    args: [safeJsonStringify(transformedContext) as string],
  };
  logger.debug(`Executing python prompt script ${filePath}`);
  const results = (await PythonShell.run(filePath, options)).join('\n');
  logger.debug(`Python prompt script ${filePath} returned: ${results}`);
  return results;
};

/**
 * Processes a Python file to extract or execute a function as a prompt.
 * @param filePath - Path to the Python file.
 * @param prompt - The raw prompt data.
 * @param functionName - Optional function name to execute.
 * @returns Array of prompts extracted or executed from the file.
 */
export function processPythonFile(
  filePath: string,
  prompt: Partial<Prompt>,
  functionName: string | undefined,
  labelPath: string = filePath,
): Prompt[] {
  const fileContent = fs.readFileSync(filePath, 'utf-8');
  const label =
    prompt.label ??
    (functionName ? `${labelPath}:${functionName}` : `${labelPath}: ${fileContent}`);
  const promptFunction: Prompt['function'] = functionName
    ? (context) =>
        pythonPromptFunction(filePath, functionName, { ...context, config: prompt.config })
    : (context) => pythonPromptFunctionLegacy(filePath, { ...context, config: prompt.config });
  if (functionName) {
    promptExportNames.set(promptFunction, functionName);
  }
  return [
    {
      raw: fileContent,
      label,
      function: promptFunction,
      config: prompt.config,
    },
  ];
}
