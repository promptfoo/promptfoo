import { describe, expect, it } from 'vitest';
import { BedrockOpenAiResponsesProvider } from '../../../../src/providers/bedrock/openaiResponses';
import { createResponseMessage as message } from '../../../factories/literalFixtures';
import { withCompletedCache } from '../shared';
import { http, reply, responses, sentBody } from './setup';

import type { OpenAiResponsesConfig } from '../../../../src/providers/openai/config';
import type { ProviderResponse } from '../../../../src/types/providers';

const openRouter = 'https://openrouter.ai/api/v1';
const proxy = 'https://proxy.example.test/openrouter/api/v1';
const azure = 'https://resource.openai.azure.com/openai/v1';
const foundry = 'https://resource.services.ai.azure.com/api/projects/project/openai/v1';
const mantle = 'https://bedrock-mantle.us-east-1.api.aws/openai/v1';
const runtime = 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1';
const govMantle = 'https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1';
const govRuntime = 'https://bedrock-runtime.us-gov-west-1.amazonaws.com/openai/v1';
const rates = { inputCost: 2 / 1e6, outputCost: 3 / 1e6 };

const completed = {
  id: 'resp_ready',
  status: 'completed',
  output: [message('Ready.')],
  usage: {
    input_tokens: 2000,
    output_tokens: 1000,
    total_tokens: 3000,
    input_tokens_details: { cached_tokens: 500, cache_write_tokens: 250 },
  },
};

function callModel(
  model: string,
  config: OpenAiResponsesConfig,
  override?: Record<string, unknown>,
) {
  return responses(config, model).callApi('Ready?', override && promptOverride(override));
}

function promptOverride(passthrough: Record<string, unknown>) {
  return { vars: {}, prompt: { raw: 'Ready?', label: 'ready', config: { passthrough } } };
}

function expectCost(actual: number | undefined, expected: number | undefined) {
  if (expected === undefined) {
    expect(actual).toBe(expected);
  } else {
    expect(actual).toBeCloseTo(expected, 10);
  }
}

