import { withResponseCacheMetadata } from './shared';

export interface LlamaCompletionResponse {
  content: string;
  stop_type?: string;
  tokens_evaluated?: number;
  tokens_predicted?: number;
}

export function decodeLlamaResponse(
  data: LlamaCompletionResponse,
  cached: boolean,
  latencyMs?: number,
) {
  const output = data.content;
  const { stop_type: stop, tokens_evaluated: prompt, tokens_predicted: completion } = data;
  let finishReason;
  if (stop === 'limit') {
    finishReason = 'length';
  } else if (stop === 'eos' || stop === 'word') {
    finishReason = 'stop';
  }

  let tokenUsage;
  if (typeof prompt === 'number' && typeof completion === 'number') {
    tokenUsage = { prompt, completion, total: prompt + completion };
  } else if (typeof prompt === 'number') {
    tokenUsage = { prompt };
  } else if (typeof completion === 'number') {
    tokenUsage = { completion };
  }
  return withResponseCacheMetadata({ output, latencyMs, finishReason, tokenUsage }, cached);
}
