import { withResponseCacheMetadata } from './shared';

export interface LlamaCompletionResponse {
  content: string;
  stop_type?: string;
  tokens_evaluated?: number;
  tokens_predicted?: number;
}

const finishReasons = new Map([
  ['limit', 'length'],
  ['eos', 'stop'],
  ['word', 'stop'],
]);

function tokenUsage({
  tokens_evaluated: prompt,
  tokens_predicted: completion,
}: LlamaCompletionResponse) {
  if (typeof prompt === 'number' && typeof completion === 'number') {
    return { prompt, completion, total: prompt + completion };
  }
  if (typeof prompt === 'number') {
    return { prompt };
  }
  if (typeof completion === 'number') {
    return { completion };
  }
  return undefined;
}

export function decodeLlamaResponse(
  data: LlamaCompletionResponse,
  cached: boolean,
  latencyMs?: number,
) {
  const output = data.content;
  const finishReason = finishReasons.get(data.stop_type ?? '');
  const usage = tokenUsage(data);
  return withResponseCacheMetadata(
    {
      output,
      latencyMs,
      ...(finishReason && { finishReason }),
      ...(usage && { tokenUsage: usage }),
    },
    cached,
  );
}