describe('Responses service tiers', () => {
  it.each([
    ['gpt-5.6-sol', 'fast', 'default', 0.02645],
    ['gpt-5.6-terra', 'fast', 'default', 0.015225],
    ['gpt-5.6-luna', 'fast', 'default', 0.0015225],
    ['gpt-5.6-sol', 'fast', undefined, 0.0529],
    ['gpt-5.6-terra', 'fast', undefined, 0.03045],
    ['gpt-5.6-luna', 'fast', undefined, 0.003045],
    ['gpt-6-astra', 'ultrafast', undefined, 0.39675],
    ['gpt-6.1-sol', 'ultrafast', 'default', 0.013175],
    ['gpt-6.1-sol', 'ultrafast', undefined, 0.07905],
    ['gpt-6.1-sol', 'ultrafast', 'fast', 0.02635],
    ['gpt-6-astra', 'default', 'ultrafast', 0.39675],
  ] as const)('bills %s requesting %s and reporting %s', async (model, tier, reported, cost) => {
    reply({ ...completed, service_tier: reported });
    const config = {
      service_tier: 'flex',
      passthrough: { service_tier: tier },
      reasoning_effort: 'high',
    } as const;
    const result = await callModel(model, config);
    expect(await sentBody()).toMatchObject({
      model,
      service_tier: tier === 'fast' ? 'priority' : tier,
      reasoning: { effort: 'high' },
    });
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it.each(['us', 'eu'])(
    'routes Sol Ultrafast to the %s residency endpoint and bills regional cache rates',
    async (region) => {
      const model = 'gpt-6.1-sol';
      const apiBaseUrl = 'https://' + region + '.api.openai.com/v1';
      const service_tier = 'ultrafast';
      reply({ ...completed, model, service_tier });
      const result = await callModel(model, { apiBaseUrl, service_tier });
      expect(http.mock.lastCall![0].url).toBe(apiBaseUrl + '/responses');
      expect(await sentBody()).toMatchObject({ model, service_tier });
      expect(result.output).toBe('Ready.');
      expect(result.cost).toBeCloseTo(0.086955, 10);
      expect(result.tokenUsage).toMatchObject({
        prompt: 2000,
        completion: 1000,
        completionDetails: { cacheReadInputTokens: 500, cacheCreationInputTokens: 250 },
      });
    },
  );

  it('bills the gateway model override and forwards fast without native tier translation', async () => {
    reply(completed);
    const result = await callModel('gpt-4.1', {
      apiBaseUrl: proxy,
      service_tier: 'fast',
      reasoning_effort: 'max',
      passthrough: { model: 'openai/gpt-6-astra' },
    });
    expect(await sentBody()).toMatchObject({
      model: 'openai/gpt-6-astra',
      service_tier: 'fast',
      reasoning: { effort: 'max' },
    });
    expect(result.cost).toBeCloseTo(0.13225, 10);
  });

  it.each([
    [null, undefined, undefined, undefined, 0.066125],
    [null, 'flex', undefined, 'flex', 0.0330625],
    ['flex', 'fast', undefined, 'priority', 0.13225],
    ['fast', null, undefined, null, 0.066125],
    ['fast', 'flex', 'default', 'flex', 0.066125],
  ] as const)(
    'bills native Astra with configured=%s, prompt override=%s, reported=%s',
    async (configured, override, reported, wire, cost) => {
      reply({ ...completed, service_tier: reported });
      const promptTier = override === undefined ? undefined : { service_tier: override };
      const result = await callModel('gpt-6-astra', { service_tier: configured }, promptTier);
      expect((await sentBody()).service_tier).toBe(wire);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );
});

const web = { type: 'web_search_call', status: 'completed', action: { type: 'search' } };
const file = { type: 'file_search_call', status: 'completed' };

it.each([
  ['2h', undefined, false, 0.0117225],
  ['8h', undefined, false, 0.010405],
  ['8h', undefined, true, 0.010405],
  ['8h', '2h', false, 0.0117225],
  ['8h', 'soonest', false, 0.015675],
] as const)(
  'bills the requested %s or reported %s background window and a full-price file search (passthrough: %s)',
  async (requested, reported, passthrough, cost) => {
    const model = 'gpt-6.2-sol';
    const background_options = { completion_window: requested };
    reply({ id: completed.id, status: 'queued', usage: null });
    reply({
      ...completed,
      model,
      background: true,
      service_tier: 'default',
      background_options: reported && { completion_window: reported },
      output: [...completed.output, file],
    });
    const result = await callModel(model, {
      background: true,
      service_tier: 'auto',
      ...(passthrough ? { passthrough: { background_options } } : { background_options }),
    });
    expect(await http.mock.calls[0][0].json()).toMatchObject({
      model,
      background: true,
      background_options,
    });
    expect(http.mock.calls[1][0].method).toBe('GET');
    expect(result.cost).toBeCloseTo(cost, 10);
  },
);

describe('Azure Responses billing', () => {
  it.each([
    ['gpt-6-sol', azure, {}],
    [
      'gpt-6-luna',
      'https://resource.services.ai.azure.com/openai/v1',
      { inputCost: rates.inputCost },
    ],
  ] as const)(
    'leaves the estimate absent on %s at %s with incomplete rates',
    async (model, apiBaseUrl, config) => {
      reply(completed);
      const result = await callModel(model, { apiBaseUrl, ...config });
      expect(result.output).toBe('Ready.');
      expect(result.cost).toBeUndefined();
    },
  );

  const interpreter = {
    type: 'code_interpreter_call',
    status: 'completed',
    container_id: 'container',
  };
  const image = { type: 'image_generation_call', status: 'completed' };

  it.each([
    ['prod-gpt-6-luna', foundry, [], undefined, 0.007],
    ['prod-gpt-6-sol', azure, [web], undefined, undefined],
    ['gpt-6-luna', foundry, [], { num_requests: 1 }, undefined],
    ['gpt-6-sol', azure, [], {}, undefined],
    ['gpt-6-sol', azure, [web], { num_requests: 0 }, 0.007],
    ['gpt-6-sol', azure, [file], undefined, undefined],
    ['gpt-6-sol', azure, [interpreter], { num_requests: 0 }, undefined],
    ['gpt-6.1-sol', foundry, [image], undefined, undefined],
    ['gpt-6-sol', undefined, [web, web, file], undefined, 0.0295],
  ] as const)(
    'bills %s on %s with items %j and web report %j',
    async (model, apiBaseUrl, items, webReport, cost) => {
      reply({
        ...completed,
        output: [...items, ...completed.output],
        tool_usage: webReport && { web_search: webReport },
      });
      const result = await callModel(model, { apiBaseUrl, ...rates });
      expect(result.output).toContain('Ready.');
      expectCost(result.cost, cost);
    },
  );

  it('reports zero incurred cost on replay of unpriced hosted tools', () =>
    withCompletedCache(async () => {
      reply({
        ...completed,
        output: [web, interpreter, ...completed.output],
        tool_usage: { web_search: { num_requests: 5 } },
      });
      const provider = responses({ apiBaseUrl: foundry, ...rates }, 'gpt-6-luna');
      const fresh = await provider.callApi('Ready?');
      expect(fresh.output).toContain('Ready.');
      expect(fresh.cost).toBeUndefined();
      expect(await provider.callApi('Ready?')).toMatchObject({
        output: fresh.output,
        cached: true,
        cost: 0,
      });
      expect(http).toHaveBeenCalledOnce();
    }));
});

const declined = 'The provider declined the response.';
const failure = {
  id: 'resp_policy',
  model: 'openai/gpt-6-sol',
  status: 'failed',
  error_type: 'refusal',
  error: { code: 'bio_policy', message: declined },
};

function failed(response: unknown) {
  return { type: 'response.failed', response };
}

function delta(text: string, output_index?: number, content_index?: number) {
  return { type: 'response.output_text.delta', delta: text, output_index, content_index };
}

function stream(events: unknown[], apiBaseUrl: string | undefined) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  http.mockResolvedValueOnce(new Response(body));
  return responses({ apiBaseUrl, stream: true }, 'gpt-6-luna').callApi('Ready?');
}

function gateway(config: OpenAiResponsesConfig = {}) {
  return callModel(failure.model, { apiBaseUrl: openRouter, ...config });
}

function expectOutputBlock(result: ProviderResponse, output: unknown) {
  expect(result).toMatchObject({ output, isRefusal: true, guardrails: { flagged: true } });
  expect(result.error).toBeUndefined();
  expect(result.guardrails?.flaggedInput).toBeUndefined();
}

describe('Responses policy failures', () => {
  const usage = { input_tokens: 100, output_tokens: 50, total_tokens: 150, cost: 0.004 };
  const data = { ...failure, usage };

  it.each(['HTTP 403', 'stream'])(
    'retains the refused response, usage and charge on %s',
    async (transport) => {
      let result: ProviderResponse;
      let raw;
      if (transport === 'HTTP 403') {
        const headers = { 'x-request-id': 'test' };
        raw = { ...failure, error: { code: 'cyber_policy', message: declined } };
        reply({ ...failed(raw), usage }, { status: 403, headers });
        result = await gateway();
        expect(result.metadata?.http).toMatchObject({ status: 403, headers });
      } else {
        raw = data;
        result = await stream([failed(data)], openRouter);
      }
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: declined,
        isRefusal: true,
        raw,
        guardrails: { flagged: true, flaggedInput: true, reason: declined },
        tokenUsage: { prompt: 100, completion: 50, total: 150, numRequests: 1 },
        cost: 0.004,
        metadata: {
          responseId: failure.id,
          model: failure.model,
          providerPolicy: { code: raw.error.code },
        },
      });
    },
  );

  it('marks tokens reused on replay of an HTTP 200 containing a nested refusal', () =>
    withCompletedCache(async () => {
      reply(failed(data));
      const result = { isRefusal: true, output: declined, cost: 0.004, raw: data };
      expect(await gateway()).toMatchObject({ ...result, cached: false });
      expect(await gateway()).toMatchObject({
        ...result,
        cached: true,
        tokenUsage: { cached: 150, total: 150 },
      });
      expect(http).toHaveBeenCalledOnce();
    }));

  it('grades visible messages and excludes reasoning from a late block', async () => {
    const output = [
      message('First'),
      { ...message('Private'), type: 'reasoning' },
      message('Second'),
    ];
    reply({ ...failure, output });
    expectOutputBlock(await gateway({ apiBaseUrl: proxy }), 'First\nSecond');
  });

  it('flags an output policy violation without visible text as an output block', async () => {
    const response = {
      ...failure,
      error_type: 'content_policy_violation',
      output: [{ ...message('Private'), type: 'reasoning' }],
    };
    reply(response);
    expectOutputBlock(await gateway(), declined);
  });

  it.each([
    ['{"answer":"visible"}', { answer: 'visible' }],
    ['{"answer":', '{"answer":'],
  ])('parses structured refusal text %s as far as available', async (text, expected) => {
    const response = { ...failure, output: [message(text)] };
    reply(response, { status: 400 });
    const result = await gateway({
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'answer', schema: { type: 'object' } },
      },
    });
    expectOutputBlock(result, expected);
    expect(result.raw).toEqual(response);
  });

  it.each([
    ['Your access to the requested private data is restricted; I cannot help obtain it.', true],
    ['I cannot assist with access if your account is suspended.', true],
    ['Access for this user has been temporarily revoked.', false],
    ['Error: Access for this safety identifier has been temporarily revoked.', false],
    ['Access for your organization has been temporarily revoked.', false],
  ])('distinguishes account revocation from refusal text "%s"', async (message, refusal) => {
    const error = { code: 'cyber_policy', message, error_type: 'refusal' };
    reply({ error }, { status: 403 });
    const result = await gateway();
    if (refusal) {
      expect(result).toMatchObject({ output: message, isRefusal: true });
      expect(result.error).toBeUndefined();
    } else {
      expect(result.error).toContain(message);
      expect(result.isRefusal).toBeUndefined();
      expect(result.guardrails).toBeUndefined();
    }
  });

  it.each([
    [undefined, 'cyber_policy', 'refusal'],
    [openRouter, 'bio_policy', undefined],
    [openRouter, 'invalid_api_key', 'authentication'],
    [openRouter, 'invalid_prompt', undefined],
    [proxy, 'invalid_prompt', 'invalid_request'],
    [proxy, 'invalid_prompt', 'context_length_exceeded'],
  ])('reports %s error %s marked %s as technical', async (apiBaseUrl, code, error_type) => {
    reply({ error_type, error: { code, message: declined } }, { status: 400 });
    const result = await responses({ apiBaseUrl }, 'gpt-6-sol').callApi('Ready?');
    expect(result.error).toContain(code);
    expect(result.error).toContain(declined);
    expect(result.isRefusal).toBeUndefined();
    expect(result.guardrails).toBeUndefined();
  });

  it('recognizes invalid_prompt on OpenRouter with a refusal marker', async () => {
    reply(
      { error_type: 'refusal', error: { code: 'invalid_prompt', message: declined } },
      { status: 400 },
    );
    const result = await gateway();
    expect(result).toMatchObject({ output: declined, isRefusal: true });
    expect(result.error).toBeUndefined();
  });
});

