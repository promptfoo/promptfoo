/** Parse the lowercase role headers shared by Claude and Nova after structured input handling. */
export function parseRoleMessages<T>(
  messages: string,
  textBlock: (text: string) => T,
  onThinking?: (value: string) => void,
) {
  type Role = 'user' | 'assistant';
  let system: T[] | undefined;
  const extractedMessages: { role: Role; content: T[] }[] = [];
  let role: Role = 'user';
  let parts: string[] = [];

  function flush() {
    if (parts.length) {
      extractedMessages.push({ role, content: [textBlock(parts.join('\n'))] });
      parts = [];
    }
  }

  const lines = messages.split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith('system:')) {
      system = [textBlock(line.slice(7).trim())];
    } else if (onThinking && line.startsWith('thinking:')) {
      onThinking(line.slice(9).trim());
    } else if (line.startsWith('user:') || line.startsWith('assistant:')) {
      flush();
      role = line.startsWith('user:') ? 'user' : 'assistant';
      parts.push(line.slice(line.indexOf(':') + 1).trim());
    } else {
      parts.push(line);
    }
  }
  flush();

  if (extractedMessages.length === 0 && !system) {
    extractedMessages.push({ role: 'user', content: [textBlock(messages.trim())] });
  }
  return { system, extractedMessages };
}
