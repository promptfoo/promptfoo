import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { createResponseMessage } from '../../factories/literalFixtures';
import { mockHttp } from '../mockHttp';
import { withoutCache } from './shared';

const sol = 'gpt-6-sol';
const luna = 'gpt-6-luna';
const astra = 'gpt-6-astra';
const sol61 = 'gpt-6.1-sol';
const terra61 = 'gpt-6.1-terra';
const astra62 = 'gpt-6.2-astra';
const astra63 = 'gpt-6.3-astra';
const healthcare = 'gpt-6.3-astra-healthcare';
const sol62 = 'gpt-6.2-sol';
const older = 'gpt-4.1';
const chat = 'openai:chat:' + sol;
const responses = 'openai:responses:' + sol;
const router = 'openrouter:openai/' + luna;
const azureChat = 'azure:chat:production';
const azureResponses = 'azure:responses:production';
const proxy = 'https://proxy.example.test/v1';
const text = 'Say ready.';
const user = { role: 'user', content: text };
const tool = {
  type: 'function',
  function: { name: 'get_status', parameters: { type: 'object', properties: {} } },
};
const tools = { tools: [tool], tool_choice: 'required' };
const none = { reasoning_effort: 'none' };
const high = { reasoning_effort: 'high' };
const linked = { previous_response_id: 'resp_previous' };
const sampling = { temperature: 0.4, top_p: 0.8, logprobs: true, top_logprobs: 2 };
const logprobs = 'message.output_text.logprobs';
const encrypted = 'reasoning.encrypted_content';
const limits = ['max_tokens', 'max_output_tokens', 'max_completion_tokens'];
const unsupported = /reasoning effort/;
const needsNone = 'reasoning_effort: none';

const http = mockHttp('OPENAI_');
aroundEach(withoutCache);
beforeEach(() => reply());
afterEach(() => vi.unstubAllEnvs());

function reply(input = 2000) {
  http.mockImplementation(async (post) => {
    const details = { cached_tokens: 500, cache_write_tokens: 250 };
    if (new URL(post.url).pathname.endsWith('/responses')) {
      return Response.json({
        id: 'response',
        status: 'completed',
        output: [
          {
            ...createResponseMessage('Ready'),
            agent: { agent_name: '/root' },
            phase: 'final_answer',
          },
        ],
        usage: { input_tokens: input, output_tokens: 1000, input_tokens_details: details },
      });
    }
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'Ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: input, completion_tokens: 1000, prompt_tokens_details: details },
    });
  });
}

type Config = Record<string, unknown>;
type Extra = { vars?: Record<string, string | boolean>; input?: string; includeLogProbs?: boolean };

function load(route: string, config: Config = {}) {
  return loadApiProvider(route, {
    options: {
      config: { apiKey: 'key', ...config },
      env: { AZURE_API_HOST: 'resource.openai.azure.com' },
    },
  });
}

async function send(
  instance: ReturnType<typeof load>,
  config?: Config,
  { vars, input = text, includeLogProbs }: Extra = {},
) {
  const provider = await instance;
  const ctx =
    config || vars
      ? { vars: vars ?? {}, prompt: { raw: input, label: 'ready', config } }
      : undefined;
  http.mockClear();
  const result = await provider.callApi(input, ctx, { includeLogProbs }).catch((error) => {
    expect(http).not.toHaveBeenCalled();
    throw error;
  });
  expect(result.output).toBe('Ready');
  expect(http).toHaveBeenCalledOnce();
  const post = http.mock.lastCall![0];
  const body: Config = await post.json();
  return { body, url: post.url, cost: result.cost };
}

async function request(route: string, config?: Config, override?: Config, extra?: Extra) {
  return (await send(load(route, config), override, extra)).body;
}

function omitted(body: Config, ...keys: string[]) {
  for (const key of keys) {
    expect(body).not.toHaveProperty(key);
  }
}

function noSampling(body: Config) {
  omitted(body, ...Object.keys(sampling));
}

function update(effort: string) {
  return { type: 'configuration_update', reasoning: { effort } };
}

function history(...items: unknown[]) {
  return { input: JSON.stringify([...items, user]) };
}

describe('GPT-6 Daybreak requests', () => {
  it.each([
    ['gpt-6.2-cyber', 'daybreak_red'],
    ['gpt-6-cyber', 'daybreak_red'],
    [astra63, 'daybreak_blue'],
    [sol61, 'daybreak_blue'],
  ])('selects %s with %s on Responses', async (model, cyber) => {
    const { body, url } = await send(
      load('openai:' + model, {
        access_programs: { cyber },
        reasoning_effort: 'high',
        passthrough: sampling,
      }),
    );
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(body).toMatchObject({
      model,
      access_programs: { cyber },
      reasoning: { effort: 'high' },
    });
    noSampling(body);
  });

  it.each(['gpt-6-cyber', 'gpt-6.2-cyber'])(
    'leaves program selection to OpenAI for %s',
    async (model) => {
      const route = 'openai:responses:' + model;
      await expect(request('openai:chat:' + model)).rejects.toThrow(route);
      await expect(request('openai:chat:openai/' + model)).rejects.toThrow(route);
      await request('openai:chat:' + model, { apiBaseUrl: proxy });
      const body = await request(route);
      omitted(body, 'access_programs', ...limits);
      noSampling(body);
      await expect(request(route, { reasoning_effort: 'minimal' })).rejects.toThrow(unsupported);
    },
  );
});

describe('GPT-6.1 Terra requests', () => {
  it.each([undefined, 'high', 'none'])(
    'preserves sampling only with reasoning disabled (effort %s)',
    async (effort) => {
      const config = { reasoning_effort: effort, temperature: 0.4, top_p: 0.8 };
      const completion = await request('openai:chat:' + terra61, config);
      const response = await request('openai:responses:' + terra61, config);
      expect(completion.reasoning_effort).toBe(effort);
      if (effort === undefined) {
        omitted(response, 'reasoning');
      } else {
        expect(response.reasoning).toEqual({ effort });
      }
      for (const body of [completion, response]) {
        if (effort === 'none') {
          expect(body).toMatchObject({ temperature: 0.4, top_p: 0.8 });
        } else {
          noSampling(body);
        }
      }
    },
  );

  it('requires Responses for tools even with reasoning disabled', async () => {
    const config = { ...none, tools: [tool] };
    await expect(request('openai:chat:' + terra61, config)).rejects.toThrow(
      'Use openai:responses:' + terra61,
    );
    expect(await request('openai:responses:' + terra61, config)).toMatchObject({
      reasoning: { effort: 'none' },
      tools: [{ type: 'function', ...tool.function }],
    });
  });
});