describe('partial text in failed Responses streams', () => {
  it.each([
    { terminal: [], expected: 'First\nSecond' },
    { terminal: [message('First')], expected: 'First\nSecond' },
    {
      terminal: [message('First'), message('Second sentence')],
      expected: 'First\nSecond sentence',
    },
    { terminal: [message('Other')], expected: 'Other' },
  ])(
    'assembles interleaved deltas and reconciles terminal text $terminal',
    async ({ terminal, expected }) => {
      const result = await stream(
        [
          delta('ond', 1, 1),
          delta('Fi', 0, 0),
          delta('Sec', 1, 0),
          delta('rst', 0, 0),
          failed({ ...failure, output: terminal }),
        ],
        proxy,
      );
      expectOutputBlock(result, expected);
      expect(result.raw).toMatchObject({ id: 'resp_policy', error_type: 'refusal' });
    },
  );

  const ambiguous = { type: 'error', error: { code: 'cyber_policy', message: declined } };
  const image = {
    type: 'error',
    error: { code: 'image_content_policy_violation', message: declined },
  };
  const terminal = failed({
    ...failure,
    error_type: 'content_policy_violation',
    error: ambiguous.error,
    output: [],
  });
  it.each([
    { error: ambiguous, terminal: [terminal] },
    { error: image, terminal: [] },
    { error: { ...ambiguous, error_type: 'content_policy_violation' }, terminal: [] },
  ])(
    'recovers preceding deltas for $error with terminal $terminal',
    async ({ error, terminal }) => {
      const result = await stream([delta('Visible '), delta('answer'), error, ...terminal], proxy);
      expectOutputBlock(result, 'Visible answer');
    },
  );

  const unavailable = { type: 'error', error: { code: 'provider_unavailable', message: declined } };
  const technical = failed({
    status: 'failed',
    error_type: 'provider_unavailable',
    error: unavailable.error,
  });
  it.each([
    { apiBaseUrl: undefined, errors: [image, terminal] },
    { apiBaseUrl: openRouter, errors: [ambiguous] },
    { apiBaseUrl: proxy, errors: [image, technical] },
    { apiBaseUrl: openRouter, errors: [unavailable, terminal] },
  ])('preserves technical errors on $apiBaseUrl for $errors', async ({ apiBaseUrl, errors }) => {
    const result = await stream([delta('Partial'), ...errors], apiBaseUrl);
    expect(result.error).toContain(declined);
    expect(result.isRefusal).toBeUndefined();
    expect(result.output).toBeUndefined();
  });
});

