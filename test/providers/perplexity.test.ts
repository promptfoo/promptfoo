import { aroundEach, describe, expect, it } from 'vitest';
import { handleCost } from '../../src/assertions/cost';
import { withCacheEnabled } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { calculatePerplexityCost } from '../../src/providers/perplexity';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

import type { AssertionParams } from '../../src/types';

const send = mockHttp('PERPLEXITY_');
aroundEach(withCompletedCache);
const choices = [{ message: { content: 'Test output' }, finish_reason: 'stop' }];
const counts = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
const request = () => send.mock.lastCall![0];
function load(model = 'sonar-pro', config: Record<string, unknown> = {}) {
  return loadApiProvider('perplexity:' + model, {
    env: { PERPLEXITY_API_KEY: 'suite-key' },
    options: { config, env: { PERPLEXITY_API_KEY: 'provider-key' } },
  });
}

describe('Perplexity search requests', () => {
  const inherited = {
    search_domain_filter: ['private.example'],
    web_search_options: {
      search_context_size: 'high',
      user_location: { latitude: 37.7749, longitude: -122.4194, country: 'US' },
    },
    return_images: true,
    return_related_questions: true,
    search_recency_filter: 'week',
    search_after_date_filter: '01/01/2026',
    search_before_date_filter: '02/01/2026',
  };
  const override = {
    search_domain_filter: ['prompt.example'],
    web_search_options: { search_context_size: 'low' },
    return_images: false,
  };
  const cleared = {
    search_domain_filter: null,
    web_search_options: null,
    search_recency_filter: null,
  };

  it('defaults to sonar and sends search options to the authenticated endpoint', async () => {
    send.mockResolvedValueOnce(Response.json({ choices }));
    const config = { temperature: 0.7, max_tokens: 1000, ...inherited };
    const provider = await load('', config);
    const result = await provider.callApi('prompt');
    expect(result).toMatchObject({ output: 'Test output', cached: false });
    expect(result.cost).toBeUndefined();
    expect(request().url).toBe('https://api.perplexity.ai/chat/completions');
    expect(request().method).toBe('POST');
    expect(request().headers.get('authorization')).toBe('Bearer provider-key');
    expect(await request().json()).toMatchObject({ model: 'sonar', ...config });
  });

  it('redacts credentials while serializing the selected model and options', async () => {
    const provider = await load('sonar-pro', {
      apiKey: 'private-token',
      temperature: 0.7,
      max_tokens: 1000,
    });
    expect(provider.id()).toBe('sonar-pro');
    const json = JSON.stringify(provider);
    expect(JSON.parse(json)).toMatchObject({
      provider: 'perplexity',
      model: 'sonar-pro',
      config: { temperature: 0.7, max_tokens: 1000 },
    });
    expect(json).not.toContain('private-token');
  });

  async function searchRequest(config: Record<string, unknown>, prompt: Record<string, unknown>) {
    send.mockResolvedValueOnce(Response.json({ choices }));
    const provider = await load('sonar-pro', config);
    await provider.callApi('prompt', {
      prompt: { raw: 'prompt', label: 'prompt', config: prompt },
      vars: {},
    });
    return request().json();
  }

  const viaPassthrough = { passthrough: inherited };
  it.each([
    ['prompt over provider', inherited, override, override],
    ['prompt over provider passthrough', viaPassthrough, override, override],
    ['prompt passthrough over prompt', {}, { ...inherited, passthrough: override }, override],
    ['null in prompt passthrough over provider', inherited, { passthrough: cleared }, cleared],
    [
      'null in provider passthrough over provider',
      { ...inherited, passthrough: cleared },
      {},
      cleared,
    ],
    ['null in prompt over provider passthrough', viaPassthrough, cleared, cleared],
  ] as const)('prefers %s search options', async (_, provider, prompt, expected) => {
    const body = await searchRequest(provider, prompt);
    expect(body).toMatchObject({ model: 'sonar-pro', ...inherited, ...expected });
    expect(body.web_search_options).toEqual(expected.web_search_options);
  });

  it('drops private search options when the prompt replaces provider passthrough', async () => {
    const body = await searchRequest(viaPassthrough, {
      passthrough: { model: 'sonar-reasoning-pro' },
    });
    expect(body.model).toBe('sonar-reasoning-pro');
    for (const field of Object.keys(inherited)) {
      expect(body).not.toHaveProperty(field);
    }
  });
});

