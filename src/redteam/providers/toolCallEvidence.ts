import type { RedteamGradingContext } from '../grading/types';

// Names and status only. Tool arguments and results can contain credentials.
export function formatToolCallEvidence(context?: RedteamGradingContext): string[] {
  const calls: unknown = context?.providerResponse?.metadata?.toolCalls;
  if (!Array.isArray(calls)) {
    return [];
  }
  // Keep both ends so a late action is not hidden behind many early calls.
  const bounded = calls.length > 24 ? [...calls.slice(0, 12), ...calls.slice(-12)] : calls;
  return bounded.flatMap((call: unknown) => {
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
