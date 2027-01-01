import { afterEach, aroundEach, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../../src/cache';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('ANTHROPIC_');
aroundEach(withCompletedCache);
afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  [0.2, '0.4', '0.6', 0.2],
  [0, '0.4', '0.6', 0],
  [undefined, '0.4', '0.6', 0.4],
  [undefined, '0', '0.6', 0],
  [undefined, undefined, '0.6', 0.6],
  [undefined, '', '0.6', 0.6],
  [undefined, 'invalid', '0.6', 0.6],
  [undefined, 'invalid', undefined, 0],
] as const)(
  'sends a zero completion budget and resolves temperature from config=%s, scoped=%j, ambient=%j',
  async (temperature, scoped, ambient, expected) => {
    mockProcessEnv({
      ANTHROPIC_API_KEY: 'ambient',
      ANTHROPIC_MAX_TOKENS: '1024',
      ANTHROPIC_STOP: '["END","DONE"]',
      ANTHROPIC_TEMPERATURE: ambient,
    });
    const provider = await loadApiProvider('anthropic:claude-2.1', {
      options: {
        config: { apiKey: 'private-key', temperature, max_tokens_to_sample: 0 },
        env: { ANTHROPIC_TEMPERATURE: scoped },
      },
    });
    const debug = vi.spyOn(logger, 'debug');
    send.mockResolvedValueOnce(Response.json({ completion: 'secret output' }));
    expect(await provider.callApi('sensitive prompt')).toMatchObject({
      output: 'secret output',
      tokenUsage: { numRequests: 1 },
    });
    const request = send.mock.lastCall![0];
    expect(request.url).toBe('https://api.anthropic.com/v1/complete');
    expect(request.headers.get('x-api-key')).toBe('private-key');
    expect(await request.json()).toEqual({
      model: 'claude-2.1',
      prompt: '\n\nHuman: sensitive prompt \n\nAssistant:',
      max_tokens_to_sample: 0,
      temperature: expected,
      stop_sequences: ['END', 'DONE'],
    });
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(
      /sensitive prompt|private-key|secret output/,
    );
  },
);

it('replays a persisted completion and reports a service rejection when bypassing the cache', async () => {
  // Captured from the completion provider at bfb96e2ee.
  const key =
    'anthropic:completion:claude-2.1:69266b738600992b474e878e4557602e11e8ac3fc6b690d9e0115bcc5916f9d3:33c98d55acc862fbe4946be689278bcf21ccfa9c85dde3a2e73fb180f55908c6:ba9bd3a3c8ab17f8a0bd22f173b67d6270b1d7a3204f5fccad25f2721ed275b0';
  await getCache().set(key, '"old reply"');
  const provider = await loadApiProvider('anthropic:completion:claude-2.1', {
    options: { label: 'legacy', config: { apiKey: 'rotated' } },
  });
  const ask = () => provider.callApi('Question');
  const cached = { cached: true, output: 'old reply', tokenUsage: { numRequests: 0 } };
  expect(await ask()).toMatchObject(cached);
  send.mockResolvedValueOnce(Response.json({ error: { message: 'invalid key' } }, { status: 401 }));
  expect((await withCacheEnabled(false, ask)).error).toMatch(/API call error:.*401.*invalid key/);
  send.mockResolvedValueOnce(Response.json({ completion: 'new reply' }));
  expect(await withCacheEnabled(false, ask)).toMatchObject({
    output: 'new reply',
    tokenUsage: { numRequests: 1 },
  });
  expect(await ask()).toMatchObject(cached);
  expect(send).toHaveBeenCalledTimes(2);
});
