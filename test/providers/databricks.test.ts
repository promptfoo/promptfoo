import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { loadApiProvider } from '../../src/providers';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

const request = mockHttp('OPENAI_');
aroundEach(withoutCache);
const providerEnv = {
  DATABRICKS_WORKSPACE_URL: 'https://provider.test',
  DATABRICKS_TOKEN: 'provider-token',
};
const suiteEnv = {
  DATABRICKS_WORKSPACE_URL: 'https://suite.test',
  DATABRICKS_TOKEN: 'suite-token',
};

beforeEach(() => {
  request.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
  );
  return mockProcessEnv({
    DATABRICKS_WORKSPACE_URL: 'https://process.test',
    DATABRICKS_TOKEN: 'process-token',
  });
});

function expectEndpoint(workspace: string, key: string) {
  expect(request).toHaveBeenCalledOnce();
  const [sent] = request.mock.calls[0];
  expect(sent.url).toBe(workspace + '/serving-endpoints/chat/completions');
  expect(sent.headers.get('authorization')).toBe('Bearer ' + key);
}

describe('Databricks chat endpoints', () => {
  it.each(['system.ai.gpt-6-3-astra', 'system.ai.amazon-ergo-1-0'])(
    'routes %s through Unity Gateway with model defaults',
    async (model) => {
      const provider = await loadApiProvider('databricks:' + model, {
        options: { env: providerEnv },
      });
      expect((await provider.callApi('hello')).output).toBe('answer');
      const [sent] = request.mock.calls[0];
      expect(sent.url).toBe('https://provider.test/ai-gateway/mlflow/v1/chat/completions');
      expect(sent.headers.get('authorization')).toBe('Bearer provider-token');
      const body = await sent.json();
      expect(body.model).toBe(model);
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('max_tokens');
    },
  );

  it('applies GPT request rules without changing the service name', async () => {
    const model = 'system.ai.gpt-6-3-astra';
    const provider = await loadApiProvider('databricks:' + model, {
      options: {
        env: providerEnv,
        config: { temperature: 0.5, max_tokens: 1024, reasoning_effort: 'low' },
      },
    });
    expect((await provider.callApi('hello')).output).toBe('answer');
    const body = await request.mock.calls[0][0].json();
    expect(body).toMatchObject({ model, max_completion_tokens: 1024, reasoning_effort: 'low' });
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it.each([
    ['databricks-meta-llama-3-3-70b-instruct', true],
    ['customer-endpoint', false],
  ] as const)(
    'posts the model %s, generation options and usage context to the configured workspace',
    async (model, isPayPerToken) => {
      const provider = await loadApiProvider('databricks:' + model, {
        options: {
          env: providerEnv,
          config: {
            workspaceUrl: 'https://configured.test/',
            apiKey: 'configured-token',
            isPayPerToken,
            temperature: 0.3,
            max_tokens: 100,
            top_p: 0.9,
            usageContext: { project: 'checks', team: 'engineering' },
            passthrough: { custom_field: 7, usage_context: { project: 'stale' } },
          },
        },
      });
      expect(await provider.callApi('hello')).toMatchObject({
        output: 'answer',
        cached: false,
        tokenUsage: { total: 5, prompt: 3, completion: 2 },
      });
      expectEndpoint('https://configured.test', 'configured-token');
      expect(await request.mock.calls[0][0].json()).toMatchObject({
        model,
        messages: [{ role: 'user', content: 'hello' }],
        temperature: 0.3,
        max_tokens: 100,
        top_p: 0.9,
        usage_context: { project: 'checks', team: 'engineering' },
        custom_field: 7,
      });
    },
  );

  it.each([
    ['provider', providerEnv, suiteEnv, 'https://provider.test', 'provider-token'],
    ['registered suite', undefined, suiteEnv, 'https://suite.test', 'suite-token'],
    ['process', undefined, undefined, 'https://process.test', 'process-token'],
  ] as const)(
    'sends the matching workspace and token from %s settings',
    async (_source, env, registered, workspace, token) => {
      await cliState.withConfig({ env: registered }, async () => {
        const provider = await loadApiProvider('databricks:endpoint', { options: { env } });
        await provider.callApi('hello');
      });
      expectEndpoint(workspace, token);
    },
  );

  it('honors a custom credential variable in the provider scope', async () => {
    const provider = await loadApiProvider('databricks:endpoint', {
      options: {
        env: { ...providerEnv, AZURE_API_KEY: 'selected' },
        config: { apiKeyEnvar: 'AZURE_API_KEY' },
      },
    });
    await provider.callApi('hello');
    expectEndpoint('https://provider.test', 'selected');
  });

  it('uses a caller token when the process token is empty and returns the gateway error', async () => {
    mockProcessEnv({ DATABRICKS_TOKEN: '' });
    request.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'rate limit', type: 'rate_limit' } },
        { status: 429, statusText: 'Too Many Requests' },
      ),
    );
    const provider = await loadApiProvider('databricks:external', {
      env: { DATABRICKS_TOKEN: 'caller-token' },
      options: {
        id: 'customer-chat',
        config: { workspaceUrl: 'https://configured.test', maxRetries: 0 },
      },
    });
    expect(provider.id()).toBe('customer-chat');
    expect((await provider.callApi('hello')).error).toContain('429');
    expectEndpoint('https://configured.test', 'caller-token');
  });

  it('reports the missing workspace before making a request', async () => {
    mockProcessEnv({ DATABRICKS_WORKSPACE_URL: undefined });
    await expect(loadApiProvider('databricks:endpoint')).rejects.toThrow(
      'DATABRICKS_WORKSPACE_URL',
    );
    expect(request).not.toHaveBeenCalled();
  });
});
