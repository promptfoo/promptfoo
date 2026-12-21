import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { createResponseMessage } from '../../factories/literalFixtures';
import { mockHttp } from '../mockHttp';
import { withoutCache } from './shared';

import type { LoadApiProviderContext } from '../../../src/types/index';

const native = 'https://api.openai.com/v1';
const gateway = 'https://gateway.example/v1';
const http = mockHttp('OPENAI_');
aroundEach(withoutCache);
afterEach(() => vi.unstubAllEnvs());

type Options = {
  config?: Record<string, unknown>;
  env?: LoadApiProviderContext['env'];
  promptModel?: string;
  inputTokens?: number;
};

async function request(route: string, { config, env, promptModel, inputTokens = 2000 }: Options) {
  const provider = await loadApiProvider('openai:' + route, {
    options: { id: 'configured ID', config: { apiKey: 'key', ...config }, env },
  });
  const details = { cached_tokens: 500, cache_write_tokens: 250 };
  http.mockImplementationOnce(async ({ url }) => {
    if (url.endsWith('/chat/completions')) {
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'Ready' } }],
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: 1000,
          prompt_tokens_details: details,
        },
      });
    }
    return Response.json({
      status: 'completed',
      service_tier: 'default',
      output: [createResponseMessage('Ready')],
      usage: { input_tokens: inputTokens, output_tokens: 1000, input_tokens_details: details },
    });
  });
  const override = { passthrough: { model: promptModel } };
  const prompt = { raw: 'Hello', label: 'override', config: override };
  const result = await provider.callApi('Hello', promptModel ? { vars: {}, prompt } : undefined);
  expect(result.output).toBe('Ready');
  expect(provider.id()).toBe('configured ID');
  expect(http).toHaveBeenCalledOnce();
  const req = http.mock.lastCall![0];
  expect(req.method).toBe('POST');
  const body = await req.json();
  return {
    url: req.url,
    cost: result.cost,
    settings: {
      service_tier: body.service_tier,
      model: body.model,
      reasoning: body.reasoning,
      reasoning_effort: body.reasoning_effort,
      verbosity: body.text?.verbosity,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      max_output_tokens: body.max_output_tokens,
      max_completion_tokens: body.max_completion_tokens,
    },
  };
}

it('sends a transcription model name selected by a prompt on a compatible gateway', async () => {
  const promptModel = 'gpt-live-transcribe';
  const apiBaseUrl = 'https://proxy.api.openai.com/v1';
  const config = { apiBaseUrl, service_tier: 'fast', passthrough: { service_tier: 'priority' } };
  const sent = await request('chat:gpt-4.1', { config, promptModel });
  expect(sent.url).toBe(apiBaseUrl + '/chat/completions');
  expect(sent.settings).toMatchObject({ model: promptModel, service_tier: 'fast' });
});

it.each([
  'o1',
  'o1-2024-12-17',
  'o3-mini',
  'o3-mini-2025-01-31',
  'o4-mini',
  'o4-mini-2025-04-16',
  'gpt-4.1-nano',
  'gpt-4.1-nano-2025-04-14',
  'gpt-4o-2024-05-13',
])('rejects retired %s on the native API and retains Chat routing on a gateway', async (model) => {
  await expect(loadApiProvider('openai:' + model)).rejects.toThrow(model + ' has been retired');
  expect(http).not.toHaveBeenCalled();
  const sent = await request(model, { config: { apiBaseUrl: gateway } });
  expect(sent.url).toBe(gateway + '/chat/completions');
  expect(sent.settings.model).toBe(model);
});

describe('Trusted-access provider requests', () => {
  const blue = 'gpt-daybreak-blue-latest';
  const red = 'gpt-daybreak-red-latest';
  const chat = { reasoning_effort: 'high' };
  const responses = { reasoning: { effort: 'high' } };

  it.each([
    [
      blue,
      0.02645,
      {
        config: { apiHost: 'api.openai.com', apiBaseUrl: gateway },
        env: { OPENAI_API_BASE_URL: 'https://another.example/v1' },
      },
    ],
    [red, 0.09515625, {}],
    ['gpt-5.6-cyber', 0.09515625, {}],
    ['gpt-rosalind-research', 0.03275, {}],
  ] as const)(
    'routes native %s to Responses and bills reads and writes',
    async (model, cost, options: Options) => {
      const sent = await request(model, { ...options, config: { ...chat, ...options.config } });
      expect(sent).toEqual({
        url: native + '/responses',
        settings: { model, ...responses },
        cost: expect.closeTo(cost, 10),
      });
    },
  );

  it.each([
    ['responses:gpt-4.1', blue, 'provider', 272_000, 1.10645],
    ['responses:gpt-4.1', blue, 'prompt', 272_001, 2.202908],
    ['responses:gpt-4.1', red, 'provider', 272_000, 3.47015625],
    ['responses:gpt-4.1', red, 'prompt', 272_001, undefined],
    [blue, red, 'provider', 2000, 0.09515625],
    [blue, red, 'prompt', 2000, 0.09515625],
  ] as const)(
    'replaces %s with %s from %s and bills %i input tokens',
    async (route, model, owner, inputTokens, cost) => {
      const options =
        owner === 'provider'
          ? { config: { ...chat, passthrough: { model } } }
          : { config: chat, promptModel: model };
      const sent = await request(route, { ...options, inputTokens });
      expect(sent.url).toBe(native + '/responses');
      expect(sent.settings).toEqual({ model, ...responses });
      expect(sent.cost).toEqual(cost === undefined ? undefined : expect.closeTo(cost, 10));
    },
  );

  it.each([blue, red, 'openai/' + blue, 'openai/' + red])(
    'uses reasoning in Chat for %s without a default token cap',
    async (model) => {
      const sent = await request('chat:' + model, { config: chat });
      expect(sent.settings).toEqual({ model, ...chat });
    },
  );

  it.each([
    ['chat', red, 'max_completion_tokens', chat],
    ['responses', 'openai/' + red, 'max_output_tokens', responses],
    ['responses', 'openai/' + blue, 'max_output_tokens', responses],
  ] as const)('sends the explicit %s token limit for %s', async (api, model, limit, reasoning) => {
    const config = { ...chat, [limit]: 8192, max_tokens: 100, temperature: 0.7 };
    const sent = await request(api + ':' + model, { config });
    expect(sent.settings).toEqual({ model, [limit]: 8192, ...reasoning });
  });

  it.each([
    [blue + '-custom', 'chat', 'max_tokens'],
    ['custom-' + red, 'responses', 'max_output_tokens'],
  ])('keeps standard generation defaults for the similar alias %s', async (model, api, limit) => {
    const sent = await request(api + ':' + model, { config: chat });
    expect(sent.settings).toEqual({ model, temperature: 0, [limit]: 1024 });
  });

  it.each([
    ['gpt-rosalind-research', 'chat/completions'],
    [blue, 'chat/completions'],
    ['responses:' + blue, 'responses'],
    ['chat:' + blue, 'chat/completions'],
  ])('leaves gateway pricing unspecified for %s', async (route, endpoint) => {
    const sent = await request(route, { config: chat, env: { OPENAI_API_BASE_URL: gateway } });
    expect(sent.url).toBe(gateway + '/' + endpoint);
    expect(sent.settings.model).toBe(route.split(':').at(-1));
    expect(sent.cost).toBeUndefined();
  });
});

