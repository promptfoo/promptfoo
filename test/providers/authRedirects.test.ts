import { expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { receiveHttp } from './http/receiver';

it.each([
  'google:gemini-2.5-flash',
  'google:embedding:gemini-embedding-001',
  'azure:chat:gpt-4o',
  'azure:completion:davinci',
  'azure:embedding:text-embedding-ada-002',
  'azure:responses:gpt-4o',
  'openai:chat:gpt-4o',
  'openrouter:gpt-4o-mini',
  'openai:completion:babbage-002',
  'openai:embedding:text-embedding-3-small',
  'openai:responses:gpt-4o',
  'anthropic:messages:claude-3-haiku-20240307',
])('%s keeps credentials and prompts on the gateway origin without retrying', async (id) => {
  const destination = await receiveHttp();
  const gateway = await receiveHttp(({ url }, res) => {
    const location = url === '/next' ? destination.origin + '/model' : '/next';
    res.writeHead(307, { location });
    res.end();
  });
  const provider = await loadApiProvider(id, {
    options: {
      config: {
        apiBaseUrl: gateway.origin,
        apiKey: 'local-key',
        headers: { 'x-proxy-key': 'local-secret' },
      },
    },
  });
  const prompt = 'private prompt';
  const result = provider.callEmbeddingApi
    ? await provider.callEmbeddingApi(prompt)
    : await provider.callApi(prompt);

  expect(gateway.requests).toHaveLength(2);
  expect(gateway.requests[1]).toMatchObject({
    method: 'POST',
    url: '/next',
    headers: { 'x-proxy-key': 'local-secret' },
  });
  expect(gateway.requests[1].body.toString()).toContain(prompt);
  expect(destination.requests).toHaveLength(0);
  expect(result.error).toContain('redirect to a different origin');
});
