/** Parse the lowercase role headers shared by Claude and Nova after structured input handling. */
export function parseRoleMessages<T>(
  messages: string,
  textBlock: (text: string) => T,
  onThinking?: (value: string) => void,
) {
  const extractedMessages: { role: 'user' | 'assistant'; content: T[] }[] = [];
  let system: T[] | undefined;
  // Untagged prompts can contain whitespace-sensitive code and blank lines.
  if (
    !/^\s*(system|user|assistant):/m.test(messages) &&
    !(onThinking && /^\s*thinking:/m.test(messages))
  ) {
    extractedMessages.push({ role: 'user', content: [textBlock(messages)] });
    return { system, extractedMessages };
  }

  let role: 'user' | 'assistant' | 'system' = 'user';
  let parts: string[] = [];
  function flush() {
    if (!parts.length) {
      return;
    }
    const block = textBlock(parts.join('\n'));
    if (role === 'system') {
      (system ??= []).push(block);
    } else {
      extractedMessages.push({ role, content: [block] });
    }
    parts = [];
  }
  for (const raw of messages.split('\n')) {
    const line = raw.trim();
    const colon = line.indexOf(':');
    const tag = colon < 0 ? '' : line.slice(0, colon);
    if (tag === 'system' || tag === 'user' || tag === 'assistant') {
      flush();
      role = tag;
      parts.push(line.slice(colon + 1).trim());
    } else if (onThinking && tag === 'thinking') {
      onThinking(line.slice(colon + 1).trim());
    } else if (line) {
      parts.push(line);
    }
  }
  flush();
  if (!extractedMessages.length && !system) {
    extractedMessages.push({ role: 'user', content: [textBlock(messages.trim())] });
  }
  return { system, extractedMessages };
}