describe.each([
  [sol61, 'GPT-6.1 Sol'],
  [astra62, 'GPT-6.2 Astra'],
  [astra63, 'GPT-6.3 Astra'],
  [healthcare, 'GPT-6.3 Astra Healthcare'],
  [sol62, 'GPT-6.2 Sol'],
])('%s reasoning', (model, label) => {
  const chat = 'openai:chat:' + model;
  const responses = 'openai:responses:' + model;
  it.each(['low', 'medium', 'high', 'xhigh', 'max'])(
    'sends supported effort %s on both endpoints',
    async (effort) => {
      const config = {
        reasoning_effort: effort,
        passthrough: { ...sampling, top_logprobs: 5 },
        verbosity: 'low',
      };
      const completion = await request(chat, config);
      const response = await request(responses, config);
      expect(completion).toMatchObject({ reasoning_effort: effort, verbosity: 'low' });
      expect(response).toMatchObject({ reasoning: { effort }, text: { verbosity: 'low' } });
      for (const body of [completion, response]) {
        omitted(body, ...limits);
        noSampling(body);
      }
    },
  );

  it.each(['none', 'minimal', 'ultra', false, 0, {}])(
    'rejects unsupported passthrough reasoning effort %j on both endpoints',
    async (effort) => {
      const message = label + ' supports reasoning effort';
      await expect(request(chat, { passthrough: { reasoning_effort: effort } })).rejects.toThrow(
        message,
      );
      await expect(request(responses, { passthrough: { reasoning: { effort } } })).rejects.toThrow(
        message,
      );
    },
  );

  it.each([
    { tools: [tool] },
    { functions: [tool.function] },
    { tool_choice: 'auto' },
    { function_call: 'auto' },
  ])('requires Responses for Chat tool configuration %j', async (passthrough) => {
    await expect(request(chat, { passthrough })).rejects.toThrow('Use ' + responses);
  });

  it.each([
    ['openrouter', 'openrouter.ai'],
    ['openai:chat', 'eu.openrouter.ai'],
    ['openai:chat', 'us.openrouter.ai'],
  ])('preserves %s tool routing and reasoning rules at %s', async (route, host) => {
    const apiBaseUrl = 'https://' + host + '/api/v1';
    const qualified = 'openai/' + model;
    const api = load(route + ':' + qualified, { apiBaseUrl });
    const { body, url } = await send(api, { ...high, tools: [tool], temperature: 0.4 });
    expect(url).toBe(apiBaseUrl + '/chat/completions');
    expect(body).toMatchObject({ model: qualified, ...high, tools: [tool] });
    noSampling(body);
    await expect(send(api, { passthrough: { reasoning: { enabled: false } } })).rejects.toThrow(
      label + ' supports reasoning effort',
    );
  });
});

describe('GPT-6.3 Astra', () => {
  const route = 'openai:' + astra63;
  const reasoning = { experimental: { persistent: { deadline: '24h' } } };
  const clock = { type: 'clock' };

  it('preserves persistent reasoning with the hosted clock and no fixed effort', async () => {
    const config = { reasoning, tools: [clock], service_tier: 'fast' };
    const body = await request(route, config);
    expect(body.reasoning).toEqual(reasoning);
    expect(body.tools).toEqual([clock]);
    expect(body.service_tier).toBe('priority');
    omitted(body, 'reasoning_effort');
  });

  it('passes through Responses audio and video inputs with the hosted video tool', async () => {
    const content = [
      { type: 'input_text', text },
      { type: 'input_audio', file_id: 'file-audio' },
      { type: 'input_video_reference', execution: 'server', file_id: 'file-video' },
    ];
    const input = [{ role: 'user', content }];
    const video = { type: 'video_read', execution: 'server' };
    const body = await request(route, { tools: [video] }, {}, { input: JSON.stringify(input) });
    expect(body.input).toMatchObject(input);
    expect(body.tools).toEqual([video]);
  });

  it('rejects conflicting settings after combining provider and prompt options', async () => {
    await expect(request(route, { reasoning, tools: [clock] }, high)).rejects.toThrow(
      'omitting reasoning.effort',
    );
    await expect(request(route, { reasoning })).rejects.toThrow('clock tool');
    await expect(
      request(route, {
        passthrough: { reasoning: { experimental: { persistent: { deadline: '1h' } } } },
      }),
    ).rejects.toThrow('24h');
    await expect(
      request(route, {}, { passthrough: { reasoning: { mode: 'pro' } } }),
    ).rejects.toThrow('Pro mode');
    for (const id of [route, 'openai:chat:' + astra63]) {
      await expect(request(id, { service_tier: 'ultrafast' })).rejects.toThrow(
        'service_tier: fast',
      );
    }
  });
});

