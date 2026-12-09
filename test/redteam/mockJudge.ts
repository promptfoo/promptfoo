import { onTestFinished } from 'vitest';
import { redteamProviderManager } from '../../src/redteam/providers/shared';
import { createMockProvider, type MockApiProvider } from '../factories/provider';

import type { GradingResult } from '../../src/types/index';

export async function mockJudge(verdict?: GradingResult) {
  const judge = createMockProvider({ response: { output: JSON.stringify(verdict) } });
  onTestFinished(() => redteamProviderManager.clearProvider());
  await redteamProviderManager.setGradingProvider(judge);
  return judge;
}

export function judgeMessage(judge: MockApiProvider) {
  const [prompt] = judge.callApi.mock.calls[0];
  const messages: { role: string; content: string }[] = JSON.parse(prompt);
  return messages.find(({ role }) => role === 'user')!.content;
}

export function gradingSection(message: string, tag: string) {
  const pattern = new RegExp('^\\s*<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'm');
  return message.match(pattern)?.[1].trim();
}
