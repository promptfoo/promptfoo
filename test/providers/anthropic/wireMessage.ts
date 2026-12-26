export type WireMessage = {
  content: { type: string; [key: string]: unknown }[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number; [key: string]: unknown };
  model?: string;
  stop_details?: unknown;
  container?: unknown;
};

export function message(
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

export function streamed(
  message: WireMessage,
  trailingDelta = false,
  toolInputFragments?: string[],
) {
  const { content, stop_reason, stop_details, container, usage } = message;
  const events: { type: string; [key: string]: unknown }[] = [
    {
      type: 'message_start',
      message: {
        type: 'message',
        role: 'assistant',
        id: 'msg_test',
        model: message.model ?? 'claude-sonnet-4-6',
        content: [],
        stop_reason: null,
        stop_details: null,
        usage: { ...usage, output_tokens: 0 },
      },
    },
  ];
  for (const [index, block] of content.entries()) {
    let initial = block;
    const deltas = [];
    if (block.type === 'text') {
      initial = { ...block, text: '' };
      deltas.push({ type: 'text_delta', text: block.text });
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      initial = { ...block, input: {} };
      for (const partial_json of toolInputFragments ?? [JSON.stringify(block.input)]) {
        deltas.push({ type: 'input_json_delta', partial_json });
      }
    } else if (block.type === 'thinking') {
      initial = { ...block, thinking: '', signature: '' };
      deltas.push(
        { type: 'thinking_delta', thinking: block.thinking },
        { type: 'signature_delta', signature: block.signature },
      );
    }
    events.push({ type: 'content_block_start', index, content_block: initial });
    for (const delta of deltas) {
      events.push({ type: 'content_block_delta', index, delta });
    }
    events.push({ type: 'content_block_stop', index });
  }
  events.push({ type: 'message_delta', delta: { stop_reason, stop_details, container }, usage });
  if (trailingDelta) {
    events.push({ type: 'message_delta', delta: { stop_reason }, usage });
  }
  events.push({ type: 'message_stop' });
  const data = events
    .map((event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    .join('');
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } });
}
