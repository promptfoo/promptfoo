import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type { ProviderOptions } from '../../src/types/providers';

const request = mockHttp('OPENAI_');
aroundEach(withoutCache);
const providerEnv = {
  MLFLOW_GATEWAY_URL: 'https://provider.test',
  MLFLOW_GATEWAY_API_KEY: 'provider-token',
};

const load = (model: string, options: ProviderOptions = {}) =>
  loadApiProvider('mlflow-gateway:' + model, { options });

beforeEach(() => {
  request.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'gateway output' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
    }),
  );
  return mockProcessEnv({
    MLFLOW_GATEWAY_URL: 'https://process.test',
    MLFLOW_GATEWAY_API_KEY: 'process-token',
    OPENAI_API_KEY: 'unrelated-key',
    OPENAI_ORGANIZATION: 'unrelated-organization',
    OPENAI_API_HOST: 'other-host.test',
    OPENAI_API_BASE_URL: 'https://other-base.test',
    OPENAI_BASE_URL: 'https://other-url.test',
  });
});

describe('MLflow gateway', () => {
  it('allows anonymous chat without leaking OpenAI credentials, organization or routing', async () => {
    mockProcessEnv({ MLFLOW_GATEWAY_API_KEY: undefined });
    const provider = await load('chat-model');
    expect(provider.id()).toBe('mlflow-gateway:chat-model');
    expect(await provider.callApi('hello')).toMatchObject({
      output: 'gateway output',
      tokenUsage: { total: 7, prompt: 4, completion: 3, numRequests: 1 },
    });
    expect(request).toHaveBeenCalledOnce();
    const [sent] = request.mock.calls[0];
    expect(sent.url).toBe('https://process.test/gateway/mlflow/v1/chat/completions');
    expect(sent.method).toBe('POST');
    expect(sent.headers.get('authorization')).toBeNull();
    expect(sent.headers.get('openai-organization')).toBeNull();
    expect(sent.headers.get('content-type')).toBe('application/json');
    expect(await sent.json()).toMatchObject({
      model: 'chat-model',
      messages: [{ role: 'user', content: 'hello' }],
    });
  });

  it('aborts the outgoing MLflow request when its caller cancels', async () => {
    const p = await load('chat-model');
    const controller = new AbortController();
    request.mockImplementationOnce(async (sent) => {
      controller.abort();
      sent.signal.throwIfAborted();
      return Response.json({});
    });
    await expect(
      p.callApi('hello', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(request.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('sends the inline token to the explicit normalized URL and omits it from saved configuration', async () => {
    const provider = await load('model', {
      id: 'customer-id',
      env: providerEnv,
      config: { gatewayUrl: ' https://configured.test/// ', apiKey: 'inline-token' },
    });
    await provider.callApi('hello');
    const [sent] = request.mock.calls[0];
    expect(sent.url).toBe('https://configured.test/gateway/mlflow/v1/chat/completions');
    expect(sent.headers.get('authorization')).toBe('Bearer inline-token');
    expect(provider.id()).toBe('customer-id');
    const saved = JSON.stringify(provider);
    expect(JSON.parse(saved)).toMatchObject({ provider: 'mlflow-gateway', model: 'model' });
    expect(JSON.parse(saved).config).not.toHaveProperty('apiKey');
    expect(saved).not.toContain('inline-token');
  });

  it.each([
    ['process', undefined, undefined, 'https://process.test', 'Bearer process-token'],
    ['provider', providerEnv, undefined, 'https://provider.test', 'Bearer provider-token'],
    [
      'custom key',
      { ...providerEnv, AZURE_API_KEY: 'selected-key' },
      'AZURE_API_KEY',
      'https://provider.test',
      'Bearer selected-key',
    ],
    [
      'cleared key',
      { ...providerEnv, MLFLOW_GATEWAY_API_KEY: '' },
      undefined,
      'https://provider.test',
      null,
    ],
  ] as const)(
    'sends the effective token and URL for %s',
    async (_source, env, apiKeyEnvar, host, authorization) => {
      const provider = await load('chat-model', {
        config: { apiKeyEnvar },
        env,
      });
      await provider.callApi('hello');
      const [sent] = request.mock.calls[0];
      expect(sent.url).toBe(host + '/gateway/mlflow/v1/chat/completions');
      expect(sent.headers.get('authorization')).toBe(authorization);
    },
  );

  it('preserves an explicit authorization header and reports a rejected credential', async () => {
    request.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'unauthorized' } },
        { status: 401, statusText: 'Unauthorized' },
      ),
    );
    const provider = await load('chat-model', {
      config: { headers: { Authorization: 'Basic dXNlcjpwYXNz' } },
    });
    expect((await provider.callApi('hello')).error).toContain('401 Unauthorized');
    expect(request.mock.calls[0][0].headers.get('authorization')).toBe('Basic dXNlcjpwYXNz');
  });

  it('names the gateway credential when it is required and stops before sending', async () => {
    mockProcessEnv({ MLFLOW_GATEWAY_API_KEY: undefined });
    const provider = await load('chat-model', {
      config: { apiKeyRequired: true },
    });
    await expect(provider.callApi('hello')).rejects.toThrow(
      /MLflow Gateway Bearer token is not set.*MLFLOW_GATEWAY_API_KEY/,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('requires both an endpoint name and gateway URL', async () => {
    await expect(load('  ')).rejects.toThrow('endpoint name is required');
    mockProcessEnv({ MLFLOW_GATEWAY_URL: '' });
    await expect(load('chat-model')).rejects.toThrow('MLFLOW_GATEWAY_URL');
  });
});
