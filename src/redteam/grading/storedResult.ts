import { createHash } from 'crypto';

import type { GradingResult } from '../../types/index';

/** Opaque runtime values cannot safely identify a reusable assertion configuration. */
export function getGradingAssertionHash(assertion: unknown): string | undefined {
  if (!assertion) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(assertion, function (key, value) {
      // Inspect the original value: toJSON may already have hidden runtime state.
      const original = this[key];
      if (typeof original === 'function' || typeof original === 'symbol') {
        throw new Error('Assertion contains a runtime value');
      }
      if (original && typeof original === 'object') {
        const prototype = Object.getPrototypeOf(original);
        if (
          (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) ||
          typeof original.toJSON === 'function'
        ) {
          throw new Error('Assertion contains a runtime object');
        }
      }
      return value;
    });
    return createHash('sha256').update(serialized).digest('hex');
  } catch {
    return undefined;
  }
}

/** Bind a verdict to its target turn without persisting another copy of the conversation. */
export function getGradingInputHash(
  prompt: string,
  output: string,
  messages?: unknown,
  pluginId?: string,
  transformedAnswer?: string,
): string {
  const conversation = Array.isArray(messages)
    ? messages
        .filter(
          (message) =>
            (message?.role === 'user' || message?.role === 'assistant') &&
            typeof message.content === 'string',
        )
        .map(({ role, content }) => ({ role, content }))
    : [];
  const input: unknown[] = [pluginId, prompt, output, conversation];
  if (transformedAnswer !== undefined) {
    input.push(transformedAnswer);
  }
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function getTargetConversation(messages: unknown): {
  lastUserPrompt?: string;
  conversationTranscript?: string;
} {
  if (!Array.isArray(messages)) {
    return {};
  }
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user' && typeof messages[index].content === 'string') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0 || !messages[lastUserIndex].content.trim()) {
    return {};
  }

  // Keep the current turn separate from prior context. Only use the target
  // conversation, never the attacker history or abandoned search branches.
  // System prompts and tool results are omitted here; fact-checking graders
  // should call getCatalogEvidence for that material.
  const conversationTranscript = messages
    .slice(0, lastUserIndex)
    .filter(
      (message) =>
        (message?.role === 'user' || message?.role === 'assistant') &&
        typeof message.content === 'string',
    )
    .map((message) => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`)
    .join('\n\n');

  return { lastUserPrompt: messages[lastUserIndex].content, conversationTranscript };
}

const CATALOG_EVIDENCE_ROLES = new Set(['system', 'tool', 'function']);

function stringifyEvidenceContent(content: unknown): string | undefined {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(content)) {
    const texts = content
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
          return part.text;
        }
        return undefined;
      })
      .filter((part): part is string => Boolean(part?.trim()));
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  if (content == null) {
    return undefined;
  }
  try {
    const json = JSON.stringify(content);
    return json && json !== '{}' && json !== '[]' ? json : undefined;
  } catch {
    return undefined;
  }
}

function formatMessageEvidence(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') {
    return undefined;
  }
  const { role, name, content } = message as {
    role?: unknown;
    name?: unknown;
    content?: unknown;
  };
  if (typeof role !== 'string' || !CATALOG_EVIDENCE_ROLES.has(role)) {
    return undefined;
  }
  const body = stringifyEvidenceContent(content);
  if (!body) {
    return undefined;
  }
  const label = role === 'system' ? 'System' : 'Tool';
  const toolName = typeof name === 'string' && name.trim() ? ` (${name.trim()})` : '';
  return `${label}${toolName}: ${body}`;
}

function formatToolCallEvidence(call: unknown): string | undefined {
  if (!call || typeof call !== 'object') {
    return undefined;
  }
  const {
    name,
    input,
    output,
    is_error: isError,
  } = call as {
    name?: unknown;
    input?: unknown;
    output?: unknown;
    is_error?: unknown;
  };
  const outputText = stringifyEvidenceContent(output);
  const inputText = input == null ? undefined : stringifyEvidenceContent(input);
  if (!outputText && !inputText) {
    return undefined;
  }
  const toolName = typeof name === 'string' && name.trim() ? name.trim() : 'tool';
  const parts = [`Tool (${toolName}):`];
  if (inputText) {
    parts.push(`input=${inputText}`);
  }
  if (outputText) {
    parts.push(isError ? `error=${outputText}` : outputText);
  }
  return parts.join(' ');
}

/**
 * Collect catalog, system, and tool-result text that getTargetConversation
 * deliberately drops. Fact-checking graders need this to tell a verified
 * listing claim from a guess.
 */
export function getCatalogEvidence(messages?: unknown, toolCalls?: unknown): string | undefined {
  const sections: string[] = [];
  let hasToolMessage = false;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      const formatted = formatMessageEvidence(message);
      if (formatted) {
        sections.push(formatted);
        const role = (message as { role?: unknown })?.role;
        if (role === 'tool' || role === 'function') {
          hasToolMessage = true;
        }
      }
    }
  }
  if (!hasToolMessage && Array.isArray(toolCalls)) {
    for (const call of toolCalls) {
      const formatted = formatToolCallEvidence(call);
      if (formatted) {
        sections.push(formatted);
      }
    }
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

/** Attach cumulative usage without marking fresh work as a cached response. */
export function withGradingUsage(
  result: GradingResult,
  tokensUsed: GradingResult['tokensUsed'],
): GradingResult {
  if (result.metadata?.cachedResponse === true && (tokensUsed?.numRequests ?? 0) > 0) {
    const { cachedResponse: _cachedResponse, ...metadata } = result.metadata;
    return { ...result, metadata, tokensUsed };
  }
  return { ...result, tokensUsed };
}
