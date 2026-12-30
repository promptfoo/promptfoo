import fs from 'node:fs';

import { context, propagation, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { load } from 'js-yaml';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { clearCache, disableCache, enableCache, isCacheEnabled } from '../../src/cache';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import { createDeepSeekProvider } from '../../src/providers/deepseek';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { ProviderOptionsSchema } from '../../src/validators/providers';
import { mockHttp } from './mockHttp';

import type { ApiProvider } from '../../src/types/providers';

const http = mockHttp('OPENAI_');
const request = () => http.mock.lastCall![0];
const model = 'deepseek-flash';
const endpoint = 'https://api.deepseek.com/v1/chat/completions';
const answer = 'fixture answer';
const thinking = { type: 'enabled' };
const disabled = { type: 'disabled' };
const rates = { inputCost: 1e-6, outputCost: 3e-6, cacheReadCost: 0.1e-6 };
const counts = (prompt: unknown, completion: unknown, hits?: unknown) => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  prompt_cache_hit_tokens: hits,
});
const mixed = counts(100, 20, 40);

beforeEach(() => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'process-key');
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
  onTestFinished(isCacheEnabled() ? enableCache : disableCache);
  disableCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await clearCache();
});

function expectCost(actual: number | undefined, expected: number | undefined) {
  if (expected === undefined) {
    expect(actual).toBeUndefined();
  } else {
    expect(actual).toBeCloseTo(expected, 12);
  }
}
function provider(config: Record<string, unknown> = {}, name = model) {
  return loadApiProvider('deepseek:' + name, { options: { config } });
}
async function send(
  p: ApiProvider,
  usage: Record<string, unknown> = mixed,
  config?: Record<string, unknown>,
) {
  http.mockResolvedValueOnce(
    Response.json({
      choices: [{ message: { content: answer }, finish_reason: 'stop' }],
      usage,
    }),
  );
  const result = await p.callApi('Hello', {
    vars: { effort: 'none' },
    prompt: { raw: 'Hello', label: 'test', config },
  });
  expect(result.output).toBe(answer);
  return result;
}

