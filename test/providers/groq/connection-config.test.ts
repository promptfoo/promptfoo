import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { createResponseMessage, replyWithUsage } from '../../factories/literalFixtures';
import { expectMissingKeys } from '../../util/matchers';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp, queueJson } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';
import { installTracerSpy } from '../openai/tracing';

const send = mockHttp('GROQ_');
const gpt = 'openai/gpt-oss-120b';
const qwen = 'qwen/qwen3.6-27b';
const retired = 'deepseek-r1-distill-llama-70b';
const sampling = { temperature: 0.7, reasoning_effort: 'medium' };
const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
const chatReply = { choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }], usage };
const responsesReply = {
  id: 'reply',
  output: [createResponseMessage('Hello')],
  usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
};

aroundEach(withCompletedCache);
beforeEach(() => {
  send.mockImplementation(async () => Response.json(chatReply));
  return mockProcessEnv({
    GROQ_API_KEY: 'groq-key',
    GROQ_PROXY_KEY: 'host-key',
    OPENAI_API_KEY: 'unrelated',
    OPENAI_API_BASE_URL: 'https://unrelated.invalid/v1',
    OPENAI_API_HOST: 'unrelated.invalid',
  });
});

const sent = () => send.mock.lastCall![0];

const load = (id: string, config: Record<string, unknown>) =>
  loadApiProvider(id, { options: { config } });

