import type { ToolResponse, ToolResult } from './types';

/**
 * Default timeout for long-running operations (5 minutes)
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 5 * 60 * 1000;

function toolResponse(tool: string, result: { data: unknown } | { error: string }): ToolResult {
  const success = Object.hasOwn(result, 'data');
  const response: ToolResponse = { tool, success, timestamp: new Date().toISOString(), ...result };
  return {
    content: [{ type: 'text', text: JSON.stringify(response, null, 2) }],
    isError: !success,
  };
}

export function toolSuccess(tool: string, data: unknown): ToolResult {
  return toolResponse(tool, { data });
}

export function toolError(tool: string, error?: string): ToolResult {
  return toolResponse(tool, {
    error: error || `Failed to run ${tool}. Check the promptfoo logs for details.`,
  });
}

/**
 * Creates a promise that rejects after the specified timeout
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  errorMessage: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(errorMessage)), timeoutMs);
    }),
  ]).finally(() => {
    clearTimeout(timeoutId);
  });
}

/**
 * Truncate text to specified length with ellipsis.
 * The returned string is guaranteed to be at most maxLength characters.
 */
export function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return '';
  }
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength <= 3) {
    return text.slice(0, maxLength);
  }
  return text.slice(0, maxLength - 3) + '...';
}
