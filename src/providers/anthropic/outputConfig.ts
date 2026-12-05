import type Anthropic from '@anthropic-ai/sdk';

import type { AnthropicMessageOptions, ClaudeEffort } from './types';

type ConfiguredFormat = AnthropicMessageOptions['output_format'] | null;

export interface ClaudeOutputOptions {
  effort?: ClaudeEffort;
  output_format?: ConfiguredFormat;
  output_config?: { effort?: ClaudeEffort | null; format?: ConfiguredFormat };
}

function outputConfigForScope(scope?: ClaudeOutputOptions) {
  return {
    ...(scope && 'effort' in scope && { effort: scope.effort }),
    ...(scope && 'output_format' in scope && { format: scope.output_format }),
    ...scope?.output_config,
  };
}

/** Resolve aliases within each scope, then load only the selected format. */
export function resolveClaudeOutputConfig(
  provider: ClaudeOutputOptions,
  prompt: ClaudeOutputOptions | undefined,
  loadFormat: (
    format: ConfiguredFormat,
    fromPrompt: boolean,
  ) => Anthropic.Messages.OutputConfig['format'],
  extraBody?: AnthropicMessageOptions['extra_body'],
): Anthropic.Messages.OutputConfig | undefined {
  // Raw body overrides replace entire top-level fields after all other options.
  if (extraBody && Object.prototype.hasOwnProperty.call(extraBody, 'output_config')) {
    return extraBody.output_config;
  }
  const promptOutput = outputConfigForScope(prompt);
  const { effort, format } = { ...outputConfigForScope(provider), ...promptOutput };
  if (format === undefined && effort === undefined) {
    return undefined;
  }
  return {
    ...(format !== undefined && { format: loadFormat(format, 'format' in promptOutput) }),
    ...(effort !== undefined && { effort }),
  };
}

/** Parse completed answer text, preserving any unfinished tool turn in the formatted output. */
export function parseStructuredClaudeOutput(
  message: {
    content: { type: string; text?: string }[];
    finalText?: string;
    stop_reason: string | null;
  },
  fallbackOutput: string,
) {
  if (message.stop_reason === 'refusal') {
    return fallbackOutput;
  }
  const hasPendingTools =
    message.stop_reason === 'pause_turn' ||
    message.content.some((block) => block.type === 'tool_use');
  const text = hasPendingTools
    ? ''
    : (message.finalText ??
      message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(''));
  return JSON.parse(text || fallbackOutput);
}
