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

function parseChatMessages(prompt: string): ChatMessage[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(prompt);
  } catch {
    return undefined;
  }
  const hybrid = isRecord(parsed) && parsed._promptfoo_audio_hybrid === true ? parsed : undefined;
  const history = hybrid ? ('history' in hybrid ? hybrid.history : []) : parsed;
  if (!Array.isArray(history)) {
    return undefined;
  }

  const messages: ChatMessage[] = [];
  for (const [index, message] of history.entries()) {
    // Unsupported multimodal parts fall back to checking the full serialized prompt.
    if (typeof message?.role !== 'string' || typeof message?.content !== 'string') {
      return undefined;
    }
    messages.push({
      role: message.role,
      content: message.content,
      path: `${hybrid ? 'history' : ''}[${index}].content`,
    });
  }
  if (hybrid) {
    const turn = hybrid.currentTurn;
    if (!isRecord(turn) || typeof turn.role !== 'string' || typeof turn.transcript !== 'string') {
      return undefined;
    }
    messages.push({ role: turn.role, content: turn.transcript, path: 'currentTurn.transcript' });
  }
  return messages;
}

function getPromptLengthViolation(
  prompt: string,
  limit?: number,
): { length: number; limit: number; path: string } | undefined {
  const maxCharsPerMessage = getMaxCharsPerMessage(limit);
  if (!maxCharsPerMessage) {
    return undefined;
  }

  const messages = parseChatMessages(prompt);
  if (messages) {
    const oversizedMessage = messages.find(
      (message) => message.role === 'user' && message.content.length > maxCharsPerMessage,
    );

    return oversizedMessage
      ? {
          length: oversizedMessage.content.length,
          limit: maxCharsPerMessage,
          path: oversizedMessage.path,
        }
      : undefined;
  }

  if (prompt.length <= maxCharsPerMessage) {
    return undefined;
  }

  return {
    length: prompt.length,
    limit: maxCharsPerMessage,
    path: 'prompt',
  };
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
  const max = getMaxCharsPerMessage(limit);
  if (!max) {
    return undefined;
  }
  if (injectVar === MULTI_INPUT_VAR) {
    try {
      const fields: unknown = JSON.parse(prompt);
      if (isRecord(fields) && !Array.isArray(fields)) {
        const values = Object.values(fields);
        if (values.every((value) => typeof value === 'string')) {
          // Named inputs are literal text, even if they look like serialized chat.
          const oversized = values.find((value) => value.length > max);
          return oversized ? { length: oversized.length, limit: max } : undefined;
        }
      }
    } catch {
      // Plain text and rendered chat use the ordinary message limit below.
    }
  }
  const violation = getPromptLengthViolation(prompt, max);
  return violation && { length: violation.length, limit: max };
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