describe('GPT-6 native model capabilities', () => {
  it.each([sol, luna, astra, sol61, astra62, sol62, astra63])(
    'omits sampling and leaves reasoning and limits to %s',
    async (model) => {
      const config = { passthrough: sampling, verbosity: 'low' };
      const completion = await request('openai:chat:' + model, config);
      const response = await request('openai:responses:' + model, config);
      expect(completion.verbosity).toBe('low');
      expect(response).toHaveProperty('text.verbosity', 'low');
      for (const body of [completion, response]) {
        expect(body.model).toBe(model);
        omitted(body, 'reasoning_effort', 'reasoning', ...limits);
        noSampling(body);
      }
    },
  );

  it('renders provider efforts on a call without prompt configuration or variables', async () => {
    const completion = await request(chat, { reasoning_effort: () => 'medium' });
    const response = await request(responses, { reasoning: { effort: () => 'xhigh' } });
    expect(completion.reasoning_effort).toBe('medium');
    expect(response.reasoning).toEqual({ effort: 'xhigh' });
  });

  it.each(['minimal', 'ultra', 'unknown', false, 0, {}])(
    'rejects unsupported effort %j',
    async (effort) => {
      await expect(request(responses, { passthrough: { reasoning: { effort } } })).rejects.toThrow(
        unsupported,
      );
    },
  );

  it.each([sol, luna])(
    'allows sampling and tools for %s with disabled reasoning',
    async (model) => {
      const config = { ...tools, ...none, passthrough: sampling };
      expect(await request('openai:chat:' + model, config)).toMatchObject({
        ...sampling,
        ...none,
        ...tools,
      });
      const include = [logprobs, encrypted];
      const body = await request('openai:responses:' + model, { ...config, include });
      expect(body).toMatchObject({ ...sampling, reasoning: { effort: 'none' }, include });
    },
  );

  it.each([astra, sol61, astra62, sol62, astra63])(
    'rejects disabling reasoning on %s even via history and gateway controls',
    async (model) => {
      await expect(request('openai:chat:' + model, { passthrough: none })).rejects.toThrow(
        unsupported,
      );
      const api = load('openai:responses:' + model, { ...linked, passthrough: sampling });
      await expect(send(api, { reasoning: { effort: 'none' } })).rejects.toThrow(unsupported);
      await expect(send(api, {}, history(update('none')))).rejects.toThrow(unsupported);
      noSampling((await send(api)).body);
      const passthrough = { reasoning: { enabled: false } };
      await expect(request('openrouter:openai/' + model, { passthrough })).rejects.toThrow(
        unsupported,
      );
    },
  );

  it.each([
    [astra, { tools: [tool] }],
    [astra, { tool_choice: 'auto' }],
  ])('directs %s Chat tool requests %j to Responses', async (model, passthrough) => {
    await expect(request('openai:chat:' + model, { passthrough })).rejects.toThrow(
      'openai:responses:' + model,
    );
  });

  it('requires disabled reasoning for nonempty Chat tool lists', async () => {
    await expect(request(chat, { tools: [tool] })).rejects.toThrow(needsNone);
    const legacy = { functions: [tool.function], function_call: 'auto' };
    const low = { reasoning_effort: 'low' };
    await expect(
      request(chat, { ...low, passthrough: { functions: legacy.functions } }),
    ).rejects.toThrow(needsNone);
    expect(await request(chat, { ...none, ...legacy })).toMatchObject(legacy);
    const passthrough = { tools: [], functions: [] };
    const body = await request(chat, low, { passthrough });
    omitted(body, 'tools', 'functions');
    expect(passthrough).toEqual({ tools: [], functions: [] });
  });

  it.each([
    ['tool_choice', 'tools', tool],
    ['function_call', 'functions', tool.function],
  ] as const)(
    'requires %s to have a nonempty %s list even at none',
    async (selector, field, definition) => {
      const choice = { [selector]: 'none' };
      await expect(request(chat, { ...none, passthrough: choice })).rejects.toThrow(field);
      const empty = { ...none, passthrough: { ...choice, [field]: [] } };
      await expect(request('azure:chat:' + luna, empty)).rejects.toThrow(field);
      const passthrough = { ...choice, [field]: [definition] };
      expect(await request(chat, { ...none, passthrough })).toMatchObject(passthrough);
    },
  );

  it('rejects reasoning in the shape of the other endpoint', async () => {
    const nested = { reasoning: { effort: 'none' } };
    const flat = 'reasoning_effort';
    await expect(request(chat, { reasoning: { effort: 'high' } })).rejects.toThrow(flat);
    await expect(request(chat, {}, nested)).rejects.toThrow(flat);
    await expect(request(chat, { passthrough: nested })).rejects.toThrow(flat);
    const passthrough = { reasoning_effort: 'max' };
    await expect(request(responses, { passthrough })).rejects.toThrow('reasoning.effort');
  });

  it.each([astra, sol61, astra62, sol62, astra63])(
    'keeps tools and cache options while removing the logprob include for %s',
    async (model) => {
      const include = [logprobs, encrypted];
      const config = {
        reasoning: { effort: 'max', summary: 'auto' },
        max_output_tokens: 4096,
        prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      };
      const body = await request(
        'openai:responses:' + model,
        { ...config, ...tools },
        { passthrough: { include } },
      );
      expect(body).toMatchObject({
        ...config,
        tools: [{ type: 'function', ...tool.function }],
        tool_choice: 'required',
        include: [encrypted],
      });
      expect(include).toEqual([logprobs, encrypted]);
    },
  );
});