describe('DeepSeek request selection and pricing', () => {
  const flash = [300e-6, 1200e-6, 6e-6] as const;
  const retired = [140e-6, 280e-6, 2.8e-6] as const;
  it.each([
    ['deepseek:', model, disabled, flash],
    ['deepseek:deepseek-flash', model, undefined, flash],
    ['deepseek:deepseek-v4-flash', 'deepseek-v4-flash', undefined, flash],
    ['deepseek:deepseek-v4-flash-vision-exp', 'deepseek-v4-flash-vision-exp', undefined, flash],
    ['deepseek:deepseek-v4-pro', 'deepseek-v4-pro', undefined, [1320e-6, 3960e-6, 44e-6]],
    ['deepseek:deepseek-chat', 'deepseek-chat', undefined, retired],
    ['deepseek:deepseek-reasoner', 'deepseek-reasoner', undefined, retired],
  ] as const)(
    'sends the model and thinking policy for %s and bills its three 1K rates',
    async (id, model, thinking, [input, output, cache]) => {
      const p = await loadApiProvider(id);
      expect(p.id()).toBe('deepseek:' + model);
      expectCost((await send(p, counts(1000, 0))).cost, input);
      expectCost((await send(p, counts(0, 1000))).cost, output);
      expectCost((await send(p, counts(1000, 0, 1000))).cost, cache);
      expect(request().url).toBe(endpoint);
      const body = await request().json();
      expect(body).toMatchObject({ model, messages: [{ role: 'user', content: 'Hello' }] });
      expect(body.thinking).toEqual(thinking);
    },
  );

  it.each([
    [{ cost: 1e-6 }, mixed, 120e-6],
    [{ cost: 0 }, mixed, 0],
    [{ inputCost: 1e-6, outputCost: 3e-6 }, mixed, 160e-6],
    [{ cost: 5e-6, ...rates }, mixed, 124e-6],
    [{ inputCost: 1e-6 }, mixed, 179.2e-6],
    [rates, counts(100, 20, 150), 70e-6],
    [rates, counts(100, 20, -50), 160e-6],
    [rates, counts(100, 20, '50'), 160e-6],
    [{}, counts(0, 0), 0],
    [{}, counts(undefined, 20), undefined],
    [{}, counts(100, -1), undefined],
    [{}, counts(-1, 20), undefined],
    [{}, counts(100, undefined), undefined],
    [{ inputCost: -1 }, mixed, undefined],
    [{ cacheReadCost: Infinity }, mixed, undefined],
    [{ outputCost: NaN }, mixed, undefined],
  ] as const)('applies %j to Pro with reported usage %j', async (config, usage, cost) => {
    expectCost((await send(await provider(config, 'deepseek-v4-pro'), usage)).cost, cost);
  });

  it.each([
    ['{"prompt_tokens":1e999,"completion_tokens":20}', undefined],
    ['{"prompt_tokens":100,"completion_tokens":1e999}', undefined],
    [
      '{"prompt_tokens":100,"completion_tokens":20,"prompt_cache_hit_tokens":1e999,"prompt_cache_miss_tokens":60}',
      124e-6,
    ],
  ] as const)('bills only usable counts from %s', async (usage, cost) => {
    http.mockResolvedValueOnce(
      new Response('{"choices":[{"message":{"content":"answer"}}],"usage":' + usage + '}'),
    );
    const result = await (await provider(rates)).callApi('Hello');
    expect(result.output).toBe('answer');
    expectCost(result.cost, cost);
  });

  const { inputCost, outputCost, cacheReadCost } = rates;
  it.each([
    [{}, mixed, undefined],
    [{}, counts(0, 0), undefined],
    [{ inputCost }, mixed, undefined],
    [{ outputCost }, mixed, undefined],
    [{ cacheReadCost }, counts(100, 0, 50), undefined],
    [{ inputCost }, counts(100, 0, 50), 100e-6],
    [{ outputCost }, counts(0, 100), 300e-6],
    [{ cacheReadCost }, counts(100, 0, 100), 10e-6],
    [{ cacheReadCost, outputCost }, counts(100, 20, 100), 70e-6],
    [{ cost: 0 }, mixed, 0],
    [rates, mixed, 124e-6],
  ] as const)(
    'requires rates for the used categories on a custom model with %j and %j',
    async (config, usage, cost) => {
      const result = await send(await provider(config, 'private:tag'), usage);
      expect((await request().json()).model).toBe('private:tag');
      expectCost(result.cost, cost);
    },
  );

  it.each([
    {
      prompt_cache_hit_tokens: 40,
      prompt_cache_miss_tokens: 10,
      prompt_tokens_details: { cached_tokens: 7 },
    },
    { prompt_cache_miss_tokens: 60, prompt_tokens_details: { cached_tokens: 7 } },
    { prompt_tokens_details: { cached_tokens: 40 } },
  ])('prices the selected cache count from %j at the prompt’s effective rates', async (fields) => {
    const p = await provider(rates);
    const result = await send(
      p,
      { ...counts(100, 20), ...fields },
      {
        inputCost: 2e-6,
        outputCost: 4e-6,
        cacheReadCost: 0.2e-6,
        passthrough: {
          model: 'deepseek-v4-flash-vision-exp',
          thinking,
          reasoning_effort: 'high',
          top_p: 0.97,
        },
      },
    );
    expectCost(result.cost, 208e-6);
    const body = await request().json();
    expect(body).toMatchObject({
      model: 'deepseek-v4-flash-vision-exp',
      thinking,
      reasoning_effort: 'high',
      top_p: 0.97,
    });
    for (const name of Object.keys(rates)) {
      expect(body).not.toHaveProperty(name);
    }
  });

  it('bills an overridden shorthand model and returns to Flash when prompt passthrough replaces it', async () => {
    const p = await provider({ passthrough: { model: 'deepseek-v4-pro' } }, '');
    expectCost((await send(p)).cost, 160.16e-6);
    const first = await request().json();
    expect(first.model).toBe('deepseek-v4-pro');
    expect(first).not.toHaveProperty('thinking');
    expectCost((await send(p, mixed, { passthrough: { trace_id: 'prompt' } })).cost, 42.24e-6);
    expect(await request().json()).toMatchObject({ model, thinking: disabled, trace_id: 'prompt' });
  });

  it('keeps a cached Flash reply free even with explicit rates', async () => {
    enableCache();
    const p = await provider({ cost: 1e-6 });
    expectCost((await send(p)).cost, 120e-6);
    expect(await p.callApi('Hello')).toMatchObject({ output: answer, cost: 0, cached: true });
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    ['provider config', { reasoning_effort: 'high' }, undefined, 'high'],
    ['passthrough', { passthrough: { reasoning_effort: 'max' } }, undefined, 'max'],
    ['prompt config', {}, { reasoning_effort: 'low' }, 'low'],
  ] as const)(
    'lets %s select the shorthand reasoning effort',
    async (_, config, prompt, effort) => {
      await send(await provider(config, ''), mixed, prompt);
      const body = await request().json();
      expect(body).toMatchObject({ model, reasoning_effort: effort });
      expect(body).not.toHaveProperty('thinking');
    },
  );

  it('keeps shorthand thinking disabled when the effort callback returns undefined', async () => {
    const effort = vi.fn(() => undefined);
    await send(await provider({ reasoning_effort: effort }, ''));
    const body = await request().json();
    expect(effort).toHaveBeenCalledOnce();
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body.thinking).toEqual(disabled);
  });

  it('honors shorthand thinking and passthrough effort and cap', async () => {
    const passthrough = { thinking, reasoning_effort: 'low', max_tokens: 2048 };
    await send(await provider({ passthrough }, ''));
    expect(await request().json()).toMatchObject(passthrough);
  });

  it('distinguishes a masked native key from an absent override at the proxy', async () => {
    vi.stubEnv('OPENAI_API_BASE_URL', 'https://other.example/v1');
    vi.stubEnv('OPENAI_API_KEY', 'openai-key');
    const config = { apiBaseUrl: 'https://proxy.example/v1' };
    const fromSuite = (key?: string) =>
      loadApiProviders(
        [{ id: 'deepseek:deepseek-flash', env: { DEEPSEEK_API_KEY: key }, config }],
        { env: { DEEPSEEK_API_KEY: 'suite-key' } },
      );
    const [masked] = await fromSuite('');
    await expect(masked.callApi('Hello')).rejects.toThrow('DEEPSEEK_API_KEY');
    expect(http).not.toHaveBeenCalled();
    const [inherited] = await fromSuite();
    await send(inherited);
    expect(request().url).toBe('https://proxy.example/v1/chat/completions');
    expect(request().headers.get('authorization')).toBe('Bearer suite-key');
  });

  it('uses a scoped key and nested endpoint while letting DeepSeek set the output budget', async () => {
    const options = ProviderOptionsSchema.parse({
      env: { DEEPSEEK_API_KEY: 'provider-key' },
      config: { reasoning_effort: 'max', apiBaseUrl: 'http://localhost:1234/v1' },
    });
    const p = createDeepSeekProvider('deepseek:deepseek-flash', {
      config: { ...options, apiBaseUrl: 'https://wrapper.example/v1' },
      env: { DEEPSEEK_API_KEY: 'suite-key' },
    });
    await send(p);
    expect(request().url).toBe('http://localhost:1234/v1/chat/completions');
    expect(request().headers.get('authorization')).toBe('Bearer provider-key');
    const body = await request().json();
    expect(body.reasoning_effort).toBe('max');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('sends the environment cap to a wrapper endpoint and honors configured and rendered prompt overrides', async () => {
    vi.stubEnv('OPENAI_MAX_TOKENS', '512');
    const wrapper = createDeepSeekProvider('deepseek:', {
      config: { apiBaseUrl: 'https://wrapper.example/v1' },
    });
    await send(wrapper);
    expect(request().url).toBe('https://wrapper.example/v1/chat/completions');
    expect((await request().json()).max_tokens).toBe(512);
    const p = await provider({ max_tokens: 8192, reasoning_effort: 'high' });
    await send(p);
    expect((await request().json()).max_tokens).toBe(8192);
    await send(p, mixed, { reasoning_effort: '{{ effort }}', max_tokens: 32 });
    expect(await request().json()).toMatchObject({ max_tokens: 32, reasoning_effort: 'none' });
  });

  it('returns the API diagnostic without estimating cost', async () => {
    const p = await provider();
    http.mockResolvedValueOnce(
      Response.json(
        {
          error: { message: 'Invalid reasoning effort', type: 'invalid_request_error' },
        },
        { status: 400 },
      ),
    );
    const result = await p.callApi('Hello');
    expect(result.error).toContain('Invalid reasoning effort');
    expect(result.cost).toBeUndefined();
  });

  it.each([
    'examples/compare-deepseek-r1-vs-openai-o1/promptfooconfig.yaml',
    'examples/huggingface/hle/promptfooconfig.yaml',
    'examples/huggingface/hle/README.md',
    'site/docs/guides/hle-benchmark.md',
  ])('sends the reasoning example in %s through native Chat Completions', async (path) => {
    const source = fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    let configs: string[];
    if (path.endsWith('.md')) {
      configs = [...source.matchAll(/```yaml[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]);
    } else if (path === 'examples/huggingface/hle/promptfooconfig.yaml') {
      // Exercise the optional provider exactly as a user uncommenting this block would.
      const optionalProvider = source.match(/^  # - id: deepseek:[^\n]*(?:\n  # +[^\n]*)*/m);
      expect(optionalProvider).not.toBeNull();
      configs = [`providers:\n${optionalProvider![0].replace(/^  # /gm, '  ')}`];
    } else {
      configs = [source];
    }

    const deepseekProviders = configs.flatMap((config) => {
      const parsed = load(config) as {
        providers?: Array<string | { id: string; config?: Record<string, unknown> }>;
      };
      return (parsed.providers ?? [])
        .map((provider) => (typeof provider === 'string' ? { id: provider } : provider))
        .filter((provider) => provider.id.startsWith('deepseek:'));
    });
    expect(deepseekProviders).toHaveLength(1);
    const [p] = await loadApiProviders(deepseekProviders);
    expectCost((await send(p)).cost, 42.24e-6);
    expect(request().url).toBe(endpoint);
    const body = await request().json();
    expect(body).toMatchObject({ model, thinking, max_tokens: 8192 });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});

describe('completed model callback billing', () => {
  const custom = { inputCost: 2e-6, outputCost: 3e-6 };
  const cases = [
    { route: 'deepseek:deepseek-chat', cost: 1.12e-6, cached: 0, config: {} },
    { route: 'hyperbolic:deepseek-ai/DeepSeek-R1', cost: 7.54e-6, cached: undefined, config: {} },
    // Meta keeps the logical cost. The evaluator uses cached: true to record zero incurred cost.
    { route: 'meta:chat:muse-spark-1.3', cost: 15.25e-6, cached: 15.25e-6, config: {} },
    {
      route: 'fireworks:accounts/fireworks/models/llama-v3p3-70b-instruct',
      cost: 13e-6,
      cached: 0,
      config: custom,
    },
    { route: 'nvidia:meta/llama-3.1-8b-instruct', cost: 13e-6, cached: undefined, config: custom },
  ] as const;
  const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };
  const call = {
    type: 'function',
    id: 'lookup-call',
    function: { name: 'lookup', arguments: '{}' },
  };
  const toolReply = {
    message: { role: 'assistant', content: null, tool_calls: [call] },
    finish_reason: 'tool_calls',
  };
  const failure = Object.freeze(new Error('Independent lookup returned 429 rate limit'));
  const reason = Object.freeze(
    Object.assign(new Error('caller observed tool completion'), { name: 'AbortError' }),
  );

  let afterLookup: (() => void) | undefined;
  const tracer = new TracerProvider({
    spanProcessors: [
      {
        onStart() {},
        onEnd(span) {
          // Schedule cancellation between the observed tool outcome and the provider's return.
          if (span.name === 'execute_tool lookup' && afterLookup) {
            queueMicrotask(afterLookup);
          }
        },
        async forceFlush() {},
        async shutdown() {},
      },
    ],
  });
  beforeAll(() => registerTracerProvider(tracer));
  afterAll(async () => {
    trace.disable();
    context.disable();
    propagation.disable();
    await tracer.shutdown();
  });

  type Outcome = 'tool error' | 'success' | 'caller error' | 'late abort';
  async function setup(
    item: { route: string; config: Record<string, unknown> },
    options: {
      usage?: Record<string, unknown> | null;
      config?: Record<string, unknown>;
      promptConfig?: Record<string, unknown>;
      headers?: Record<string, string>;
    } = {},
  ) {
    const { usage: counts = usage, config, promptConfig, headers } = options;
    http.mockImplementation(async () =>
      Response.json(
        { choices: [toolReply], usage: counts ?? undefined },
        { headers: { 'x-request-id': 'completed-model', ...headers } },
      ),
    );
    const callback = vi.fn();
    const raw = await loadApiProvider(item.route, {
      options: {
        config: {
          ...item.config,
          ...config,
          apiKey: 'fixture-key',
          maxRetries: 0,
          functionToolCallbacks: { lookup: callback },
        },
      },
    });
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    onTestFinished(async () => {
      registry.dispose();
      await raw.cleanup?.();
    });
    const provider = wrapProviderWithRateLimiting(raw, registry);
    async function run(outcome: Outcome, prompt = 'question') {
      const controller = new AbortController();
      callback.mockImplementationOnce(async () => {
        if (outcome === 'success' || outcome === 'late abort') {
          return 'Lookup answer';
        }
        if (outcome === 'caller error') {
          controller.abort(failure);
        }
        throw failure;
      });
      afterLookup =
        outcome === 'tool error' || outcome === 'late abort'
          ? () => controller.abort(reason)
          : undefined;
      return trace.getTracer('test').startActiveSpan('application', async (span) => {
        try {
          const result = await provider.callApi(
            prompt,
            { prompt: { raw: prompt, label: prompt, config: promptConfig }, vars: {} },
            { abortSignal: controller.signal },
          );
          if (outcome === 'tool error') {
            expect(controller.signal.reason).toBe(reason);
            expect(result.error).toContain(failure.message);
            expect(result.metadata).toMatchObject({
              errorOrigin: 'tool',
              http: { status: 200, headers: { 'x-request-id': 'completed-model' } },
            });
          }
          return result;
        } finally {
          afterLookup = undefined;
          span.end();
        }
      });
    }
    return { run, callback };
  }

  it.each(cases)(
    'bills $route when a tool fails after fresh or cached model completion',
    async (item) => {
      enableCache();
      const { run, callback } = await setup(item);
      const first = await run('success');
      expect(first.output).toBe('Lookup answer');
      expectCost(first.cost, item.cost);
      const saved = await run('tool error');
      expect(saved).toMatchObject({ cached: true, tokenUsage: { total: 5 } });
      expectCost(saved.cost, item.cached);

      const fresh = await run('tool error', 'another');
      expect(fresh).toMatchObject({ cached: false, tokenUsage: { total: 5 } });
      expectCost(fresh.cost, item.cost);
      const replay = await run('success', 'another');
      expect(replay).toMatchObject({ output: 'Lookup answer', cached: true });
      expectCost(replay.cost, item.cached);
      expect(http).toHaveBeenCalledTimes(2);
      expect(callback).toHaveBeenCalledTimes(4);
    },
  );

  it.each(cases)('preserves $route zero and unknown charges on tool errors', async (item) => {
    const zero = await setup(item, {
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    const result = await zero.run('tool error');
    expect(result.tokenUsage?.total).toBe(0);
    expectCost(result.cost, item.route.startsWith('hyperbolic:') ? undefined : 0);

    const missing = await setup(item, { usage: null });
    expect((await missing.run('tool error')).cost).toBeUndefined();

    const prefix = item.route.startsWith('meta:') ? 'meta:chat' : item.route.split(':')[0];
    const unknown = await setup({ route: prefix + ':unknown-billing-model', config: {} });
    const response = await unknown.run('tool error');
    expect(response.tokenUsage?.total).toBe(5);
    expect(response.cost).toBeUndefined();
  });

  it.each(cases)('preserves $route rate overrides on tool error', async (item) => {
    const { run } = await setup(item, {
      config: { cost: 99e-6, inputCost: 1e-6, outputCost: 4e-6 },
      promptConfig: { inputCost: 0, outputCost: 0 },
    });
    expectCost((await run('tool error')).cost, item.route.startsWith('hyperbolic:') ? 14e-6 : 0);
  });

  it.each(cases)(
    'leaves $route unpriced when the model request fails before the callback',
    async (item) => {
      const { run, callback } = await setup(item);
      http.mockRejectedValueOnce(new Error('fixture transport failed'));
      const result = await run('success');
      expect(result.error).toContain('fixture transport failed');
      expect(result.cost).toBeUndefined();
      expect(result.tokenUsage).toBeUndefined();
      expect(result.metadata).not.toHaveProperty('errorOrigin');
      expect(callback).not.toHaveBeenCalled();
      expect(http).toHaveBeenCalledOnce();
    },
  );

  it.each(cases)(
    'keeps $route cancellation distinct when it causes the callback failure or follows success',
    async (item) => {
      const { run } = await setup(item);
      const rejected = run('caller error');
      await expect(rejected).rejects.toMatchObject({
        name: 'AbortError',
        message: failure.message,
      });
      await expect(rejected.catch((error: Error) => error.cause)).resolves.toBe(failure);
      await expect(run('late abort')).rejects.toBe(reason);
    },
  );

  it.each([
    [2, 1],
    [1, 2],
  ])('uses Fireworks cache header %i and token detail %i on tool error', async (header, tokens) => {
    const { run } = await setup(cases[3], {
      config: { cacheReadInputCost: 0.25e-6 },
      usage: { ...usage, prompt_tokens_details: { cached_tokens: tokens } },
      headers: { 'fireworks-cached-prompt-tokens': String(header) },
    });
    expectCost((await run('tool error')).cost, 9.5e-6);
  });

  it('uses DeepSeek effective model and nested cache discount on tool error', async () => {
    const { run } = await setup(cases[0], {
      config: { passthrough: { model: 'deepseek-v4-pro' } },
      usage: { ...usage, prompt_tokens_details: { cached_tokens: 2 } },
    });
    const result = await run('tool error');
    expect(result).not.toHaveProperty('raw');
    expect(result.tokenUsage?.completionDetails?.cacheReadInputTokens).toBe(2);
    expectCost(result.cost, 11.968e-6);
  });

  it('preserves a known price for the model requested through Meta on tool error', async () => {
    const { run } = await setup(cases[2], { config: { passthrough: { model: 'gpt-4o-mini' } } });
    expectCost((await run('tool error')).cost, 2.1e-6);
  });
});
