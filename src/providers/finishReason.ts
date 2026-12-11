import { normalizeFinishReason } from '../util/finishReason';
import type OpenAI from 'openai';

export function finishReasonFields(raw?: string | null) {
  const finishReason = normalizeFinishReason(raw);
  return finishReason ? { finishReason } : {};
}

export function getFinishFields(reason?: string, emptyLengthError?: string, answer?: unknown) {
  const finishReason = normalizeFinishReason(reason);
  if (finishReason === 'length' && emptyLengthError) {
    const hasAnswer = typeof answer === 'string' ? answer.trim() : answer;
    if (!hasAnswer) {
      return { finishReason, error: emptyLengthError };
    }
  }
  return finishReason ? { finishReason } : {};
}

export function getChatFinishFields(
  choice?: OpenAI.ChatCompletion.Choice,
  emptyLengthError?: string,
) {
  const message = choice?.message;
  const answer =
    message?.tool_calls?.length || message?.function_call || message?.refusal || message?.content;
  return getFinishFields(choice?.finish_reason, emptyLengthError, answer);
}