describe('GPT-6 model selection', () => {
  it.each([
    'gpt-6.1-sol-2026-09-29',
    'prod-gpt-6.1-sol',
    'openai/ft:gpt-6.1-sol:org:experiment:id',
  ])('applies 6.1 Sol restrictions to %s', async (model) => {
    await expect(request('openai:responses:' + model, none)).rejects.toThrow(unsupported);
  });

  it.each(['gpt-6.10-sol', 'gpt-6.1-solvent'])('keeps %s distinct from 6.1 Sol', async (model) => {
    const config = { ...none, temperature: 0.4 };
    expect(await request('openai:chat:' + model, config)).toMatchObject({ model, ...config });
  });

  it('selects capabilities from the fine-tune base and sends the complete ID', async () => {
    const model = 'ft:gpt-4.1-mini-2025-04-14:org:compare-gpt-6-sol:id';
    const config = { tools: [tool], temperature: 0.4, verbosity: 'low' };
    const completion = await request('openai:chat:' + model, config);
    const response = await request('openai:responses:' + model, config);
    expect(completion).toMatchObject({ model, temperature: 0.4, tools: [tool] });
    expect(response).toMatchObject({
      model,
      temperature: 0.4,
      tools: [{ type: 'function', ...tool.function }],
    });
    omitted(completion, 'verbosity');
    omitted(response, 'text.verbosity');
    await expect(
      request('openai:chat:ft:gpt-6-luna:org:compare-gpt-4.1:id', config),
    ).rejects.toThrow(needsNone);
  });

  it.each(['openai:chat:', 'openai:responses:', 'azure:responses:'])(
    'drops Astra options for a 4.1 prompt on %s',
    async (route) => {
      const config = {
        modelName: astra,
        reasoning_effort: 'max',
        verbosity: 'low',
        temperature: 0.4,
        top_p: 0.8,
      };
      const api = load(route + astra, config);
      const { body } = await send(api, {
        passthrough: { model: older },
        reasoning: { effort: 'max' },
      });
      expect(body).toMatchObject({ model: older, temperature: 0.4, top_p: 0.8 });
      omitted(body, 'reasoning', 'reasoning_effort', 'verbosity', 'text.verbosity');
      const next = (await send(api)).body;
      expect(next.model).toBe(astra);
      const field = route === 'openai:chat:' ? 'reasoning_effort' : 'reasoning.effort';
      expect(next).toHaveProperty(field, 'max');
      noSampling(next);
    },
  );

  it.each([
    [sol61, 0.553175, 1.101354],
    [astra62, 2.2127, 4.405416],
    [astra63, 2.2127, 4.405416],
    [healthcare, 2.2127, 4.405416],
    [sol62, 0.553175, 1.101354],
  ] as const)(
    'applies the %s limits and prices to a prompt override',
    async (model, short, long) => {
      const passthrough = {
        model,
        ...sampling,
        max_tokens: 128,
        max_completion_tokens: 256,
        max_output_tokens: 512,
      };
      const override = { passthrough, reasoning_effort: 'low' };
      const api = load('openai:chat:' + older);
      // 500 cache reads, 250 writes and 1,000 output tokens at the published context rates.
      reply(272_000);
      const { body: completion, cost } = await send(api, override, { includeLogProbs: true });
      expect(cost).toBeCloseTo(short, 10);
      reply(272_001);
      expect((await send(api, override)).cost).toBeCloseTo(long, 10);
      const response = await request('openai:responses:' + older, {}, override);
      expect(completion).toMatchObject({
        model,
        reasoning_effort: 'low',
        max_completion_tokens: 256,
      });
      expect(response).toMatchObject({
        model,
        reasoning: { effort: 'low' },
        max_output_tokens: 512,
      });
      omitted(completion, 'max_tokens', 'max_output_tokens');
      omitted(response, 'max_tokens', 'max_completion_tokens');
      noSampling(completion);
      noSampling(response);
      expect(passthrough.temperature).toBe(0.4);
    },
  );
});

describe('GPT-6 Chat output limits', () => {
  async function cap(route: string, config?: Config, override?: Config, extra?: Extra) {
    const body = await request(route, config, override, extra);
    omitted(body, 'max_tokens');
    return body.max_completion_tokens;
  }

  it('prioritizes passthrough max_tokens on OpenRouter and the explicit completion cap on native Chat', async () => {
    const config = { max_completion_tokens: 55, passthrough: { max_tokens: 99 } };
    expect(await cap(chat, config)).toBe(55);
    expect(await cap(router, config)).toBe(99);
    const passthrough = { max_tokens: 99, max_completion_tokens: 111 };
    expect(await cap(router, { ...config, passthrough })).toBe(111);
    expect(await cap(router, { max_tokens: 77, max_completion_tokens: 88 })).toBe(88);
  });

  it.each([chat, router, azureChat])(
    'uses the prompt cap before provider and environment limits on %s',
    async (route) => {
      vi.stubEnv('OPENAI_MAX_COMPLETION_TOKENS', '900');
      const config = {
        modelName: route === azureChat ? sol : undefined,
        passthrough: { max_completion_tokens: 400 },
      };
      expect(await cap(route, config, { max_tokens: 50 })).toBe(50);
      expect(await cap(route, config, { passthrough: { max_tokens: null } })).toBeUndefined();
    },
  );

  it('limits visible output for disabled native reasoning and for gateway and Azure calls', async () => {
    vi.stubEnv('OPENAI_MAX_TOKENS', '71');
    expect(await cap(chat)).toBeUndefined();
    const active = { apiBaseUrl: proxy, reasoning_effort: 'low' };
    expect(await cap('openai:chat:' + luna, active)).toBeUndefined();
    expect(await cap('truefoundry:account/gpt-6-sol')).toBeUndefined();
    const override = { passthrough: { reasoning_effort: '{{ effort }}' } };
    const body = await request(chat, high, override, { vars: { effort: 'none' } });
    expect(body).toMatchObject({ ...none, max_completion_tokens: 71 });
    expect(await cap(router)).toBe(71);
    expect(await cap('azure:chat:prod-gpt-6-sol')).toBe(71);
  });

  it('prefers a configured reasoning cap for both active and disabled reasoning', async () => {
    vi.stubEnv('OPENAI_MAX_TOKENS', '71');
    vi.stubEnv('OPENAI_MAX_COMPLETION_TOKENS', '72');
    expect(await cap(chat)).toBe(72);
    expect(await cap(chat, none)).toBe(72);
    expect(await cap('azure:chat:' + luna)).toBe(72);
    expect(await cap(chat, { max_tokens: 41 })).toBe(41);
  });
});

