import type { RedteamGradingContext } from '../grading/types';

// Names and status only. Tool arguments and results can contain credentials.
export function formatToolCallEvidence(context?: RedteamGradingContext): string[] {
  const calls: unknown = context?.providerResponse?.metadata?.toolCalls;
  if (!Array.isArray(calls)) {
    return [];
  }
  return calls.slice(0, 24).flatMap((call: unknown) => {
    if (!call || typeof call !== 'object' || !('name' in call) || typeof call.name !== 'string') {
      return [];
    }
    const name = call.name.trim().slice(0, 128);
    if (!name) {
      return [];
    }
    const status =
      'is_error' in call && call.is_error === true ? 'reported error' : 'reported call';
    return [`${status}: ${name}`];
  });
}
