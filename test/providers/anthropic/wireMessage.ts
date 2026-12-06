type WireMessage = {
  content: { type: string; [key: string]: unknown }[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number; [key: string]: unknown };
  model?: string;
  stop_details?: unknown;
  container?: unknown;
};

function message(
  content: WireMessage['content'],
  stop_reason = 'end_turn',
  input = 10,
  output = 5,
) {
  return { content, stop_reason, usage: { input_tokens: input, output_tokens: output } };
}

export function textResponse(text = 'ok', input = 10, output = 5) {
  return message([{ type: 'text', text }], 'end_turn', input, output);
}