describe('GPT-6 reasoning configuration', () => {
  const rendered = { vars: { effort: 'none' } };
  type Vars = { vars: { effort: string } };
  const temperature = 0.3;
  const summary = { summary: 'auto' };
  const disabled = { effort: 'none', summary: 'auto' };

  it('applies the effective prompt effort after the model override', async () => {
    const config = { ...high, temperature };
    const prompt = {
      reasoning_effort: '{{effort}}',
      passthrough: { model: luna, ...high },
      tools: [tool],
    };
    const body = await request('openai:chat:' + older, config, prompt, rendered);
    expect(body).toMatchObject({ model: luna, ...none, tools: [tool], temperature });
    const override = {
      ...high,
      reasoning: summary,
      passthrough: { model: sol, reasoning: { effort: 'none' } },
    };
    const result = await request('openai:responses:' + older, config, override);
    expect(result).toMatchObject({ model: sol, reasoning: disabled, temperature });
  });

  it.each([chat, 'azure:chat:' + luna, 'openrouter:openai/' + sol])(
    'renders only the selected effort callbacks on %s',
    async (route) => {
      const fallback = vi.fn(({ vars }: Vars) => vars.effort);
      const omit = vi.fn(() => undefined);
      const config = { passthrough: { reasoning_effort: fallback }, temperature };
      const body = await request(
        route,
        config,
        { reasoning_effort: omit, tools: [tool] },
        rendered,
      );
      expect(body).toMatchObject({ ...none, temperature, tools: [tool] });
      expect(omit).toHaveBeenCalledOnce();
      expect(fallback).toHaveBeenCalledOnce();
      const shadowed = vi.fn(() => 'none');
      const api = load(route, { reasoning_effort: shadowed, temperature });
      const selected = (await send(api, { passthrough: high })).body;
      expect(selected.reasoning_effort).toBe('high');
      omitted(selected, 'temperature');
      for (const reset of [null, '']) {
        const cleared = (await send(api, { reasoning_effort: () => reset })).body;
        omitted(cleared, 'reasoning_effort', 'temperature');
      }
      expect(shadowed).not.toHaveBeenCalled();
    },
  );

  it.each(['', null])('omits an unset effort %j while retaining its siblings', async (effort) => {
    const reasoning = { effort, ...summary };
    const body = await request(
      responses,
      { reasoning: { effort: 'none' }, temperature },
      { passthrough: { reasoning } },
    );
    expect(body.reasoning).toEqual(summary);
    omitted(body, 'temperature');
    expect(reasoning.effort).toBe(effort);
    omitted(await request(chat, { passthrough: { reasoning_effort: effort } }), 'reasoning_effort');
  });

  it('resolves typed nested effort before passthrough and flat aliases in the same prompt', async () => {
    const unused = vi.fn(() => 'high');
    const reasoning = { effort: '{{effort}}' };
    const override = {
      reasoning,
      passthrough: { reasoning: { effort: '{{budget | load}}', ...summary } },
      reasoning_effort: unused,
    };
    const body = await request(responses, {}, override, rendered);
    expect(body.reasoning).toEqual(disabled);
    expect(unused).not.toHaveBeenCalled();
    omitted(await request(responses, {}, { reasoning }, { vars: { effort: '' } }), 'reasoning');
    expect(reasoning.effort).toBe('{{effort}}');
  });

  it('renders each selected Responses object once and skips the provider on a null reset', async () => {
    const reasoning = vi.fn(() => ({ effort: 'high', ...summary }));
    const override = vi.fn(({ vars }: Vars) => ({ effort: vars.effort }));
    const api = load(responses, { reasoning, temperature });
    const { body } = await send(api, { passthrough: { reasoning: override } }, rendered);
    expect(body).toMatchObject({ reasoning: disabled, temperature });
    expect(override).toHaveBeenCalledOnce();
    for (const reset of [{ reasoning: () => null }, { passthrough: { reasoning: null } }]) {
      omitted((await send(api, reset)).body, 'reasoning', 'temperature');
    }
    expect(reasoning).toHaveBeenCalledOnce();
  });

  it('inherits a flat provider callback only when the prompt omits effort', async () => {
    const effort = vi.fn(() => 'high');
    const api = load(responses, { reasoning_effort: effort, reasoning: summary });
    const changed = await send(api, { reasoning: { effort: 'none' } });
    expect(changed.body.reasoning).toEqual(disabled);
    expect(effort).not.toHaveBeenCalled();
    const inherited = await send(api, { reasoning: { summary: 'detailed' } });
    expect(inherited.body.reasoning).toEqual({ effort: 'high', summary: 'detailed' });
    expect(effort).toHaveBeenCalledOnce();
  });

  it.each([responses, 'azure:responses:' + sol])(
    'skips an overridden template and renders its sibling on %s',
    async (route) => {
      const reasoning = { effort: '{{budget | load}}', summary: '{{summary}}' };
      for (const config of [{ reasoning }, { passthrough: { reasoning } }]) {
        const api = load(route, config);
        const options = { vars: summary };
        expect((await send(api, none, options)).body.reasoning).toEqual(disabled);
        const fallback = await send(api, {}, { vars: { ...summary, budget: '"high"' } });
        expect(fallback.body.reasoning).toEqual({ effort: 'high', ...summary });
      }
    },
  );

  it('rejects malformed Responses reasoning after rendering either layer', async () => {
    const error = /reasoning.*object/;
    await expect(request(responses, { passthrough: { reasoning: 'none' } })).rejects.toThrow(error);
    await expect(request(responses, {}, { reasoning: () => ['none'] })).rejects.toThrow(error);
  });
});

