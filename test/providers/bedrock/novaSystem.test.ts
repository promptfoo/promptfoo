import { NodeHttpHandler } from '@smithy/node-http-handler';
import { describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';

const system = [{ text: 'Be brief' }, { text: 'Use French' }];
const messages = [{ role: 'user', content: [{ text: 'Hello' }] }];

describe.each(['amazon.nova-pro-v1:0', 'us.amazon.nova-2-lite-v1:0'])('%s', (model) => {
  it.each([
    ['system: Be brief\nuser: Hello', [{ text: 'Be brief' }]],
    [JSON.stringify([{ role: 'system', content: system }, ...messages]), system],
  ] as const)('sends flat system blocks for %s', async (prompt, expected) => {
    const config = { region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture' };
    using send = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockResolvedValue({
      response: {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"output":{"message":{"content":[{"text":"Bonjour"}]}}}'),
      },
    });
    const provider = await loadApiProvider('bedrock:' + model, { options: { config } });
    const result = await withCacheEnabled(false, () => provider.callApi(prompt));
    expect(result.output, result.error).toBe('Bonjour');
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(String(send.mock.calls[0][0].body))).toMatchObject({
      system: expected,
      messages,
    });
  });
});