describe('Azure deployment capabilities on the Responses endpoint', () => {
  const host = 'resource.openai.azure.com';
  const azure = 'https://' + host + '/openai/v1';
  const deployment = 'company-gpt-54-prod';
  const alternate = 'deployment-b';
  const known = 'gpt-4.1';
  const fineTuned = 'ft:gpt-4.1-2025-04-14:org:custom:id';
  const verbosity = { verbosity: 'low' };
  const hints = {
    ...verbosity,
    reasoning_effort: 'high',
    reasoning: { summary: 'concise' },
    temperature: 0.7,
  };
  const reasoning = { ...verbosity, reasoning: { effort: 'high', summary: 'concise' } };
  const nestedEffort = { reasoning: { effort: 'medium' } };
  const sampling = { temperature: 0.7, max_output_tokens: 1024 };
  const defaults = { ...verbosity, temperature: 0, max_output_tokens: 1024 };

  async function settings(options: Options, baseUrl = azure) {
    const sent = await request('responses:' + deployment, options);
    expect(sent.url).toBe(baseUrl + '/responses');
    return sent.settings;
  }

  it.each([
    [known, undefined, hints, sampling],
    [undefined, known, hints, sampling],
    [fineTuned, undefined, hints, sampling],
    [undefined, fineTuned, hints, sampling],
    [alternate, fineTuned, hints, sampling],
    [deployment, undefined, hints, reasoning],
    [undefined, deployment, hints, reasoning],
    [alternate, undefined, hints, reasoning],
    [alternate, undefined, { ...nestedEffort, temperature: 0.7 }, nestedEffort],
    [undefined, alternate, hints, reasoning],
    [known, alternate, hints, reasoning],
    ['gpt-5', undefined, hints, reasoning],
    [alternate, undefined, verbosity, defaults],
    [undefined, alternate, verbosity, defaults],
  ] as const)(
    'selects settings for provider %s with prompt %s and hints %j',
    async (model, promptModel, hints, expected) => {
      const config = { apiBaseUrl: azure, ...hints, ...(model && { passthrough: { model } }) };
      expect(await settings({ config, promptModel })).toEqual({
        model: promptModel ?? model,
        ...expected,
      });
    },
  );

  it('keeps explicit sampling and token limit when reasoning is disabled', async () => {
    const sampling = { temperature: 0.7, max_output_tokens: 2000 };
    const config = {
      apiBaseUrl: azure,
      passthrough: { model: alternate },
      reasoning_effort: 'none',
      ...sampling,
    };
    expect(await settings({ config })).toEqual({
      model: alternate,
      reasoning: { effort: 'none' },
      ...sampling,
    });
  });

  it.each(['apiHost', 'provider env', 'process env'])(
    'detects the Azure host from %s',
    async (source) => {
      if (source === 'process env') {
        vi.stubEnv('OPENAI_API_BASE_URL', azure);
      }
      const env = source === 'provider env' ? { OPENAI_API_BASE_URL: azure } : undefined;
      const apiHost = source === 'apiHost' ? host : undefined;
      const url = apiHost ? 'https://' + host + '/v1' : azure;
      const config = { apiHost, reasoning_effort: 'medium', temperature: 0.7 };
      expect(await settings({ config, env }, url)).toEqual({
        model: deployment,
        reasoning: { effort: 'medium' },
      });
    },
  );

  it('ignores an Azure domain embedded in a different host’s path', async () => {
    const url = gateway + '/openai.azure.com/v1';
    const config = { apiBaseUrl: url, ...hints };
    expect(await settings({ config }, url)).toEqual({ model: deployment, ...sampling });
  });
});