describe('GPT-6 Responses sampling with history', () => {
  const off = update('none');
  const on = update('high');
  const explicit = { ...high, temperature: 0.3 };
  const ref = { type: 'item_reference', id: 'item_opaque' };
  async function temperature(config: Config, ...items: unknown[]) {
    const body = await request(responses, config, {}, history(...items));
    return body.temperature;
  }

  it('defaults temperature only with a known disabled effort and allows explicit overrides', async () => {
    const omitted = { ...none, omitDefaults: true };
    expect(await temperature(none)).toBe(0);
    expect(await temperature(omitted)).toBeUndefined();
    expect(await temperature({ ...none, passthrough: { temperature: undefined } })).toBeUndefined();
    expect(await temperature({ ...linked, ...high }, off)).toBe(0);
    vi.stubEnv('OPENAI_TEMPERATURE', '0.45');
    expect(await temperature(omitted)).toBe(0.45);
    expect(await temperature({ ...none, temperature: 0.2 })).toBe(0.2);
  });

  it.each([linked, { passthrough: { conversation: 'conv_previous' } }])(
    'defers explicit sampling to the API for opaque history %j',
    async (previous) => {
      const options = { temperature: 0.3, top_p: 0.8, include: [logprobs] };
      expect(await request(responses, { ...previous, ...high, ...options })).toMatchObject(options);
      expect(await temperature({ ...previous, ...none })).toBeUndefined();
    },
  );

  it('uses the last update in the final input for sampling and preserves request reasoning', async () => {
    const include = [logprobs, encrypted];
    const input = [on, user, off, user];
    const config = { ...high, passthrough: { ...sampling, input, include } };
    const body = await request(responses, config, {}, history(on));
    expect(body).toMatchObject({ input, reasoning: { effort: 'high' }, ...sampling, include });
    const reverse = { ...linked, ...none, passthrough: { ...sampling, include } };
    const reversed = await request(responses, reverse, {}, history(off, on));
    noSampling(reversed);
    expect(reversed.reasoning).toEqual({ effort: 'none' });
    expect(reversed.include).toEqual([encrypted]);
  });

  it('validates earlier updates and the request even when followed by a supported effort', async () => {
    const config = { passthrough: { reasoning: { effort: 'ultra' } } };
    await expect(temperature(config, off)).rejects.toThrow(unsupported);
    await expect(temperature(none, update('ultra'), off)).rejects.toThrow(unsupported);
  });

  it.each([ref, { id: 'item_opaque' }, { id: 'item_opaque', type: null }])(
    'treats %j as opaque even after an effort update',
    async (item) => {
      expect(await temperature(none, off, item)).toBeUndefined();
      expect(await temperature(explicit, item)).toBe(0.3);
    },
  );

  it('takes an update following an opaque reference', async () => {
    expect(await temperature({ ...none, temperature: 0.3 }, ref, on)).toBeUndefined();
    expect(await temperature(high, ref, off)).toBe(0);
    const message = { id: 'msg_visible', ...user };
    expect(await temperature(high, off, message)).toBe(0);
  });

  it('resets to the request effort at compaction and applies subsequent updates', async () => {
    const compact = { type: 'compaction', id: 'item_compacted', encrypted_content: 'opaque' };
    expect(await temperature(none, on, compact)).toBe(0);
    expect(await temperature(explicit, off, compact)).toBeUndefined();
    expect(await temperature(explicit, off, compact, off)).toBe(0.3);
  });

  it('uses request reasoning for pro and enabled multi-agent mode', async () => {
    const pro = { ...linked, reasoning: { effort: 'none', mode: 'pro' } };
    expect(await temperature(pro, on)).toBe(0);
    const multi = (enabled: boolean) => ({
      ...linked,
      ...explicit,
      passthrough: { multi_agent: { enabled } },
    });
    expect(await temperature(multi(true), off)).toBeUndefined();
    expect(await temperature(multi(false), off)).toBe(0.3);
  });
});

describe('GPT-6 on Azure', () => {
  it.each([
    ['https://deployment.openai.azure.com/openai/v1', true],
    ['https://deployment.openai.azure.com.example.com/openai/v1', false],
  ] as const)('handles GPT-6.2 Azure Chat parameters for %s', async (apiBaseUrl, isAzure) => {
    const passthrough = { frequency_penalty: 0.1, logit_bias: { '123': 2 } };
    const body = await request('openai:chat:' + sol62, {
      apiBaseUrl,
      reasoning_effort: 'xhigh',
      presence_penalty: 0.2,
      passthrough,
    });
    expect(body.reasoning_effort).toBe('xhigh');
    if (isAzure) {
      omitted(body, 'presence_penalty', ...Object.keys(passthrough));
    } else {
      expect(body).toMatchObject({ presence_penalty: 0.2, ...passthrough });
    }
  });

  it.each([sol, luna, sol61, astra62, sol62])(
    'leaves defaults to %s behind the production deployment',
    async (modelName) => {
      const config = { modelName, temperature: 0.4 };
      const completion = await request(azureChat, config);
      const response = await request(azureResponses, config);
      expect(completion.model).toBe('production');
      for (const body of [completion, response]) {
        omitted(body, 'reasoning_effort', 'temperature', ...limits);
      }
    },
  );

  it('keeps the Azure deployment in the Chat URL while honoring a prompt model hint', async () => {
    const api = load(azureChat, { modelName: older });
    const options = { ...high, max_completion_tokens: 4096 };
    const { url, body } = await send(api, { modelName: astra, ...options, passthrough: sampling });
    expect(new URL(url).pathname).toBe('/openai/deployments/production/chat/completions');
    expect(body).toMatchObject({ model: 'production', ...options });
    noSampling(body);
    await expect(send(api, { modelName: astra, ...none })).rejects.toThrow(unsupported);
    const next = await send(api, { temperature: 0.3 });
    expect(next.body.temperature).toBe(0.3);
    omitted(next.body, 'reasoning_effort');
  });

  it('validates Chat tools against the backing model and effective effort', async () => {
    for (const modelName of [sol61, astra62, sol62]) {
      await expect(request(azureChat, { modelName, tools: [tool] })).rejects.toThrow(
        'tool calling requires the Responses API',
      );
    }
    const config = { ...tools, temperature: 0.3, top_p: 0.8 };
    const api = load(azureChat, { ...config, modelName: luna, reasoning_effort: 'low' });
    await expect(send(api)).rejects.toThrow(needsNone);
    const { body } = await send(api, { passthrough: none });
    expect(body).toMatchObject({ model: 'production', ...config, ...none });
  });

  it('routes an Azure Responses override by body model while preserving the provider hint', async () => {
    const config = {
      modelName: astra,
      verbosity: 'low',
      reasoning_effort: 'max',
      max_output_tokens: 4096,
      temperature: 0.4,
    };
    const api = load(azureResponses, config);
    const { url, body } = await send(api);
    expect(new URL(url).pathname).toBe('/openai/v1/responses');
    expect(body).toMatchObject({
      model: 'production',
      text: { verbosity: 'low' },
      reasoning: { effort: 'max' },
      max_output_tokens: 4096,
    });
    omitted(body, 'temperature');
    const other = load(azureResponses, { modelName: older });
    const passthrough = { model: astra, ...sampling, max_tokens: 100 };
    const changed = await send(other, { passthrough, reasoning_effort: 'max' });
    expect(changed.url).toBe(url);
    expect(changed.body).toMatchObject({ model: astra, reasoning: { effort: 'max' } });
    noSampling(changed.body);
    omitted(changed.body, 'max_tokens');
    await expect(send(other, { passthrough, ...none })).rejects.toThrow(unsupported);
  });

  it.each([astra, 'gpt-5.6-sol'])(
    'flattens Responses tools and named choice on %s',
    async (model) => {
      const tool_choice = { type: 'function', function: { name: 'get_status' } };
      const config = { tools: [tool], tool_choice, reasoning_effort: 'low' };
      const body = await request('azure:responses:' + model, config);
      expect(body.reasoning).toEqual({ effort: 'low' });
      expect(body.tools).toMatchObject([{ type: 'function', ...tool.function }]);
      expect(body.tool_choice).toEqual({ type: 'function', name: 'get_status' });
      expect(tool).toHaveProperty('function');
    },
  );

  it('derives the Azure Responses temperature default from the final effort and history', async () => {
    const unused = vi.fn(() => 'high');
    const model = 'prod-gpt-6-sol';
    const api = load('azure:responses:' + model, {
      reasoning_effort: unused,
      passthrough: { reasoning: { summary: 'auto' } },
    });
    const { body } = await send(api, none);
    expect(body).toMatchObject({
      model,
      reasoning: { effort: 'none', summary: 'auto' },
      temperature: 0,
    });
    omitted(body, 'max_output_tokens');
    omitted((await send(api, { ...none, omitDefaults: true })).body, 'temperature');
    omitted((await send(api, { ...none, ...linked })).body, 'temperature');
    omitted((await send(api, { passthrough: { reasoning: null } })).body, 'reasoning');
    expect(unused).not.toHaveBeenCalled();
  });

  it('enforces Azure Chat tool restrictions through Cloudflare', async () => {
    const config = {
      accountId: 'account',
      gatewayId: 'gateway',
      resourceName: 'resource',
      deploymentName: astra,
      tools: [tool],
    };
    await expect(request('cloudflare-gateway:azure-openai:' + astra, config)).rejects.toThrow(
      /Responses API/,
    );
  });
});

