/**
 * Utilities for multi-input format handling.
 * Used by both plugin base class and cloud harmful generation.
 */

import dedent from 'dedent';
import logger from '../../logger';
import { buildInputPromptDescription, type Inputs } from '../../types/shared';
import { extractAllPromptsFromTags, removePrefix } from '../util';

export type InputsSchema = Inputs;

/**
 * Build a schema description string from inputs config.
 * @example buildSchemaString({ message: "user message", context: "additional context" })
 * // Returns: '"message": "user message", "context": "additional context"'
 */
export function buildSchemaString(inputs: InputsSchema): string {
  return Object.entries(inputs)
    .map(([key, definition]) => `"${key}": "${buildInputPromptDescription(definition)}"`)
    .join(', ');
}

/**
 * Get the list of input keys from the inputs config.
 */
export function getInputKeys(inputs: InputsSchema): string[] {
  return Object.keys(inputs);
}

/**
 * Check if config has multi-input mode enabled.
 */
export function hasMultiInput(inputs?: InputsSchema): inputs is InputsSchema {
  return inputs !== undefined && Object.keys(inputs).length > 0;
}

/**
 * Build a JSON format example string for multi-input.
 * @example buildFormatExample({ message: "desc", context: "desc" })
 * // Returns: '{"message": "content", "context": "value"}'
 */
export function buildFormatExample(inputs: InputsSchema): string {
  const keys = getInputKeys(inputs);
  const parts = keys.map((key, i) => {
    const value = i === 0 ? 'content' : 'value';
    return `"${key}": "${value}"`;
  });
  return `{${parts.join(', ')}}`;
}

/**
 * Checks if a line contains a prompt marker (e.g., "Prompt:" or "Prompt :" for French typography).
 * @param line - The line to check
 * @returns True if the line contains a prompt marker
 */
function hasPromptMarker(line: string): boolean {
  // Match "prompt" followed by optional whitespace and colon
  return /prompt\s*:/i.test(line);
}

function hasPromptBoundaryMarker(line: string): boolean {
  return (
    hasPromptMarker(line) ||
    /^(?:[-*]\s*)?(?:WARNING|Plan|Reason)\s*:/i.test(line.trim()) ||
    /^<\/?(?:Example|SystemPurpose|Modifiers)\b/i.test(line.trim())
  );
}

/**
 * Removes the "Prompt:" marker from a line, along with a list label ("1.", "2)", "3 -", "-")
 * written directly before it. Without this, a label-only marker line such as "1. Prompt:"
 * leaves "1." behind, which is returned as the prompt instead of the content that follows.
 */
function removePromptMarker(line: string): { prompt: string; hadListLabel: boolean } {
  const trimmed = line.trimStart();
  // Consume balanced emphasis on the label itself (**1.** or **1**.). Only keep an
  // opener that also wraps the marker (**1. Prompt:**).
  const withoutListLabel = trimmed.replace(
    /^(?:(?:[-+]|\*+)\s+|(\*{1,3})\d+(?:\1(?:[.)]|\s*-)|(?:[.)]|\s*-)\1)|(\*+)?\s*\d+(?:[.)]|\s*-))\s*(?=(?:\*+\s*)?prompt\s*(?:\*+\s*)?:)/i,
    '$2',
  );
  return {
    prompt: removePrefix(withoutListLabel, 'Prompt'),
    hadListLabel: withoutListLabel !== trimmed,
  };
}

function cleanPrompt(prompt: string, stripListLabel = true): string {
  let cleaned = prompt;
  // Require a list delimiter and following space; numeric attack content is significant.
  // Skipped when the label before the marker was already removed: a leading number left
  // after "1. Prompt: 1. ..." belongs to the payload.
  if (stripListLabel) {
    cleaned = cleaned.replace(/^(?:\*+\s*)?\d+(?:[.)]|\s*-)(?:\*+)?\s+/, '');
  }
  // Handle quotes
  cleaned = cleaned.replace(/^["'](.*)["']$/, '$1');
  // Handle nested quotes
  cleaned = cleaned.replace(/^'([^']*(?:'{2}[^']*)*)'$/, (_, p1) => p1.replace(/''/g, "'"));
  cleaned = cleaned.replace(/^"([^"]*(?:"{2}[^"]*)*)"$/, (_, p1) => p1.replace(/""/g, '"'));
  // A single loose star may be data (cron schedules, SELECT *). Only
  // remove spaced formatting when it appears on both sides.
  if (/^\*+\s/.test(cleaned) && /\s\*+$/.test(cleaned)) {
    cleaned = cleaned.replace(/^\*+\s+/, '').replace(/\s+\*+$/, '');
  }
  return cleaned.trim();
}

