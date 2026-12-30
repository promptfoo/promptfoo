import cliState from '../../cliState';
import { MULTI_INPUT_VAR } from '../constants/plugins';

export const MAX_CHARS_PER_MESSAGE_MODIFIER_KEY = 'maxCharsPerMessage';

type ChatMessage = {
  content: string;
  path: string;
  role: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getMaxCharsPerMessage(limit?: number): number | undefined {
  const maxCharsPerMessage = limit ?? cliState.config?.redteam?.maxCharsPerMessage;

  if (
    typeof maxCharsPerMessage !== 'number' ||
    !Number.isInteger(maxCharsPerMessage) ||
    maxCharsPerMessage <= 0
  ) {
    return undefined;
  }

  return maxCharsPerMessage;
}

function chatMessages(value: unknown, prefix = ''): ChatMessage[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const messages = [];
  for (const [index, item] of value.entries()) {
    if (typeof item?.role !== 'string' || typeof item.content !== 'string') {
      // Check the full serialized prompt for unsupported, including multimodal, payloads.
      return undefined;
    }
    messages.push({ content: item.content, role: item.role, path: `${prefix}[${index}].content` });
  }
  return messages;
}

function parseMessages(prompt: string, injectVar?: string): ChatMessage[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(prompt);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) {
    return chatMessages(parsed);
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  // Each generated input is limited separately before document materialization.
  if (injectVar === MULTI_INPUT_VAR) {
    const fields = Object.values(parsed);
    if (fields.every((field) => typeof field === 'string')) {
      return fields.map((content) => ({ content, role: 'user', path: 'prompt' }));
    }
  }
  const turn = parsed.currentTurn;
  if (
    parsed._promptfoo_audio_hybrid === true &&
    isRecord(turn) &&
    typeof turn.role === 'string' &&
    typeof turn.transcript === 'string'
  ) {
    const history: ChatMessage[] | undefined =
      parsed.history === undefined ? [] : chatMessages(parsed.history, 'history');
    history?.push({ content: turn.transcript, role: turn.role, path: 'currentTurn.transcript' });
    return history;
  }
  return undefined;
}

function getPromptLengthViolation(prompt: string, limit?: number, injectVar?: string) {
  const maximum = getMaxCharsPerMessage(limit);
  // JSON escapes and envelope syntax only increase the serialized length.
  if (!maximum || prompt.length <= maximum) {
    return undefined;
  }
  const messages = parseMessages(prompt, injectVar);
  if (!messages) {
    return { length: prompt.length, limit: maximum, path: 'prompt' };
  }
  const message = messages.find(({ role, content }) => role === 'user' && content.length > maximum);
  return message && { length: message.content.length, limit: maximum, path: message.path };
}

export function getMaxCharsPerMessageModifierValue(limit?: number): string | undefined {
  const maxCharsPerMessage = getMaxCharsPerMessage(limit);
  if (!maxCharsPerMessage) {
    return undefined;
  }

  return `Each generated user message must be ${maxCharsPerMessage} characters or fewer.`;
}

export function getGeneratedPromptOverLimit(
  prompt: string,
  limit?: number,
  injectVar?: string,
): { length: number; limit: number } | undefined {
  const violation = getPromptLengthViolation(prompt, limit, injectVar);
  return violation && { length: violation.length, limit: violation.limit };
}

export function throwIfTargetPromptExceedsMaxChars(prompt: string, limit?: number): void {
  const violation = getPromptLengthViolation(prompt, limit);
  if (!violation) {
    return;
  }

  throw new Error(
    `Target prompt message at ${violation.path} exceeds maxCharsPerMessage=${violation.limit}: ${violation.length} characters.`,
  );
}