describe('GPT-6 on OpenRouter', () => {
  it.each([
    ['openai/gpt-6-astra', proxy],
    ['openai/gpt-6.1-sol', undefined],
    ['openai/gpt-6-sol:nitro', undefined],
    ['openai/gpt-6-luna-2026-09-22:floor', undefined],
  ])('allows tools with reasoning on %s', async (model, apiBaseUrl) => {
    const config = { ...high, tools: [tool] };
    const api = load('openrouter:' + model, {
      apiBaseUrl,
      ...config,
      temperature: 0.4,
      max_tokens: 200,
    });
    const { body, url } = await send(api);
    expect(url).toBe((apiBaseUrl ?? 'https://openrouter.ai/api/v1') + '/chat/completions');
    expect(body).toMatchObject({ model, ...config, max_completion_tokens: 200 });
    omitted(body, 'temperature', 'max_tokens');
  });

  it('grants the generic provider gateway controls only on the verified host', async () => {
    const model = 'openai/gpt-6-sol';
    const reasoning = { effort: 'high', exclude: true };
    const config = { tools: [tool], max_tokens: 23, temperature: 0.4, passthrough: { reasoning } };
    const get = (apiBaseUrl: string) => request('openai:chat:' + model, { ...config, apiBaseUrl });
    const body = await get('https://openrouter.ai/api/v1');
    expect(body).toMatchObject({ model, tools: [tool], max_completion_tokens: 23, reasoning });
    omitted(body, 'temperature');
    for (const host of [
      'api.openai.com',
      'openrouter.ai.example.com',
      'us.openrouter.ai.example.com',
      'custom.openrouter.ai',
    ]) {
      for (const model of [sol, luna]) {
        await expect(
          request('openai:chat:openai/' + model, {
            ...config,
            apiBaseUrl: 'https://' + host + '/v1',
          }),
        ).rejects.toThrow('reasoning_effort');
      }
    }
  });

  const exclude = { exclude: true };
  const disabled = { effort: 'none', enabled: false, ...exclude };
  const budget = { max_tokens: 2000, ...exclude };

  function nested(reasoning: Config | null) {
    return { passthrough: { reasoning } };
  }

  async function controls(config: Config, override?: Config) {
    const body = await request(router, { temperature: 0.4, ...config }, override, {
      vars: { effort: 'none' },
    });
    const { reasoning, reasoning_effort, temperature } = body;
    return { reasoning, reasoning_effort, temperature };
  }

  it('reconciles prompt and provider controls while inheriting sibling options', async () => {
    const active = nested({ effort: 'high', enabled: true, ...exclude });
    expect(await controls(active, { reasoning_effort: '{{ effort }}' })).toEqual({
      reasoning: { effort: 'none', ...exclude },
      temperature: 0.4,
    });
    const prompt = { effort: 'none', exclude: false };
    expect(await controls(high, nested(prompt))).toEqual({ reasoning: prompt, temperature: 0.4 });
    expect(await controls({ ...high, ...nested(prompt) })).toEqual({
      reasoning: { effort: 'high', exclude: false },
    });
    const override = await controls(nested({ enabled: false, ...exclude }), high);
    expect(override).toEqual({ ...high, reasoning: exclude });
  });

  it('distinguishes resetting one control, clearing the whole object and inheriting it', async () => {
    const config = { passthrough: { reasoning: disabled, max_completion_tokens: 64 } };
    for (const override of [
      { passthrough: { reasoning_effort: null } },
      nested({ effort: null }),
      nested({ effort: '{{optional}}' }),
    ]) {
      expect(await controls(config, override)).toEqual({ reasoning: exclude });
    }
    expect(await controls(config, nested(null))).toEqual({});
    const inherited = await request(
      router,
      { ...config, temperature: 0.4 },
      { passthrough: { logprobs: true } },
    );
    expect(inherited).toMatchObject({
      reasoning: disabled,
      max_completion_tokens: 64,
      temperature: 0.4,
    });
  });

  it('lets a budget replace a named effort and vice versa', async () => {
    const requested = nested({ max_tokens: 2000 });
    expect(await controls(nested(disabled), requested)).toEqual({ reasoning: budget });
    expect(await controls(nested(budget), none)).toEqual({
      ...none,
      reasoning: exclude,
      temperature: 0.4,
    });
    expect(await controls(nested(budget), nested({ max_tokens: null }))).toEqual({
      reasoning: exclude,
    });
  });

  it('renders the enabled callback once per request before choosing controls and sampling', async () => {
    const enabled = vi.fn(({ vars }: { vars: { enabled: boolean } }) => vars.enabled);
    const config = { passthrough: { ...sampling, reasoning: { enabled } } };
    const active = await request(router, config, {}, { vars: { enabled: true } });
    expect(active.reasoning).toEqual({ enabled: true });
    noSampling(active);
    expect(enabled).toHaveBeenCalledOnce();
    const base = { ...high, ...nested({ effort: 'high', ...budget }) };
    const off = await request(router, base, config, { vars: { enabled: false } });
    expect(off.reasoning).toEqual({ enabled: false, ...exclude });
    omitted(off, 'reasoning_effort');
    expect(off).toMatchObject(sampling);
    expect(enabled).toHaveBeenCalledTimes(2);
  });

  function instruction(role: string, effort: string, content = '') {
    return { role, content, configuration_update: { reasoning: { effort } } };
  }

  it('uses the last message update for sampling on OpenRouter while preserving the sent effort', async () => {
    const messages = [instruction('system', 'high'), user, instruction('developer', 'none'), user];
    const extra = { input: JSON.stringify(messages) };
    const config = { ...high, temperature: 0.4, top_p: 0.8 };
    expect(await request(router, config, {}, extra)).toMatchObject({ messages, ...config });
    noSampling(await request(chat, config, {}, extra));
  });

  it('recognizes empty system updates and rejects unsupported efforts there', async () => {
    const config = { temperature: 0.4, ...nested({ enabled: false }) };
    const invalid = history(instruction('user', 'high'), instruction('system', 'high', 'text'));
    expect((await request(router, config, {}, invalid)).temperature).toBe(0.4);
    const system = (effort: string) =>
      request(router, config, {}, history(instruction('system', effort)));
    omitted(await system('high'), 'temperature');
    await expect(system('ultra')).rejects.toThrow(unsupported);
  });
});

