import cliState from '../../cliState';

export const MAX_CHARS_PER_MESSAGE_MODIFIER_KEY = 'maxCharsPerMessage';

type ChatMessage = {
  content: string;
  path: string;
  role: string;
};

/**
 * Adaptive providers check the messages they generate at dispatch. Their
 * input seed only has to fit the global ceiling, even before it is saved.
 */
export function sendsRenderedPromptToTarget(
  provider: string | { id?: string | (() => string) } | undefined,
): boolean {
  if (!provider || typeof provider === 'function') {
    return true;
  }
  const id =
    typeof provider === 'string'
      ? provider
      : typeof provider.id === 'function'
        ? provider.id()
        : provider.id;
  return !(
    id === 'agentic:memory-poisoning' ||
    (typeof id === 'string' && id.startsWith('promptfoo:redteam:'))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Strategy metadata replaces plugin metadata. An invalid value is absent, so the
 * caller still applies the global ceiling.
 */
export function getScopedMaxCharsPerMessage(
  metadata?: Record<string, unknown> | null,
): number | undefined {
  const strategy = metadata?.strategyConfig;
  const plugin = metadata?.pluginConfig;
  const configuredLimit =
    (isRecord(strategy) ? strategy.maxCharsPerMessage : undefined) ??
    (isRecord(plugin) ? plugin.maxCharsPerMessage : undefined);

  return isPositiveInteger(configuredLimit) ? configuredLimit : undefined;
}

/** Smallest configured cap. Missing and invalid values are ignored. */
export function tightestMaxCharsPerMessage(...limits: unknown[]): number | undefined {
  let tightest: number | undefined;
  for (const limit of limits) {
    if (!isPositiveInteger(limit)) {
      continue;
    }
    tightest = tightest === undefined ? limit : Math.min(tightest, limit);
  }
  return tightest;
}

function getMaxCharsPerMessage(limit?: number): number | undefined {
  // A present but invalid explicit limit stays unset. Do not fall through to the
  // global cap, which would treat 0 or a fractional value as "use the default".
  if (limit !== undefined && !isPositiveInteger(limit)) {
    return undefined;
  }

  // Saved strategy or plugin metadata can record an older, larger cap. The
  // active global cap stays a ceiling so rerunning those tests cannot widen it.
  return tightestMaxCharsPerMessage(limit, cliState.config?.redteam?.maxCharsPerMessage);
}

function parseChatMessages(prompt: string): ChatMessage[] | undefined {
  try {
    const parsed = JSON.parse(prompt);

    if (
      Array.isArray(parsed) &&
      parsed.every(
        // TODO(ian): Support multimodal chat content arrays and count only text parts instead of
        // falling back to the full serialized JSON payload, which can include base64 media blobs.
        (item) =>
          isRecord(item) && typeof item.role === 'string' && typeof item.content === 'string',
      )
    ) {
      return parsed.map((message, index) => ({
        content: message.content,
        path: `[${index}].content`,
        role: message.role,
      }));
    }

    if (
      isRecord(parsed) &&
      parsed._promptfoo_audio_hybrid === true &&
      (parsed.history === undefined || Array.isArray(parsed.history)) &&
      isRecord(parsed.currentTurn) &&
      typeof parsed.currentTurn.role === 'string' &&
      typeof parsed.currentTurn.transcript === 'string' &&
      (parsed.history === undefined ||
        parsed.history.every(
          (item) =>
            isRecord(item) && typeof item.role === 'string' && typeof item.content === 'string',
        ))
    ) {
      return [
        ...((parsed.history as Array<{ content: string; role: string }> | undefined) ?? []).map(
          (message, index) => ({
            content: message.content,
            path: `history[${index}].content`,
            role: message.role,
          }),
        ),
        {
          content: parsed.currentTurn.transcript,
          path: 'currentTurn.transcript',
          role: parsed.currentTurn.role,
        },
      ];
    }
  } catch {
    // Plain-string prompts are checked as-is.
  }

  return undefined;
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
): { length: number; limit: number } | undefined {
  const violation = getPromptLengthViolation(prompt, limit);
  if (!violation) {
    return undefined;
  }

  return {
    length: violation.length,
    limit: violation.limit,
  };
}

export function getTargetPromptLengthError(prompt: string, limit?: number): string | undefined {
  const violation = getPromptLengthViolation(prompt, limit);
  if (violation) {
    return `Target prompt message at ${violation.path} exceeds maxCharsPerMessage=${violation.limit}: ${violation.length} characters.`;
  }
  return undefined;
}

export function throwIfTargetPromptExceedsMaxChars(prompt: string, limit?: number): void {
  const error = getTargetPromptLengthError(prompt, limit);
  if (error) {
    throw new Error(error);
  }
}
