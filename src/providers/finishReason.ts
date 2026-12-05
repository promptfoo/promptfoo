import { normalizeFinishReason } from '../util/finishReason';

export function getFinishFields(reason?: string, emptyLengthError?: string) {
  const finishReason = normalizeFinishReason(reason);
  if (finishReason === 'length' && emptyLengthError) {
    return { finishReason, error: emptyLengthError };
  }
  return finishReason ? { finishReason } : {};
}

export function getChatFinishFields(
  choice?: {
    finish_reason?: string;
    message?: {
      content?: string | null;
      refusal?: string | null;
      tool_calls?: unknown[];
      function_call?: unknown;
    };
  },
  emptyLengthError?: string,
) {
  const message = choice?.message;
  const content = typeof message?.content === 'string' ? message.content.trim() : message?.content;
  const hasAnswer =
    content || message?.refusal || message?.tool_calls?.length || message?.function_call;
  return getFinishFields(choice?.finish_reason, hasAnswer ? undefined : emptyLengthError);
}
