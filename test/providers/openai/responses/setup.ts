import { afterEach, aroundEach, beforeEach, vi } from 'vitest';
import { OpenAiResponsesProvider } from '../../../../src/providers/openai/responses';
import { mockProcessEnv } from '../../../util/utils';
import { mockHttp } from '../../mockHttp';
import { withoutCache } from '../shared';

import type { OpenAiResponsesConfig } from '../../../../src/providers/openai/config';

export const http = mockHttp('OPENAI_');

aroundEach(withoutCache);
beforeEach(() =>
  mockProcessEnv({ REQUEST_TIMEOUT_MS: undefined, PROMPTFOO_EVAL_TIMEOUT_MS: undefined }),
);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

export function responses(config: OpenAiResponsesConfig = {}, model = 'gpt-4o') {
  return new OpenAiResponsesProvider(model, { config: { apiKey: 'test-key', ...config } });
}

export function reply(data: unknown, init?: ResponseInit) {
  http.mockResolvedValueOnce(Response.json(data, init));
}

export function sentBody() {
  return http.mock.lastCall![0].json();
}