describe.each([
  {
    prefix: 'groq',
    endpoint: 'chat/completions',
    reply: chatReply,
    reasoning: { reasoning_effort: 'medium' },
    tiers: ['auto', 'on_demand', 'flex', 'performance'],
    invalid: 'priority',
  },
  {
    prefix: 'groq:responses',
    endpoint: 'responses',
    reply: responsesReply,
    reasoning: { reasoning: { effort: 'medium' } },
    tiers: ['auto', 'default', 'flex'],
    invalid: 'performance',
  },
])('$prefix requests', ({ prefix, endpoint, reply, reasoning, tiers, invalid }) => {
  const id = prefix + ':' + gpt;
  beforeEach(() => {
    send.mockImplementation(async () => Response.json(reply));
  });

  it('sends reasoning and temperature to Groq with its native key', async () => {
    const provider = await load(id, { ...sampling, passthrough: { service_tier: null } });
    expect(provider.id()).toBe(id);
    const tokenUsage = { prompt: 5, completion: 2, total: 7, numRequests: 1 };
    expect(await provider.callApi('hello')).toMatchObject(replyWithUsage('Hello', tokenUsage));
    expect(sent().url).toBe('https://api.groq.com/openai/v1/' + endpoint);
    expect(sent().headers.get('authorization')).toBe('Bearer groq-key');
    const body = await sent().json();
    expect(body).toMatchObject({ model: gpt, temperature: 0.7, service_tier: null, ...reasoning });
  });

  it('selects the prompt model without changing the next request for the retired R1', async () => {
    if (prefix === 'groq') {
      mockProcessEnv({ OPENAI_MAX_TOKENS: '321' });
    }
    const regularId = prefix + ':' + retired;
    const passthrough = { model: retired, service_tier: 'auto' };
    const provider = await load(regularId, { ...sampling, passthrough });
    const config = { passthrough: { model: qwen, service_tier: null } };
    await provider.callApi('hello', { vars: {}, prompt: { raw: 'hello', label: 'qwen', config } });
    const selected = await sent().json();
    expect(selected).toMatchObject({
      model: qwen,
      temperature: 0.7,
      service_tier: null,
      ...reasoning,
    });
    expectMissingKeys(selected, 'max_tokens', 'max_completion_tokens', 'max_output_tokens');

    await provider.callApi('hello');
    const regular = await sent().json();
    expect(regular).toMatchObject({ model: retired, temperature: 0.7, service_tier: 'auto' });
    expectMissingKeys(regular, 'reasoning_effort', 'reasoning');
    expect(provider.id()).toBe(regularId);
  });

  it('uses a configured proxy and key while retaining the Groq trace and redacting its settings', async () => {
    const spans = installTracerSpy();
    const model = 'private/model:version';
    const apiBaseUrl = 'https://proxy.example/groq';
    const config = { apiBaseUrl, apiKeyEnvar: 'GROQ_PROXY_KEY', temperature: 0.6, max_tokens: 100 };
    const provider = await loadApiProvider(prefix + ':' + model, {
      options: { id: 'customer:label', config: { ...config, apiKey: 'explicit-secret' } },
    });
    expect(provider.id()).toBe('customer:label');
    expect(JSON.parse(JSON.stringify(provider))).toMatchObject({ provider: prefix, model, config });
    expect(JSON.stringify(provider)).not.toContain('explicit-secret');
    await provider.callApi('hello');
    expect(sent().url).toBe(config.apiBaseUrl + '/' + endpoint);
    expect(sent().headers.get('authorization')).toBe('Bearer explicit-secret');
    const body = await sent().json();
    expect(body).toMatchObject({ model });
    expectMissingKeys(body, 'apiBaseUrl', 'apiKeyEnvar');
    expect(JSON.stringify(body)).not.toContain('explicit-secret');
    expect(spans.map((span) => span.attributes['gen_ai.provider.name'])).toContain('groq');
  });

  it('uses the selected process key, falling back to its scoped value at the explicit host', async () => {
    const apiBaseUrl = 'https://secondary.invalid/v1';
    const config = { apiKeyEnvar: 'GROQ_PROXY_KEY', apiHost: 'proxy.invalid', apiBaseUrl };
    const env = { GROQ_PROXY_KEY: 'scoped-key' };
    const provider = await loadApiProvider(id, { options: { config, env } });
    await provider.callApi('first');
    expect(sent().url).toBe('https://proxy.invalid/v1/' + endpoint);
    expect(sent().headers.get('authorization')).toBe('Bearer host-key');
    mockProcessEnv({ GROQ_PROXY_KEY: undefined });
    await provider.callApi('second');
    expect(sent().headers.get('authorization')).toBe('Bearer scoped-key');
  });

  const apiKeyEnvarCases = [undefined, 'GROQ_MISSING_KEY'];
  it.each(apiKeyEnvarCases)('rejects missing key %s before dispatch', async (apiKeyEnvar) => {
    if (!apiKeyEnvar) {
      mockProcessEnv({ GROQ_API_KEY: undefined });
    }
    const config = { apiKeyEnvar, apiBaseUrl: 'http://127.0.0.1:9000/groq' };
    const env = { OPENAI_API_KEY: 'unrelated-scoped' };
    const provider = await loadApiProvider(id, { options: { config, env } });
    await expect(provider.callApi('hello')).rejects.toThrow(apiKeyEnvar ?? 'GROQ_API_KEY');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(tiers)('sends the supported service tier %s', async (service_tier) => {
    const provider = await load(id, { service_tier });
    await provider.callApi('hello');
    expect(await sent().json()).toMatchObject({ service_tier });
  });

  it('rejects an unsupported service tier before dispatch', async () => {
    const provider = await load(id, { service_tier: invalid });
    await expect(provider.callApi('hello')).rejects.toThrow('service_tier "' + invalid + '"');
    expect(send).not.toHaveBeenCalled();
  });
});

it('maps the legacy limit for Qwen distilled from R1 and restores it for the retired Llama', async () => {
  const model = 'deepseek-r1-distill-qwen-32b';
  const reasoning_format = 'hidden';
  const provider = await load('groq:' + model, { ...sampling, max_tokens: 100, reasoning_format });
  await provider.callApi('hello');
  const qwenBody = await sent().json();
  expect(qwenBody).toMatchObject({
    model,
    ...sampling,
    max_completion_tokens: 100,
    reasoning_format: 'hidden',
  });
  expect(qwenBody).not.toHaveProperty('max_tokens');

  const prompt = { raw: 'hello', label: 'r1', config: { passthrough: { model: retired } } };
  await provider.callApi('hello', { vars: {}, prompt });
  const llamaBody = await sent().json();
  expect(llamaBody).toMatchObject({ model: retired, temperature: 0.7, max_tokens: 100 });
  expectMissingKeys(llamaBody, 'max_completion_tokens', 'reasoning_effort');
});

it.each([
  [4096, {}, 4096],
  [0, {}, 0],
  [4096, { max_completion_tokens: 512 }, 512],
] as const)('applies Qwen limit %i with override %j', async (limit, override, expected) => {
  const provider = await load('groq:llama-3.3-70b-versatile', {
    max_tokens: 2048,
    max_completion_tokens: limit,
    reasoning_effort: 'none',
    passthrough: { model: qwen, ...override },
  });
  await provider.callApi('hello');
  const body = await sent().json();
  expect(body).toMatchObject({
    model: qwen,
    max_completion_tokens: expected,
    reasoning_effort: 'none',
  });
  expect(body).not.toHaveProperty('max_tokens');
});

it('omits an inherited OpenAI limit when passthrough switches a regular model to GPT-OSS', async () => {
  mockProcessEnv({ OPENAI_MAX_TOKENS: '321' });
  const provider = await load('groq:llama-3.3-70b-versatile', {
    omitDefaults: true,
    include_reasoning: false,
    reasoning_effort: 'low',
    passthrough: { model: 'gpt-oss-safeguard' },
  });
  await provider.callApi('hello');
  const body = await sent().json();
  const model = 'gpt-oss-safeguard';
  expect(body).toMatchObject({ model, reasoning_effort: 'low', include_reasoning: false });
  expectMissingKeys(body, 'max_tokens', 'max_completion_tokens');
});

it('honors inherited o1 temperature restrictions', async () => {
  const provider = await load('groq:o1-mini', { temperature: 0.6, max_tokens: 100 });
  await provider.callApi('hello');
  const body = await sent().json();
  expect(body).not.toHaveProperty('temperature');
  expect(body).toMatchObject({ max_completion_tokens: 100 });
});

it('sends compound tools and search settings', async () => {
  const exclude_domains = ['example.com'];
  const enabled_tools = ['code_interpreter', 'web_search'];
  const tools = { enabled_tools, wolfram_settings: { authorization: 'test-key' } };
  const search_settings = { exclude_domains, include_domains: ['trusted.com'], country: 'US' };
  const config = { compound_custom: { tools }, search_settings };
  const provider = await load('groq:groq/compound', config);
  await provider.callApi('hello');
  const actual = await sent().json();
  expect(actual).toMatchObject({ ...config, messages: [{ role: 'user', content: 'hello' }] });
});

it.each([null, 123])('returns the HTTP error for malformed model %s', async (model) => {
  const passthrough = { model };
  const provider = await load('groq:llama-3.3-70b-versatile', { max_tokens: 100, passthrough });
  queueJson(send, { error: { message: 'Expected a model name' } }, { status: 400 });
  const result = await provider.callApi('hello');
  expect(result.error).toContain('Expected a model name');
  expect(result.metadata?.http?.status).toBe(400);
  expect(send).toHaveBeenCalledOnce();
  expect(await sent().json()).toMatchObject({ model, max_tokens: 100 });
});

it('reports response API errors with status and transport failures', async () => {
  const provider = await load('groq:responses:' + gpt, { maxRetries: 0 });
  send
    .mockResolvedValueOnce(Response.json({ error: { message: 'bad request' } }, { status: 400 }))
    .mockRejectedValue(new Error('network failure'));
  expect((await provider.callApi('hello')).error).toContain('400');
  expect((await provider.callApi('hello')).error).toContain('network failure');
});

const compound = 'groq/compound';
const search = { tools: { enabled_tools: ['web_search'] } } as const;
const interpreter = { tools: { enabled_tools: ['code_interpreter'] } } as const;
const domains = { country: 'US', include_domains: ['example.com'] } as const;
const controls = [
  { key: 'include_reasoning', model: gpt, providerValue: true, promptValue: false },
  { key: 'reasoning_format', model: qwen, providerValue: 'parsed', promptValue: 'hidden' },
  { key: 'compound_custom', model: compound, providerValue: search, promptValue: interpreter },
  {
    key: 'search_settings',
    model: compound,
    providerValue: domains,
    promptValue: { country: 'GB' },
  },
] as const;
it.each(controls)('applies the prompt value of $key to one $model request', async (row) => {
  const { key, model, providerValue, promptValue } = row;
  const defaults = await load('groq:' + model, { [key]: providerValue, temperature: 0.8 });
  const promptOnly = await load('groq:' + model, {});
  const request = async (
    provider: typeof defaults,
    raw: string,
    config: Record<string, unknown>,
  ) => {
    const result = await provider.callApi(raw, { vars: {}, prompt: { raw, label: raw, config } });
    expect(result.error).toBeUndefined();
    const body = await sent().json();
    expect(body.messages).toEqual([{ role: 'user', content: raw }]);
    return body;
  };
  const config = { [key]: promptValue, temperature: 0.25 };
  const overridden = await request(defaults, 'override', config);
  expect(overridden[key]).toEqual(promptValue);
  expect(overridden.temperature).toBe(0.25);
  expect(await request(defaults, 'clear', { [key]: undefined })).not.toHaveProperty(key);
  const next = await request(defaults, 'defaults', { temperature: 0.5 });
  expect(next[key]).toEqual(providerValue);
  expect(next.temperature).toBe(0.5);
  expect((await request(promptOnly, 'once', { [key]: promptValue }))[key]).toEqual(promptValue);
  expect(await request(promptOnly, 'again', {})).not.toHaveProperty(key);
});
