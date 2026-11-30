import { normalizeFinishReason } from '../util/finishReason';

export function finishReasonFields(raw?: string | null) {
  const finishReason = normalizeFinishReason(raw);
  return finishReason ? { finishReason } : {};
}