describe('Perplexity response cost', () => {
  it('retains search artifacts, billed cost and cost assertion outcomes on replay', async () => {
    const url = 'https://example.com/article';
    const artifacts = {
      citations: [url],
      search_results: [
        { title: 'Example article', url, snippet: 'A concise result.', source: 'web' },
      ],
      images: [
        {
          image_url: 'https://example.com/image.jpg',
          origin_url: url,
          title: 'Example image',
          width: 640,
          height: 480,
        },
      ],
      related_questions: ['What happened next?'],
    };
    expect(
      calculatePerplexityCost('sonar-pro', counts.prompt_tokens, counts.completion_tokens),
    ).toBeCloseTo(0.00018, 10);
    const cost = {
      input_tokens_cost: 0.00003,
      output_tokens_cost: 0.00015,
      request_cost: 0.014,
      total_cost: 0.01418,
    };
    send.mockResolvedValueOnce(
      Response.json({ choices, ...artifacts, usage: { ...counts, cost } }),
    );
    const client = await load('sonar-pro', { return_images: true, return_related_questions: true });
    const first = await client.callApi('prompt');
    const second = await client.callApi('prompt');
    expect(first).toMatchObject({
      cached: false,
      tokenUsage: { prompt: 10, completion: 10, total: 20 },
    });
    expect(second).toMatchObject({ cached: true, tokenUsage: { cached: 20 } });
    for (const response of [first, second]) {
      expect(response).toMatchObject({
        output: 'Test output',
        cost: 0.01418,
        metadata: { citations: [{ url, content: url }], perplexity: artifacts },
      });
      expect(
        handleCost({
          assertion: { type: 'cost', threshold: 0.01 },
          cost: response.cost,
          inverse: false,
        } as AssertionParams).pass,
      ).toBe(false);
    }
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    ['sonar-pro', counts],
    ['gpt-4o', { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 }],
  ] as const)('keeps %s cost unknown on replay without a provider total', async (model, usage) => {
    send.mockResolvedValueOnce(Response.json({ choices, usage }));
    const client = await load(model);
    for (const cached of [false, true]) {
      const result = await client.callApi('prompt');
      expect(result).toMatchObject({ output: 'Test output', cached });
      expect(result.cost).toBeUndefined();
    }
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    [{ cost: { total_cost: 0 } }, 0],
    [{ cost: { total_cost: 0.123 } }, 0.123],
    [null, undefined],
    [{ total_tokens: 0 }, undefined],
    [{ cost: null }, undefined],
    [{ ...counts, cost: { total_cost: -1 } }, undefined],
    [{ ...counts, cost: { total_cost: '0.01' } }, undefined],
    [{ ...counts, cost: { total_cost: null } }, undefined],
  ] as const)('reads only a valid provider total from %j', async (usage, cost) => {
    send.mockResolvedValueOnce(Response.json({ choices, usage }));
    const result = await (await load('custom-model')).callApi('prompt');
    expect(result.output).toBe('Test output');
    expect(result.cost).toBe(cost);
  });

  it('leaves a total beyond the finite numeric range unknown', async () => {
    send.mockResolvedValueOnce(
      new Response(
        '{"choices":[{"message":{"content":"answer"}}],"usage":{"cost":{"total_cost":1e999}}}',
      ),
    );
    const provider = await load();
    const result = await withCacheEnabled(false, () => provider.callApi('prompt'));
    expect(result.output).toBe('answer');
    expect(result.cost).toBeUndefined();
  });

  it('uses the reported total for a fresh response with cached input tokens', async () => {
    const usage = {
      ...counts,
      prompt_tokens_details: { cached_tokens: 5 },
      cost: {
        input_tokens_cost: 0.00003,
        output_tokens_cost: 0.00015,
        request_cost: 0.01,
        total_cost: 0.01018,
      },
    };
    send.mockResolvedValueOnce(Response.json({ choices, usage }));
    expect(await (await load()).callApi('prompt')).toMatchObject({
      output: 'Test output',
      cached: false,
      cost: 0.01018,
      tokenUsage: {
        prompt: 10,
        completion: 10,
        total: 20,
        completionDetails: { cacheReadInputTokens: 5 },
      },
    });
  });

  it.each([
    [400, 'API error: 400'],
    [429, 'Rate limit exceeded: HTTP 429'],
    [500, 'API error: 500'],
  ] as const)('preserves HTTP %s errors without assigning a cost', async (status, message) => {
    send.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'API error' }, usage: { cost: { total_cost: 0.01 } } },
        { status },
      ),
    );
    const result = await (await load('sonar-pro', { maxRetries: 0 })).callApi('prompt');
    expect(result.error).toContain(message);
    expect(result.cost).toBeUndefined();
  });

  it('sends X-Pplx-Integration header by default and preserves caller overrides', async () => {
    const defaultProvider = await load('sonar');
    expect(defaultProvider.config.headers).toMatchObject({
      'X-Pplx-Integration': 'promptfoo',
    });

    const overrideProvider = await load('sonar', {
      headers: { 'x-pplx-integration': 'custom-app' },
    });
    expect(overrideProvider.config.headers).toEqual({
      'x-pplx-integration': 'custom-app',
    });

    send.mockResolvedValueOnce(Response.json({ choices, usage: counts }));
    await withCacheEnabled(false, () =>
      defaultProvider.callApi('prompt', {
        prompt: { raw: 'prompt', label: 'p', config: { headers: { 'X-Trace': 'abc' } } },
        vars: {},
      }),
    );
    const [, firstInit] = send.mock.calls.at(-1) as [string, { headers: Record<string, string> }];
    expect(firstInit.headers).toMatchObject({
      'X-Pplx-Integration': 'promptfoo',
      'X-Trace': 'abc',
    });

    send.mockResolvedValueOnce(Response.json({ choices, usage: counts }));
    await withCacheEnabled(false, () =>
      defaultProvider.callApi('prompt', {
        prompt: {
          raw: 'prompt',
          label: 'p',
          config: { headers: { 'x-pplx-integration': 'custom-prompt' } },
        },
        vars: {},
      }),
    );
    const [, secondInit] = send.mock.calls.at(-1) as [string, { headers: Record<string, string> }];
    expect(secondInit.headers['x-pplx-integration']).toBe('custom-prompt');
    expect(secondInit.headers['X-Pplx-Integration']).toBeUndefined();
  });
});
