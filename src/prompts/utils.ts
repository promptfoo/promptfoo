import invariant from '../util/invariant';
import { VALID_FILE_EXTENSIONS } from './constants';
import { generateIdFromPrompt } from './id';

import type { ApiProvider, Prompt, PromptFunctionContext, VarValue } from '../types/index';

// processPromptFile dispatches only JavaScript/TypeScript and Python extensions
// case-insensitively. Other formats retain the existing literal fallback.
const CASE_INSENSITIVE_EXECUTABLE_EXTENSIONS = [
  '.cjs',
  '.cts',
  '.js',
  '.mjs',
  '.mts',
  '.py',
  '.ts',
];

/**
 * Determines if a string is a valid file path.
 * @param str - The string to check.
 * @returns True if the string is a valid file path, false otherwise.
 */
export function maybeFilePath(str: string): boolean {
  if (typeof str !== 'string') {
    throw new Error(`Invalid input: ${JSON.stringify(str)}`);
  }

  const forbiddenSubstrings = ['\n', 'portkey://', 'langfuse://', 'helicone://'];
  if (forbiddenSubstrings.some((substring) => str.includes(substring))) {
    return false;
  }

  // An extension can end the string or precede the last colon in a reference like prompts.py:generate.
  const lastColon = str.lastIndexOf(':');
  const lowerStr = str.toLowerCase();
  const lowerLastColon = lowerStr.lastIndexOf(':');
  return (
    str.startsWith('file://') ||
    VALID_FILE_EXTENSIONS.some((ext) => str.endsWith(ext) || str.endsWith(ext, lastColon)) ||
    CASE_INSENSITIVE_EXECUTABLE_EXTENSIONS.some(
      (ext) => lowerStr.endsWith(ext) || lowerStr.endsWith(ext, lowerLastColon),
    ) ||
    str.charAt(str.length - 3) === '.' ||
    str.charAt(str.length - 4) === '.' ||
    str.includes('*') ||
    str.includes('/') ||
    str.includes('\\')
  );
}

/**
 * Normalizes the input prompt to an array of prompts, rejecting invalid and empty inputs.
 * @param promptPathOrGlobs - The input prompt.
 * @returns The normalized prompts.
 * @throws If the input is invalid or empty.
 */
export function normalizeInput(
  promptPathOrGlobs: string | (string | Partial<Prompt>)[] | Record<string, string>,
): Partial<Prompt>[] {
  if (
    !promptPathOrGlobs ||
    ((typeof promptPathOrGlobs === 'string' || Array.isArray(promptPathOrGlobs)) &&
      promptPathOrGlobs.length === 0)
  ) {
    throw new Error(`Invalid input prompt: ${JSON.stringify(promptPathOrGlobs)}`);
  }
  if (typeof promptPathOrGlobs === 'string') {
    return [
      {
        raw: promptPathOrGlobs,
      },
    ];
  }
  if (Array.isArray(promptPathOrGlobs)) {
    return promptPathOrGlobs.map((promptPathOrGlob, _index) => {
      if (typeof promptPathOrGlob === 'string') {
        return {
          raw: promptPathOrGlob,
        };
      }
      return {
        raw: promptPathOrGlob.raw || promptPathOrGlob.id,
        ...promptPathOrGlob,
      };
    });
  }

  if (typeof promptPathOrGlobs === 'object' && Object.keys(promptPathOrGlobs).length) {
    /* NOTE: This format is considered legacy and has been deprecated. Example:
      {
        'prompts.txt': 'foo1',
        'prompts.py': 'foo2',
      }
      */
    return Object.entries(promptPathOrGlobs).map(([raw, key]) => ({
      label: key,
      raw,
    }));
  }
  // numbers, booleans, etc
  throw new Error(`Invalid input prompt: ${JSON.stringify(promptPathOrGlobs)}`);
}

/**
 * Generates a hash identifier for a prompt.
 * This is an alias for generateIdFromPrompt for backward compatibility.
 *
 * @param prompt - The prompt to hash
 * @returns A SHA-256 hash string
 */
export function hashPrompt(prompt: Prompt): string {
  return generateIdFromPrompt(prompt);
}

export interface ScriptPromptInput<Config = unknown> {
  vars: Record<string, VarValue>;
  provider?: ApiProvider;
  config?: Config;
}

/** Pass provider identity to the script while the live provider stays in Node. */
export function toScriptContext(context: ScriptPromptInput): PromptFunctionContext {
  const provider = context?.provider;
  invariant(provider?.id, 'provider.id is required');
  return {
    vars: context.vars,
    provider: {
      id: typeof provider.id === 'function' ? provider.id() : provider.id,
      label: provider.label,
    },
    config: context.config ?? {},
  };
}