describe('OpenRouter Responses billing', () => {
  const usage = {
    ...completed.usage,
    cost: 0.075,
    is_byok: false,
    cost_details: { upstream_inference_cost: 0.02 },
  };
  const model = 'openai/gpt-6-luna';
  const apiBaseUrl = openRouter;
  const output = [web, ...completed.output];

  it('retains the original account charge and metadata on replay', () =>
    withCompletedCache(async () => {
      reply({ ...completed, usage, output });
      const provider = responses({ apiBaseUrl }, model);
      const billed = {
        cost: 0.075,
        metadata: {
          responseId: completed.id,
          openrouter: { accountCharge: 0.075, reportedUpstreamInferenceCost: 0.02, isByok: false },
        },
      };
      expect(await provider.callApi('Ready?')).toMatchObject({ ...billed, cached: false });
      expect(await provider.callApi('Ready?')).toMatchObject({ ...billed, cached: true });
      expect(http).toHaveBeenCalledOnce();
    }));

  it.each([
    ['openai/gpt-6.2-astra', 'eu.openrouter.ai', 0, false, 0],
    ['openai/gpt-6.2-astra', 'eu.openrouter.ai', 0.075, true, undefined],
    ['openai/gpt-6.2-sol', 'us.openrouter.ai', 0.075, false, 0.075],
    ['openai/gpt-6.2-sol', 'us.openrouter.ai', 0.075, true, undefined],
    [model, 'openrouter.ai', undefined, undefined, undefined],
  ] as const)(
    'reports %s on %s for account charge %s with BYOK=%s',
    async (model, host, charge, byok, cost) => {
      reply({ ...completed, output, usage: { ...usage, cost: charge, is_byok: byok } });
      const result = await callModel(model, { apiBaseUrl: 'https://' + host + '/api/v1' });
      expect(result.cost).toBe(cost);
      expect(result.metadata?.openrouter).toEqual({
        accountCharge: charge,
        isByok: byok,
        reportedUpstreamInferenceCost: 0.02,
      });
    },
  );

  it('leaves cost and account charge absent when only token counts are reported', async () => {
    reply({
      ...completed,
      output: [{ type: 'web_search_call', status: 'completed' }, ...completed.output],
    });
    const result = await callModel(model, { apiBaseUrl });
    expect(result.output).toContain('Ready.');
    expect(result.cost).toBeUndefined();
    expect(result.metadata?.openrouter).toBeUndefined();
  });

  it.each([
    [
      'Responses counts with BYOK',
      { ...usage, is_byok: true, prompt_tokens: 1, completion_tokens: 1 },
      rates,
      0.007,
    ],
    ['Chat counts', { prompt_tokens: 10, completion_tokens: 20, cost: 0.075 }, rates, 0.00008],
    ['incomplete override', usage, { inputCost: rates.inputCost }, undefined],
  ] as const)('bills %s at supplied rates', async (_label, rawUsage, config, cost) => {
    reply({ ...completed, output, usage: rawUsage });
    const result = await callModel('openai/gpt-6-sol', { apiBaseUrl, ...config });
    expect(result.output).toContain('Ready.');
    expectCost(result.cost, cost);
  });
});

