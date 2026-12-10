import { parseChatPrompt } from '../shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Only array prompts encode Responses items. Keep the original text for other JSON values. */
export function parseResponsesPrompt(prompt: string, fromChat: boolean) {
  const parsed = fromChat ? parseChatPrompt(prompt, prompt) : parseJsonOrText(prompt);
  return Array.isArray(parsed) ? normalizeResponsesInput(parsed) : prompt;
}

/** Chat text, images, and files have distinct representations in Responses. */
function normalizeContentPart(part: unknown, role: unknown): unknown {
  if (!isRecord(part)) {
    return part;
  }
  const { type } = part;
  if (type === 'text' && typeof part.text === 'string') {
    return { ...part, type: role === 'assistant' ? 'output_text' : 'input_text' };
  }

  if (type === 'file' && isRecord(part.file)) {
    return { ...part.file, type: 'input_file' };
  }

  if (type === 'image_url') {
    const nested = isRecord(part.image_url) ? part.image_url : undefined;
    const url = typeof part.image_url === 'string' ? part.image_url : nested?.url;
    if (typeof url === 'string') {
      const detail = nested?.detail ?? part.detail;
      return {
        ...part,
        type: 'input_image',
        image_url: url,
        ...(typeof detail === 'string' ? { detail } : {}),
      };
    }
  }

  return part;
}

/** Convert content parts on messages while preserving native tool and reasoning items. */
export function normalizeResponsesInput<T>(input: T): T {
  if (!Array.isArray(input)) {
    return input;
  }

  return input.map((message) => {
    if (
      !isRecord(message) ||
      (message.type !== undefined && message.type !== 'message') ||
      !('role' in message) ||
      !Array.isArray(message.content)
    ) {
      return message;
    }
    return {
      ...message,
      content: message.content.map((part) => normalizeContentPart(part, message.role)),
    };
  }) as T;
}
