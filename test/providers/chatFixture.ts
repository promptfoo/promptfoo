import { onTestFinished } from 'vitest';
import { loadApiProvider } from '../../src/providers';

export async function loadChat(config: Record<string, unknown>, id = 'openai:chat:gpt-4o-mini') {
  const provider = await loadApiProvider(id, { options: { config } });
  onTestFinished(() => provider.cleanup?.());
  return provider;
}