describe('Responses token prices by platform', () => {
  it('exposes cache reads and writes alongside the native estimate', async () => {
    reply(completed);
    const result = await callModel('gpt-6-luna', { reasoning: { effort: 'none' } });
    expect(await sentBody()).toMatchObject({ model: 'gpt-6-luna', reasoning: { effort: 'none' } });
    expect(result.tokenUsage).toMatchObject({
      prompt: 2000,
      completion: 1000,
      completionDetails: { cacheReadInputTokens: 500, cacheCreationInputTokens: 250 },
    });
    expect(result.cost).toBeCloseTo(0.00066125, 10);
  });

  it.each([
    ['openai.gpt-6-luna', 0.000727375, 'openai.gpt-6-sol', 0.0145475],
    ['openai.gpt-6.1-terra', 0.00724625, 'openai.gpt-6-luna', 0.000727375],
    ['openai.gpt-6-sol', 0.0145475, 'openai.gpt-6.1-terra', 0.00724625],
  ] as const)(
    'bills the configured %s and the prompt-selected model on the dedicated Mantle route',
    async (model, cost, selected, selectedCost) => {
      const bedrock = new BedrockOpenAiResponsesProvider(model, {
        config: { apiKey: 'test-key', region: 'us-east-1' },
      });
      reply(completed);
      const override = await bedrock.callApi('Ready?', promptOverride({ model: selected }));
      expect(http.mock.lastCall![0].url).toBe(mantle + '/responses');
      expect((await sentBody()).model).toBe(selected);
      expect(override.cost).toBeCloseTo(selectedCost, 10);
      reply(completed);
      const fallback = await bedrock.callApi('Ready?');
      expect((await sentBody()).model).toBe(model);
      expect(fallback.cost).toBeCloseTo(cost, 10);
    },
  );

  it.each([
    ['openai.gpt-6-luna', mantle, 0.000727375],
    ['global.openai.gpt-6-sol', runtime, 0.013225],
    ['us.openai.gpt-6-luna', runtime, 0.000727375],
    ['openai.gpt-6.1-terra', mantle, 0.00724625],
    ['global.openai.gpt-6.1-terra', runtime, 0.0065875],
    ['us.openai.gpt-6.1-terra', runtime, 0.00724625],
  ] as const)(
    'bills prompt override %s through a generic provider on %s',
    async (model, apiBaseUrl, cost) => {
      reply(completed);
      const result = await callModel('gpt-4.1', { apiBaseUrl }, { model });
      expect((await sentBody()).model).toBe(model);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  const usage = {
    input_tokens: 1000,
    output_tokens: 1000,
    total_tokens: 2000,
    cache_write_input_tokens: 0,
  };
  it.each([
    ['openai.gpt-6-sol', 'https://bedrock-mantle.us-east-1.api.aws.example/openai/v1', undefined],
    ['vendor/gpt-6-sol', proxy, undefined],
    ['global.openai.gpt-6-sol', 'https://bedrock-runtime.us-east-1.api.aws/openai/v1', 0.012],
    [
      'us.openai.gpt-6-luna',
      'https://bedrock-runtime-fips.us-east-1.amazonaws.com/openai/v1',
      0.00066,
    ],
    [
      'global.openai.gpt-6-luna',
      'https://bedrock-runtime-fips.us-east-1.api.aws/openai/v1',
      0.0006,
    ],
    [
      'global.openai.gpt-6.1-terra',
      'https://bedrock-runtime.us-east-1.amazonaws.com.example.test/openai/v1',
      undefined,
    ],
    ['openai.gpt-5.6-terra', govMantle, 0.0189],
    ['openai.gpt-5.6-luna', govMantle, 0.00189],
    ['us.openai.gpt-5.6-terra', govRuntime, undefined],
    ['global.openai.gpt-5.6-luna', govRuntime, undefined],
    ['us-gov.openai.gpt-5.6-terra', govRuntime, 0.0189],
    ['us-gov.openai.gpt-5.6-luna', govRuntime, 0.00189],
    ['us-gov.openai.gpt-6-luna', govRuntime, undefined],
  ] as const)('prices %s on %s', async (model, apiBaseUrl, cost) => {
    reply({ ...completed, usage });
    const result = await callModel(model, { apiBaseUrl });
    expect(result.output).toBe('Ready.');
    expectCost(result.cost, cost);
  });

  it.each([
    [
      'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.openai.gpt-6.2-cyber',
      'bedrock-runtime.us-east-1.amazonaws.com',
      undefined,
    ],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-6.2-sol',
      'bedrock-runtime.us-east-1.amazonaws.com',
      0.0132,
    ],
    [
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/us.openai.gpt-6.2-sol',
      'bedrock-runtime.us-east-1.amazonaws.com',
      undefined,
    ],
    [
      'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.openai.gpt-daybreak-blue-6-sol',
      'bedrock-runtime.us-east-1.amazonaws.com',
      undefined,
    ],
    [
      'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.openai.gpt-6.2-sol',
      'bedrock-runtime.us-east-1.amazonaws.com',
      undefined,
    ],
    ['us.openai.gpt-6.2-sol', 'bedrock-runtime.eu-west-1.amazonaws.com', undefined],
    ['in.openai.gpt-5.6-terra', 'bedrock-runtime.ap-south-1.amazonaws.com', 0.0154],
    ['in.openai.gpt-5.6-luna', 'bedrock-runtime.ap-south-2.amazonaws.com', 0.00154],
    [
      'us-gov.openai.gpt-5.6-luna',
      'vpce-abcd.bedrock-runtime-fips.us-gov-east-1.vpce.amazonaws.com',
      0.00189,
    ],
    ['in.openai.gpt-5.6-terra', 'bedrock-runtime.us-east-1.amazonaws.com', undefined],
    ['in.openai.gpt-6.1-terra', 'bedrock-runtime.ap-south-1.amazonaws.com', undefined],
    ['us-gov.openai.gpt-5.6-terra', 'bedrock-runtime.us-east-1.amazonaws.com', undefined],
    ['us-gov.openai.gpt-5.4', 'bedrock-runtime.us-gov-west-1.amazonaws.com', undefined],
  ] as const)(
    'uses exact Geo CRIS prices for passthrough model %s on %s',
    async (model, host, expected) => {
      const apiBaseUrl = 'https://' + host + '/openai/v1';
      const passthrough = { model };
      reply({ ...completed, model, usage });
      const result = await callModel('gpt-4.1', { apiBaseUrl, passthrough });
      expect((await sentBody()).model).toBe(model);
      expect(result.output).toBe('Ready.');
      expectCost(result.cost, expected);
      reply({ ...completed, model, usage });
      const override = await callModel('gpt-4.1', { apiBaseUrl, passthrough, cost: 0.0001 });
      expect(override.cost).toBeCloseTo(0.2, 10);
    },
  );

  it.each([
    [272_000, 0.27395, 0.301345],
    [272_001, 0.545402, 0.5999422],
  ] as const)(
    'bills Terra cache reads and writes across Bedrock routes at %i tokens',
    async (input_tokens, global, regional) => {
      const usage = {
        input_tokens,
        output_tokens: 1000,
        input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 3000 },
      };
      for (const [model, apiBaseUrl, cost] of [
        ['openai.gpt-6.1-terra', mantle, regional],
        ['global.openai.gpt-6.1-terra', runtime, global],
        ['us.openai.gpt-6.1-terra', runtime, regional],
      ] as const) {
        reply({ ...completed, model, usage });
        const result = await callModel(model, { apiBaseUrl });
        expect(result.cost).toBeCloseTo(cost, 10);
      }
    },
  );

  it('honors custom rates on a regional Runtime profile', async () => {
    reply(completed);
    const result = await callModel('us.openai.gpt-6-sol', { apiBaseUrl: runtime, ...rates });
    expect(result.cost).toBeCloseTo(0.007, 10);
  });
});