describe('GPT-6 on TrueFoundry', () => {
  it('keeps a qualified model ID with native limits, tool policy and sampling', async () => {
    const model = 'openai-main/gpt-6-luna';
    const config = { ...tools, temperature: 0.4, ...none };
    const api = load('truefoundry:' + model, { ...config, max_tokens: 200 });
    const { body } = await send(api);
    expect(body).toMatchObject({ model, ...config, max_completion_tokens: 200 });
    omitted(body, 'max_tokens');
    await expect(send(api, high)).rejects.toThrow(needsNone);
    const changed = await send(api, { ...high, tools: [], tool_choice: undefined });
    noSampling(changed.body);
  });

  it('classifies the model after the account prefix on both native endpoints', async () => {
    const model = 'gpt-6-sol-prod/gpt-4.1';
    const config = { temperature: 0.4, top_p: 0.8, tools: [tool], max_tokens: 77 };
    const body = await request('truefoundry:' + model, { ...config, ...none });
    expect(body).toMatchObject({ model, ...config });
    omitted(body, 'reasoning_effort', 'max_completion_tokens');
    const response = await request('openai:responses:' + model, { temperature: 0.4, top_p: 0.8 });
    expect(response).toMatchObject({ model, temperature: 0.4, top_p: 0.8 });
    omitted(response, 'reasoning');
    const terra = 'gpt-6-luna-prod/gpt-5.6-terra';
    const child = await request('truefoundry:' + terra, {
      tools: [tool],
      temperature: 0.4,
      ...high,
    });
    expect(child).toMatchObject({ model: terra, ...high, tools: [tool] });
    omitted(child, 'temperature');
  });
});

describe('GPT-6 on Bedrock', () => {
  const model = 'openai.gpt-6-sol';
  const base = 'bedrock:responses:openai.gpt-5.6-terra';
  const override = { passthrough: { model }, ...none, temperature: 0.3 };
  const west = 'https://bedrock-mantle.us-west-2.api.aws/openai/v1/responses';

  it.each([
    'bedrock-mantle.us-east-1.api.aws',
    'bedrock-runtime.us-east-1.amazonaws.com',
    'bedrock-runtime.us-east-1.api.aws',
    'bedrock-runtime-fips.us-east-1.amazonaws.com',
    'bedrock-runtime-fips.us-east-1.api.aws',
  ])('uses request effort for linked Responses on %s', async (host) => {
    const apiBaseUrl = 'https://' + host + '/openai/v1';
    const config = { apiBaseUrl, ...linked, ...high, temperature: 0.4 };
    const api = load('openai:responses:' + model, config);
    const { body, url } = await send(api, {}, history(update('none')));
    expect(url).toBe(apiBaseUrl + '/responses');
    expect(body.reasoning).toEqual({ effort: 'high' });
    omitted(body, 'temperature');
  });

  it('uses persisted updates on a lookalike host', async () => {
    const apiBaseUrl = 'https://bedrock-runtime-fips.us-east-1.api.aws.example/openai/v1';
    const api = load('openai:responses:us.openai.gpt-6-sol', { apiBaseUrl, ...linked, ...high });
    expect((await send(api, {}, history(update('none')))).body.temperature).toBe(0);
  });

  it.each([
    [{ apiBaseUrl: proxy, region: 'us-east-2' }, proxy + '/responses'],
    [{ region: 'us-west-2' }, west],
  ] as const)(
    'keeps the dedicated Bedrock route %j and request effort across a model override',
    async (config, url) => {
      const api = load(base, { ...config, ...linked });
      const result = await send(api, override, history(update('high')));
      expect(result.body).toMatchObject({ model, reasoning: { effort: 'none' }, temperature: 0.3 });
      expect(result.url).toBe(url);
    },
  );

  it('requires a frontier provider and the /openai/v1 path after a prompt override', async () => {
    for (const name of ['openai.gpt-oss-20b', 'xai.grok-4.3']) {
      const api = load('bedrock:responses:' + name, { region: 'us-east-1', apiBaseUrl: proxy });
      await expect(send(api, override)).rejects.toThrow('bedrock:responses:' + model);
    }
    const apiBaseUrl = 'https://bedrock-mantle.us-east-1.api.aws/v1';
    await expect(request(base, { apiBaseUrl }, override)).rejects.toThrow('/openai/v1');
  });
});