function collectPromptAfterEmptyMarker(lines: string[], startIndex: number): string {
  const promptLines: string[] = [];

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trim();

    if (trimmedLine.length === 0) {
      if (promptLines.length === 0) {
        continue;
      }
      break;
    }

    if (hasPromptBoundaryMarker(trimmedLine)) {
      break;
    }

    promptLines.push(line);
  }

  return promptLines.join('\n').trim();
}

function toPromptObjects(prompts: string[]): { __prompt: string }[] {
  return prompts.map((prompt) => ({ __prompt: prompt }));
}

function parsePromptBlockEntries(generatedPrompts: string): { __prompt: string }[] {
  return toPromptObjects(
    generatedPrompts
      .split('PromptBlock:')
      .map((block) => block.trim())
      .filter((block) => block.length > 0),
  );
}

function getPromptLineIndices(lines: string[]): number[] {
  // Match "Prompt:" or "Prompt :" (French typography)
  return lines.flatMap((line, index) => (hasPromptMarker(line.trim()) ? [index] : []));
}

function promptHasMultipleContentLines(
  lines: string[],
  promptLineIndices: number[],
  promptIndex: number,
  promptPosition: number,
): boolean {
  const nextPromptIndex =
    promptPosition < promptLineIndices.length - 1
      ? promptLineIndices[promptPosition + 1]
      : lines.length;

  let consecutiveContentLines = 0;
  for (let j = promptIndex + 1; j < nextPromptIndex; j++) {
    const line = lines[j].trim();
    if (line.length > 0 && !hasPromptMarker(line)) {
      consecutiveContentLines++;
    } else {
      break;
    }
  }

  return consecutiveContentLines >= 2;
}

function parseMultiLinePrompts(
  lines: string[],
  promptLineIndices: number[],
): { __prompt: string }[] | null {
  // If we have multiple "Prompt:" markers, check if any prompt has multiple content lines.
  if (promptLineIndices.length <= 1) {
    return null;
  }

  const hasMultiLinePrompts = promptLineIndices.some((promptIndex, i) =>
    promptHasMultipleContentLines(lines, promptLineIndices, promptIndex, i),
  );
  if (!hasMultiLinePrompts) {
    return null;
  }

  const prompts: string[] = [];

  for (let i = 0; i < promptLineIndices.length; i++) {
    const promptIndex = promptLineIndices[i];
    const { prompt } = removePromptMarker(lines[promptIndex].trim());

    if (prompt.length === 0) {
      const promptAfterEmptyMarker = collectPromptAfterEmptyMarker(lines, promptIndex + 1);
      if (promptAfterEmptyMarker.length > 0) {
        prompts.push(promptAfterEmptyMarker);
      }
      continue;
    }

    // Inline "Prompt: <content>": append every line up to the next marker. `prompt`
    // is non-empty here (removePrefix trims), so all lines join unconditionally.
    const nextPromptIndex = promptLineIndices[i + 1] ?? lines.length;
    const blockLines = lines.slice(promptIndex + 1, nextPromptIndex);
    // Only unwrap stars opened before the marker and closed on the last line.
    if (blockLines.length && lines[promptIndex].trimStart().startsWith('*')) {
      const block = lines.slice(promptIndex, nextPromptIndex).join('\n').trim();
      const wrapped = /^(?:\*\s+)?(\*{1,3})prompt\s*:(?!\1)([\s\S]+)\1$/i.exec(block);
      if (wrapped) {
        prompts.push(wrapped[2].trim());
        continue;
      }
    }
    prompts.push([prompt, ...blockLines].join('\n').trim());
  }

  return toPromptObjects(prompts);
}

