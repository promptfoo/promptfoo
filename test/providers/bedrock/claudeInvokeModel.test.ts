import { randomUUID } from 'node:crypto';
import { devNull } from 'node:os';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { beforeEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { AwsBedrockCompletionProvider } from '../../../src/providers/bedrock';
import { mockProcessEnv } from '../../util/utils';

beforeEach(() =>
  mockProcessEnv(
    { AWS_CONFIG_FILE: devNull, AWS_SHARED_CREDENTIALS_FILE: devNull },
    { clearPrefixes: ['AWS_'] },
  ),
);

const model = 'us.anthropic.claude-sonnet-4-6';

function createProvider() {
  return new AwsBedrockCompletionProvider(model, {
    config: { region: 'us-east-1', accessKeyId: 'local-id', secretAccessKey: 'local-key' },
  });
}

function reply(payload: object) {
  return vi.spyOn(NodeHttpHandler.prototype, 'handle').mockResolvedValue({
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload)),
    },
  });
}

async function request(prompt: string) {
  const provider = createProvider();
  using send = reply({ content: [{ type: 'text', text: 'OK' }] });
  const response = await withCacheEnabled(false, () => provider.callApi(prompt));
  expect(response.output).toBe('OK');
  expect(send).toHaveBeenCalledOnce();
  const [sent] = send.mock.calls[0];
  expect(sent.path).toBe('/model/' + model + '/invoke');
  return JSON.parse(String(sent.body));
}

it('sends developer instructions as system blocks and matches tool results to their calls', async () => {
  const prompt = JSON.stringify([
    { role: 'system', content: 'Be brief.' },
    { role: 'developer', content: 'Use the tool result.' },
    { role: 'user', content: 'Where is the Louvre?' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'city', arguments: '{"landmark":"Louvre"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'Paris' },
  ]);
  const sent = await request(prompt);
  expect(sent.system).toEqual([
    { type: 'text', text: 'Be brief.' },
    { type: 'text', text: 'Use the tool result.' },
  ]);
  expect(sent.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'Where is the Louvre?' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call_1', name: 'city', input: { landmark: 'Louvre' } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Paris' }],
    },
  ]);
});

it('preserves a JSON array of numbers as literal user text', async () => {
  const text = '[1, 2, 3]';
  const sent = await request(text);
  expect(sent.messages).toEqual([{ role: 'user', content: [{ type: 'text', text }] }]);
  expect(sent.system).toBeUndefined();
});

it('reports Claude classifier refusals from fresh and cached InvokeModel responses', async () => {
  using send = reply({
    content: [{ type: 'text', text: 'Partial response' }],
    stop_reason: 'refusal',
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 5 },
    'amazon-bedrock-guardrailAction': 'NONE',
  });
  const provider = createProvider();
  const prompt = randomUUID();
  const expected = {
    output: 'Partial response',
    isRefusal: true,
    finishReason: 'content_filter',
    guardrails: { flagged: true, reason: 'Content refused by Anthropic safety filters' },
  };

  await withCacheEnabled(true, async () => {
    await expect(provider.callApi(prompt)).resolves.toMatchObject(expected);
    await expect(provider.callApi(prompt)).resolves.toMatchObject({ ...expected, cached: true });
  });
  expect(send).toHaveBeenCalledOnce();
});
