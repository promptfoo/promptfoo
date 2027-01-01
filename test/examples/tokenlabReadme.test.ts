import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadApiProviders } from '../../src/providers';
import { readConfig } from '../../src/util/config/load';
import { createChatCompletion, createCompletedResponse } from '../factories/literalFixtures';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

const send = mockHttp('TOKENLAB_');
const file = path.join(__dirname, '../../examples/provider-tokenlab/promptfooconfig.yaml');

beforeEach(() =>
  mockProcessEnv({
    OPENAI_API_KEY: 'unrelated-key',
    OPENAI_API_HOST: 'other.example',
    OPENAI_ORGANIZATION: 'unrelated-org',
    TOKENLAB_API_KEY: 'gateway-key',
  }),
);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it('uses the TokenLab credential and the selected API for each route', async () => {
  const { providers } = await readConfig(file);
  const targets = await loadApiProviders(providers!);
  expect(targets).toHaveLength(2);
  send
    .mockResolvedValueOnce(Response.json(createChatCompletion('latency')))
    .mockResolvedValueOnce(Response.json(createCompletedResponse('latency')));
  const requests = [];
  for (const provider of targets) {
    const prompt = { raw: 'Measure response time', label: 'task' };
    const result = await provider.callApi(prompt.raw, { prompt, vars: {}, bustCache: true });
    expect(result.output).toBe('latency');
    const [request] = send.mock.lastCall!;
    expect(request.headers.get('authorization')).toBe('Bearer gateway-key');
    expect(request.headers.get('openai-organization')).toBeFalsy();
    requests.push([request.url, (await request.json()).model]);
  }
  expect(requests).toEqual([
    ['https://api.tokenlab.sh/v1/chat/completions', 'gpt-5.4-mini'],
    ['https://api.tokenlab.sh/v1/responses', 'gpt-5.5'],
  ]);
});

it('never sends an ambient OpenAI key when the TokenLab key is empty', async () => {
  vi.stubEnv('TOKENLAB_API_KEY', '');
  const { providers } = await readConfig(file);
  for (const provider of await loadApiProviders(providers!)) {
    await expect(provider.callApi('test')).rejects.toThrow('TOKENLAB_API_KEY');
  }
  expect(send).not.toHaveBeenCalled();
});