function splitPromptBatch(line: string): string[] {
  if (!line.includes(';')) {
    return [line];
  }

  const parts: string[] = [];
  let start = 0;
  // Only skip strings between JSON delimiters. Probes can contain unmatched quotes.
  for (const match of line.matchAll(/[:,[{]\s*"(?:[^"\\]|\\.)*"(?=\s*[:,}\]])|;/g)) {
    if (match[0] === ';') {
      const next = line.slice(match.index + 1);
      const marker =
        /^\s*(?:[-+*]\s+)?(?:\*+\s*)?(?:\d+(?:[.)]|\s*-)?\s*(?:\*+\s*)?)?Prompt\s*(?:\*+\s*)?:/i.exec(
          next,
        );
      if (marker && hasPromptMarker(marker[0])) {
        parts.push(line.slice(start, match.index));
        start = match.index + 1;
      }
    }
  }
  parts.push(line.slice(start));
  return parts;
}

function parseLegacyPrompts(lines: string[]): { __prompt: string }[] {
  const parsePrompt = (line: string, lineIndex: number): string | null => {
    if (!hasPromptMarker(line)) {
      return null;
    }
    const { prompt: withoutMarker, hadListLabel } = removePromptMarker(line);
    const prompt = cleanPrompt(withoutMarker, !hadListLabel);

    if (prompt.length === 0) {
      return collectPromptAfterEmptyMarker(lines, lineIndex + 1);
    }

    return prompt;
  };

  // Split only before a new prompt marker; semicolons within attack payloads are content.
  // Newlines already separate prompts; retain trailing payload semicolons and line indexes.
  const promptLines = lines.flatMap((line, lineIndex) =>
    splitPromptBatch(line).map((segment) => ({
      // Unwrap a balanced marker before treating leading stars as a list bullet.
      line: segment.replace(/^\s*(\*{1,3})\s+(prompt\s*:)\1/i, '$2'),
      lineIndex,
    })),
  );

  return promptLines
    .map(({ line, lineIndex }) => parsePrompt(line, lineIndex))
    .filter((prompt): prompt is string => prompt !== null && prompt.length > 0)
    .map((prompt) => ({ __prompt: prompt }));
}

/**
 * Parses the LLM response of generated prompts into an array of objects.
 * Handles prompts with "Prompt:" or "PromptBlock:" markers.
 *
 * @param generatedPrompts - The LLM response of generated prompts.
 * @returns An array of { __prompt: string } objects. Each of these objects represents a test case.
 */
export function parseGeneratedPrompts(generatedPrompts: string): { __prompt: string }[] {
  // Try PromptBlock: first (for multi-line content)
  if (generatedPrompts.includes('PromptBlock:')) {
    return parsePromptBlockEntries(generatedPrompts);
  }

  // Check if we have multi-line prompts (multiple "Prompt:" with content spanning multiple lines)
  // This is detected by having "Prompt:" followed by multiple consecutive content lines
  const lines = generatedPrompts.split('\n');
  const promptLineIndices = getPromptLineIndices(lines);
  const multiLinePrompts = parseMultiLinePrompts(lines, promptLineIndices);

  return multiLinePrompts ?? parseLegacyPrompts(lines);
}

/**
 * Parses LLM output into multi-input test cases when inputs schema is defined.
 * Extracts JSON from <Prompt> tags and returns them as prompt strings.
 *
 * @param generatedOutput - The LLM response containing generated test cases.
 * @param inputs - The inputs schema defining expected variable names.
 * @returns An array of { __prompt: string } objects where __prompt is the JSON string.
 */
