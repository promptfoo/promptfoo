import { devNull } from 'node:os';
import { Readable } from 'node:stream';

import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsBedrockAgentCoreProvider } from '../../../src/providers/bedrock/agentcore';
import { loadApiProvider } from '../../../src/providers/index';
import { mockProcessEnv } from '../../util/utils';

const arn = 'arn:aws:bedrock-agentcore:eu-west-1:123456789012:runtime/my_agent-abc123';
const sessionId = 's'.repeat(40);

function respondWith(body: string, contentType = 'application/json', statusCode = 200) {
  return async () => ({
    response: {
      statusCode,
      headers: {
        'content-type': contentType,
        'x-amzn-bedrock-agentcore-runtime-session-id': 'response-session-'.padEnd(40, 'x'),
        ...(statusCode >= 400 && { 'x-amzn-errortype': 'AccessDeniedException' }),
      },
      body: Readable.from([Buffer.from(body)]),
    },
  });
}

const send = vi.fn<NodeHttpHandler['handle']>();
const request = () => send.mock.calls[0][0];
beforeEach(() => {
  send.mockReset().mockImplementation(respondWith('"Hello"'));
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
  vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(send);
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'local-key',
      AWS_SECRET_ACCESS_KEY: 'local-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      AWS_REGION: 'us-east-1',
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
    },
    { clearPrefixes: ['AWS_'] },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['my-runtime-id', 'arn:aws:bedrock:eu-west-1:123456789012:agent/abc', `${arn}/extra`])(
  'rejects %s, which is not an agent runtime ARN',
  (route) => {
    expect(() => new AwsBedrockAgentCoreProvider(route)).toThrow('agent runtime ARN');
  },
);

it.each([`bedrock-agentcore:${arn}`, `bedrock:agentcore:${arn}`])(
  'routes %s to the AgentCore provider',
  async (id) => {
    const provider = await loadApiProvider(id);
    expect(provider).toBeInstanceOf(AwsBedrockAgentCoreProvider);
    expect(provider.id()).toBe(`bedrock-agentcore:${arn}`);
  },
);

it('signs InvokeAgentRuntime for the ARN region and sends the prompt as the default payload', async () => {
  const provider = new AwsBedrockAgentCoreProvider(arn);
  const result = await provider.callApi('Hi "there"');

  expect(result).toEqual({
    output: 'Hello',
    raw: '"Hello"',
    sessionId: 'response-session-'.padEnd(40, 'x'),
  });
  const { hostname, path, method, headers, body, query } = request();
  expect(method).toBe('POST');
  expect(hostname).toBe('bedrock-agentcore.eu-west-1.amazonaws.com');
  expect(decodeURIComponent(path)).toBe(`/runtimes/${arn}/invocations`);
  expect(query).not.toHaveProperty('qualifier');
  expect(headers.authorization).toContain('/eu-west-1/bedrock-agentcore/aws4_request');
  expect(headers['x-amzn-bedrock-agentcore-runtime-session-id']).toMatch(/^[\w-]{36}$/);
  expect(JSON.parse(Buffer.from(body).toString())).toEqual({ prompt: 'Hi "there"' });
});

it('renders the payload with vars and reuses the session and qualifier from the test', async () => {
  const provider = new AwsBedrockAgentCoreProvider(arn, {
    config: { qualifier: 'prod', payload: { prompt: '{{prompt}}', user: '{{user_id}}', n: 1 } },
  });
  await provider.callApi('Order status?', {
    vars: { user_id: 'u-1', sessionId },
    prompt: { raw: '{{query}}', label: 'q' },
  });

  const { headers, body, query } = request();
  expect(query).toEqual({ qualifier: 'prod' });
  expect(headers['x-amzn-bedrock-agentcore-runtime-session-id']).toBe(sessionId);
  expect(JSON.parse(Buffer.from(body).toString())).toEqual({
    prompt: 'Order status?',
    user: 'u-1',
    n: 1,
  });
});

describe('response parsing', () => {
  it('keeps a JSON object body as text unless transformResponse selects a field', async () => {
    send.mockImplementation(respondWith('{"result":"Done"}'));
    expect((await new AwsBedrockAgentCoreProvider(arn).callApi('q')).output).toBe(
      '{"result":"Done"}',
    );

    send.mockImplementation(respondWith('{"result":"Done"}'));
    const provider = new AwsBedrockAgentCoreProvider(arn, {
      config: { transformResponse: 'output.result' },
    });
    expect((await provider.callApi('q')).output).toBe('Done');
  });

  it('concatenates server-sent events', async () => {
    send.mockImplementation(
      respondWith(
        'data: "Hel"\n\ndata: "lo"\r\n\r\n: ping\ndata: {"done":true}\n',
        'text/event-stream',
      ),
    );
    expect((await new AwsBedrockAgentCoreProvider(arn).callApi('q')).output).toBe(
      'Hello{"done":true}',
    );
  });

  it('keeps a non-JSON body as text', async () => {
    send.mockImplementation(respondWith('plain answer', 'text/plain'));
    expect((await new AwsBedrockAgentCoreProvider(arn).callApi('q')).output).toBe('plain answer');
  });
});

it('returns service errors without throwing', async () => {
  send.mockImplementation(respondWith('{"message":"not allowed"}', 'application/json', 403));
  expect(await new AwsBedrockAgentCoreProvider(arn).callApi('q')).toEqual({
    error: 'Bedrock AgentCore invocation failed: AccessDeniedException: not allowed',
  });
});

it('propagates caller cancellation instead of returning an error result', async () => {
  // Like the Smithy handlers, reject a request whose signal is already aborted.
  send.mockImplementation(async (_request, options) => {
    if (options?.abortSignal?.aborted) {
      throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    }
    return respondWith('"late"')();
  });
  const controller = new AbortController();
  controller.abort();
  await expect(
    new AwsBedrockAgentCoreProvider(arn).callApi('q', undefined, {
      abortSignal: controller.signal,
    }),
  ).rejects.toThrow('Request aborted');
  expect(send).toHaveBeenCalledOnce();
});
