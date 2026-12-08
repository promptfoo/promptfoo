import { expect, it } from 'vitest';
import {
  DefaultGitHubGradingJsonProvider,
  DefaultGitHubGradingProvider,
  DefaultGitHubSuggestionsProvider,
} from '../../../src/providers/github/defaults';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';

const send = mockHttp('GITHUB_');

it.each([
  ['grading', DefaultGitHubGradingProvider],
  ['JSON grading', DefaultGitHubGradingJsonProvider],
  ['suggestions', DefaultGitHubSuggestionsProvider],
] as const)(
  'legacy GitHub %s returns a retirement diagnostic without inference',
  async (_role, provider) => {
    mockProcessEnv({ GITHUB_TOKEN: 'retired-key' });
    expect(provider.id()).toBe('openai/gpt-5');
    expect(await provider.callApi('Hello')).toEqual({
      error: expect.stringContaining('GitHub Models was retired on July 30, 2026'),
    });
    expect(send).not.toHaveBeenCalled();
  },
);