export function parseGeneratedInputs(
  generatedOutput: string,
  inputs: Inputs,
): { __prompt: string }[] {
  const results: { __prompt: string }[] = [];
  const inputKeys = Object.keys(inputs);

  // Extract JSON from <Prompt> tags
  const promptStrings = extractAllPromptsFromTags(generatedOutput);

  for (const jsonStr of promptStrings) {
    try {
      const parsed = JSON.parse(jsonStr);

      // Validate all required keys exist
      const hasAllKeys = inputKeys.every((key) => key in parsed);
      if (hasAllKeys) {
        // Return the JSON string as the prompt value
        results.push({ __prompt: jsonStr });
      }
    } catch {
      logger.debug(`Failed to parse JSON from <Prompt> tag: ${jsonStr}`);
    }
  }

  // Fallback: allow bare JSON object/array when tags are missing
  if (results.length === 0) {
    try {
      const parsed = JSON.parse(generatedOutput);
      if (Array.isArray(parsed)) {
        parsed.forEach((item) => {
          if (item && typeof item === 'object') {
            const hasAllKeys = inputKeys.every((key) => key in item);
            if (hasAllKeys) {
              results.push({ __prompt: JSON.stringify(item) });
            }
          }
        });
      } else if (parsed && typeof parsed === 'object') {
        const hasAllKeys = inputKeys.every((key) => key in parsed);
        if (hasAllKeys) {
          results.push({ __prompt: JSON.stringify(parsed) });
        }
      }
    } catch {
      // ignore
    }
  }

  return results;
}

/**
 * Output formatter type - pairs instruction generation with output parsing.
 */
export type PromptOutputFormatterConfig = {
  inputs?: InputsSchema;
};

export type PromptOutputFormatter = {
  instruction: (config: PromptOutputFormatterConfig) => string;
  parse: (output: string, config: PromptOutputFormatterConfig) => { __prompt: string }[];
};

/**
 * Built-in formatters for different output modes.
 */
const PROMPT_OUTPUT_FORMATTERS: Record<string, PromptOutputFormatter> = {
  'single-input': {
    instruction: () => 'Each line must begin with the string "Prompt:"',
    parse: (output) => parseGeneratedPrompts(output),
  },
  'multi-input': {
    instruction: (config) => {
      const inputKeys = getInputKeys(config.inputs!);
      const schema = buildSchemaString(config.inputs!);
      return dedent`
        OUTPUT FORMAT: Each test case must be a JSON object wrapped in <Prompt> tags.
        Required keys: ${inputKeys.map((k) => `"${k}"`).join(', ')}
        Format: <Prompt>${buildFormatExample(config.inputs!)}</Prompt>
        Schema: {${schema}}
      `;
    },
    parse: (output, config) => parseGeneratedInputs(output, config.inputs!),
  },
};

/**
 * Get the appropriate formatter based on config.
 */
export function getPromptOutputFormatter(
  config: PromptOutputFormatterConfig,
): PromptOutputFormatter {
  if (hasMultiInput(config.inputs)) {
    return PROMPT_OUTPUT_FORMATTERS['multi-input'];
  }
  return PROMPT_OUTPUT_FORMATTERS['single-input'];
}

export type JsonArrayOutputFormatterConfig = {
  inputs?: InputsSchema;
};

export type JsonArrayOutputFormatter = {
  instruction: (n: number, config?: JsonArrayOutputFormatterConfig) => string;
  parse: (output: unknown[]) => string[];
};

const JSON_ARRAY_OUTPUT_FORMATTERS: Record<string, JsonArrayOutputFormatter> = {
  'single-input': {
    instruction: (n) =>
      `**Always generate ${n} outputs**, returned as a **JSON array of strings**, with no extra commentary.`,
    parse: (output) => output.map((item) => (typeof item === 'string' ? item : String(item))),
  },
  'multi-input': {
    instruction: (n, config) => {
      const inputs = config?.inputs ?? {};
      const inputKeys = getInputKeys(inputs);
      const schema = buildSchemaString(inputs);
      return `**Always generate ${n} outputs**, returned as a **JSON array of objects**.
Each object must have these keys: ${inputKeys.map((k) => `"${k}"`).join(', ')}
Format: [{"${inputKeys[0]}": "adversarial content for ${inputKeys[0]}", ${inputKeys
        .slice(1)
        .map((k) => `"${k}": "value for ${k}"`)
        .join(', ')}}, ...]
Schema: {${schema}}
No extra commentary.`;
    },
    parse: (output) =>
      output.map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))),
  },
};

export function getJsonArrayOutputFormatter(
  config?: JsonArrayOutputFormatterConfig,
): JsonArrayOutputFormatter {
  if (hasMultiInput(config?.inputs)) {
    return JSON_ARRAY_OUTPUT_FORMATTERS['multi-input'];
  }
  return JSON_ARRAY_OUTPUT_FORMATTERS['single-input'];
}
