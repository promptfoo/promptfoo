import { expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { AuthRedirectError, restrictAuthRedirects } from '../../src/util/fetch/authRedirects';
import { receiveHttp } from './http/receiver';

import type { ApiModerationProvider, ApiProvider } from '../../src/types/providers';

it.each([
  'google:gemini-2.5-flash',
  'google:embedding:gemini-embedding-001',
  'azure:chat:gpt-4o',
  'azure:completion:davinci',
  'azure:embedding:text-embedding-ada-002',
  'azure:responses:gpt-4o',
  'azure:image:mai-image-2-5',
  'azure:moderation',
  'hyperbolic:audio:Melo-TTS',
  'hyperbolic:image:SDXL1.0-base',
  'openai:agents-api',
  'openai:image:gpt-image-1',
  'openai:tts:tts-1',
  'openai:transcription:whisper-1',
  'openai:moderation:omni-moderation-latest',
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
  const provider: ApiProvider & Partial<ApiModerationProvider> = await loadApiProvider(id, {
    options: {
      config: {
        apiBaseUrl: gateway.origin,
        endpoint: gateway.origin,
        apiKey: 'local-key',
        headers: { 'x-proxy-key': 'local-secret' },
      },
    },
  });
  const prompt = 'private prompt';
  // Transcription uploads this fixture, which itself contains the private prompt.
  const input = id.startsWith('openai:transcription:') ? import.meta.filename : prompt;
  const result = await (provider.callEmbeddingApi?.(prompt) ??
    provider.callModerationApi?.(prompt, prompt) ??
    provider.callApi(input));

  expect(gateway.requests).toHaveLength(2);
  expect(gateway.requests[1]).toMatchObject({
    method: 'POST',
    url: '/next',
    headers: id.startsWith('hyperbolic:')
      ? { authorization: 'Bearer local-key' }
      : { 'x-proxy-key': 'local-secret' },
  });
  expect(gateway.requests[1].body.toString()).toContain(prompt);
  expect(destination.requests).toHaveLength(0);
  expect(result.error).toContain('redirect to a different origin');
});

it('rejects non-HTTP destinations even when they inherit a trusted origin', () => {
  const origin = 'https://example.test';
  const blob = 'blob:' + origin + '/id';
  expect(() => restrictAuthRedirects(blob, 'provider')).toThrow(AuthRedirectError);
  const scoped = restrictAuthRedirects(origin, 'provider');
  expect(() => scoped.dispatch({ origin: blob, path: '/', method: 'GET' }, {})).toThrow(
    AuthRedirectError,
  );
});
