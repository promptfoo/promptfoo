import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { BaseService } from 'ibm-cloud-sdk-core/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { enableCache, getCache, withCacheEnabled } from '../../src/cache';
import {
  clearModelSpecsCache,
  WatsonXChatProvider,
  WatsonXProvider,
} from '../../src/providers/watsonx';
import { createDeferred } from '../util/utils';
import { metadata, provider, sdk, serviceUrl, setupWatsonXServer, tokenFor } from './watsonxServer';

const { api, chat, model, requests, text, variants } = setupWatsonXServer();
const standard = 0.0000424;
const refreshed = 0.00005565;

it.each([
  [10, 20, 'unknown', 'class_9', {}, undefined, 1],
  [10, 20, 'class_c1', null, {}, undefined, 1],
  [10, 0, 'class_c1', null, {}, 0.00000106, 1],
  [0, 20, 'unknown', ' CLASS   9 ', {}, 0.00000742, 1],
  [10, 20, null, 'class_9', { inputCost: 0.01 }, 0.10000742, 1],
  [10, 20, 'class_c1', null, { outputCost: 0.01 }, 0.20000106, 1],
  [10, 20, null, null, { cost: 0.01, outputCost: 0.02 }, 0.5, 0],
  [10, 20, null, null, { cost: 0.01, inputCost: 0 }, 0.2, 0],
  [10, 20, null, null, { inputCost: 0, outputCost: 0 }, 0, 0],
  [10, 0, null, null, { inputCost: 0.01 }, 0.1, 0],
  [0, 20, null, null, { outputCost: 0.02 }, 0.4, 0],
  [0, 0, null, null, {}, 0, 0],
] as const)(
  'bills %s input and %s output tokens with tiers %s/%s and overrides %j',
  async (input, output, inTier, outTier, overrides, price, lookups) => {
    api.generation.mockReturnValueOnce({
      ...text,
      results: [{ ...text.results[0], input_token_count: input, generated_token_count: output }],
    });
    api.prices.mockReturnValueOnce(metadata(inTier, outTier));
    const result = await provider(WatsonXProvider, overrides).callApi('question');
    expect(result).toMatchObject({
      output: 'answer',
      tokenUsage: { prompt: input, completion: output },
    });
    expect(result.cost).toEqual(price === undefined ? undefined : expect.closeTo(price, 12));
    expect(api.prices).toHaveBeenCalledTimes(lookups);
  },
);

it('bypasses a stored generation without replacing it when disabled and token counts are missing', async () => {
  enableCache();
  const client = provider();
  const first = await client.callApi('question');
  expect(first.output).toBe('answer');
  api.generation.mockReturnValueOnce({ ...text, results: [{ generated_text: 'uncounted' }] });
  const next = await withCacheEnabled(false, () => client.callApi('question'));
  expect(next).toMatchObject({
    output: 'uncounted',
    tokenUsage: { prompt: 0, completion: 0, total: 0 },
  });
  expect(next.cost).toBeUndefined();
  expect(await client.callApi('question')).toMatchObject({
    cached: true,
    output: 'answer',
    cost: standard,
  });
  expect(api.generation).toHaveBeenCalledTimes(2);
});

it.each([
  [{ input_token_count: 10 }, { prompt: 10, completion: 0, total: 10 }],
  [{ generated_token_count: 20 }, { prompt: 0, completion: 20, total: 20 }],
])(
  'reports available text tokens without pricing incomplete counts %j',
  async (counts, tokenUsage) => {
    api.generation.mockReturnValueOnce({
      ...text,
      results: [{ generated_text: 'partial', ...counts }],
    });
    const result = await provider().callApi('question');
    expect(result).toMatchObject({ output: 'partial', tokenUsage });
    expect(result.cost).toBeUndefined();
    expect(api.prices).not.toHaveBeenCalled();
  },
);

it.each([
  '{"completion_tokens":0}',
  '{"prompt_tokens":0}',
  '{"prompt_tokens":-1,"completion_tokens":1}',
  '{"prompt_tokens":1,"completion_tokens":-1}',
  '{"prompt_tokens":1e999,"completion_tokens":1}',
  '{"prompt_tokens":1,"completion_tokens":1e999}',
])('keeps chat cost unknown with invalid counts %s', async (usage) => {
  api.chat.mockReturnValueOnce(
    '{"choices":[{"message":{"content":"reply"}}],"usage":' + usage + '}',
  );
  const result = await provider(WatsonXChatProvider, { cost: 0.01 }).callApi('question');
  expect(result.output).toBe('reply');
  expect(result.cost).toBeUndefined();
});

it.each([
  { resources: {} },
  { resources: [{}] },
  { resources: [null] },
  { resources: [{ model_id: '' }] },
])('retries malformed metadata without losing the paid output: %j', async (invalid) => {
  const instance = provider();
  api.prices.mockReturnValueOnce(invalid);
  const result = await instance.callApi('invalid list');
  expect(result.output).toBe('answer');
  expect(result.cost).toBeUndefined();
  expect((await instance.callApi('recovered')).cost).toBeCloseTo(standard, 12);
  expect(api.prices).toHaveBeenCalledTimes(2);
});

describe.each(variants)('$name catalog cache', ({ Provider, generate, output }) => {
  it.each([{ resources: [] }, metadata('class_1', 'class_1', 'other')])(
    'caches a missing model for five minutes: %j',
    async (missing) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const instance = provider(Provider);
      api.prices.mockReturnValueOnce(missing);
      const results = await Promise.all(['a', 'b', 'c'].map((prompt) => instance.callApi(prompt)));
      for (const result of results) {
        expect(result.output).toBe(output);
        expect(result.error).toBeUndefined();
        expect(result.cost).toBeUndefined();
      }

      vi.setSystemTime(Date.now() + 299999);
      expect((await instance.callApi('still missing')).cost).toBeUndefined();
      expect(api.prices).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 1);
      expect((await instance.callApi('refreshed')).cost).toBeCloseTo(standard, 12);
      expect(api.prices).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('retries failed metadata requests with response caching enabled', async () => {
    enableCache();
    api.prices.mockReturnValueOnce(new Error('offline'));
    const instance = provider(Provider);
    const first = await instance.callApi('during failure');
    expect(first.output).toBe(output);
    expect(first.cost).toBeUndefined();
    const recovered = await instance.callApi('after recovery');
    expect(recovered.cost).toBeCloseTo(standard, 12);
    expect(await instance.callApi('after recovery')).toMatchObject({
      cached: true,
      cost: recovered.cost,
      output,
    });
    expect(api.prices).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(2);
  });
});

// Captured from pre-#10802 with this exact config and prompt.
const legacySuffix =
  'route-label:6eb452e4bd73b4757ab87efcec6303277e5e05774c5b58863654259747bd8677:f298b915e67709d59c7c80500721f5cb43185bac7ed2b44509b870e46758ffc4:9abb822b0ec82588156c25609375299c05b0eed2b0696f6325aa3e14bc4a8306';
const legacy = {
  text: [
    'watsonx:v2:',
    '{"output":"Hello","tokenUsage":{"total":30,"prompt":10,"completion":20},"cost":0}',
  ],
  chat: [
    'watsonx:chat:',
    '{"output":"Hello","tokenUsage":{"prompt":10,"completion":20,"total":30},"cost":0}',
  ],
};
it.each(variants)(
  'ignores a legacy cached zero for unknown tiers ($name)',
  async ({ name, Provider, output }) => {
    const [prefix, value] = legacy[name];
    enableCache();
    await getCache().set(prefix + legacySuffix, value);
    const legacyModel = 'account/custom-model';
    const instance = new Provider('route-label', {
      config: {
        apiBearerToken: 'fixture-account-token',
        projectId: 'fixture-project',
        modelId: legacyModel,
        serviceUrl: 'https://eu-de.ml.cloud.ibm.com',
        version: '2024-05-01',
      },
    });
    (await sdk(instance)).setServiceUrl(serviceUrl);
    api.prices.mockReturnValueOnce(metadata('unknown', 'unknown', legacyModel));
    const result = await instance.callApi('Hello');
    expect(result.cost).toBeUndefined();
    expect(result.output).toBe(output);
  },
);

function hold(method: ReturnType<typeof vi.fn>) {
  const started = createDeferred<void>();
  const response = createDeferred<unknown>();
  method.mockImplementationOnce(() => {
    started.resolve();
    return response.promise;
  });
  return { ...response, started: started.promise };
}

// Hold a successful HTTP reply inside the SDK, after transport can no longer cancel it.
async function holdReply(instance: WatsonXProvider, method: 'get' | 'post', nth = 1) {
  const http = (await sdk(instance)).getHttpClient();
  const started = createDeferred<AbortSignal | undefined>();
  const gate = createDeferred<void>();
  const id = http.interceptors.response.use(async (reply) => {
    if (reply.config.method === method && --nth === 0) {
      http.interceptors.response.eject(id);
      started.resolve(reply.config.signal as AbortSignal | undefined);
      await gate.promise;
    }
    return reply;
  });
  return { ...gate, started: started.promise };
}

// Let the concurrent generation calls enter pricing before releasing a held lookup.
async function waitForGenerations(instance: WatsonXProvider, count = 2) {
  const reply = await holdReply(instance, 'post', count);
  reply.resolve();
  return async () => {
    await reply.started;
    await nextTurn();
  };
}

it('shares a cold lookup and refreshes five minutes after the reply', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const instance = provider(WatsonXProvider, { apiKey: 'account' });
  for (const [round, tiers, price] of [
    [1, metadata(), standard],
    [2, metadata('class_9', 'class_9'), refreshed],
  ] as const) {
    const held = hold(api.prices);
    const pending = Promise.all([instance.callApi('a'), instance.callApi('b')]);
    await held.started;
    vi.setSystemTime(Date.now() + 1000);
    held.resolve(tiers);
    for (const result of await pending) {
      expect(result.cost).toBeCloseTo(price, 12);
    }
    vi.setSystemTime(Date.now() + 299999);
    expect((await instance.callApi('fresh')).cost).toBeCloseTo(price, 12);
    expect(api.prices).toHaveBeenCalledTimes(round);
    vi.setSystemTime(Date.now() + 1);
  }
  expect(api.token).toHaveBeenCalledTimes(1);
  expect(api.generation).toHaveBeenCalledTimes(6);
});

it.each(['region', 'account', 'version', 'model', 'clear'] as const)(
  'isolates an unfinished price across a change of %s',
  async (change) => {
    const first = provider();
    const held = hold(api.prices);
    const pending = first.callApi('original');
    await held.started;
    const overrides = {
      region: { serviceUrl: serviceUrl + '/second-region' },
      account: { apiBearerToken: 'other' },
      version: { version: '2025-01-01' },
      model: { modelId: 'second' },
      clear: {},
    };
    const second = change === 'clear' ? first : provider(WatsonXProvider, overrides[change]);
    if (change === 'clear') {
      clearModelSpecsCache();
    }
    if (change === 'model') {
      // Exercise distinct model filters on a pooled client.
      await second.getClient();
      second.client = await first.getClient();
    }
    const id = change === 'model' ? 'second' : model;
    api.prices.mockReturnValueOnce(metadata('class_9', 'class_9', id));
    const generated = await waitForGenerations(second, 1);
    const fresh = second.callApi('fresh');
    await generated();
    held.resolve(metadata());
    expect((await fresh).cost).toBeCloseTo(refreshed, 12);
    expect((await pending).cost).toBeCloseTo(standard, 12);
    expect((await second.callApi('after')).cost).toBeCloseTo(refreshed, 12);
    if (change !== 'clear') {
      expect((await first.callApi('after')).cost).toBeCloseTo(standard, 12);
    }
    expect(api.prices).toHaveBeenCalledTimes(2);
  },
);

function deadline() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('REQUEST_TIMEOUT_MS', '50');
}

it.each(['failure', 'late success', 'late failure'])(
  'releases shared metadata waiters after %s and recovers',
  async (outcome) => {
    deadline();
    const instance = provider();
    const held = await holdReply(instance, 'get');
    api.prices.mockReturnValueOnce(metadata('class_1', 'class_1'));
    const generated = await waitForGenerations(instance);
    const pending = Promise.all([instance.callApi('first'), instance.callApi('second')]);
    const signal = await held.started;
    await generated();
    await vi.advanceTimersByTimeAsync(49);
    expect(signal?.aborted).toBe(false);
    if (outcome === 'failure') {
      held.reject(new Error('offline'));
    } else {
      await vi.advanceTimersByTimeAsync(1);
    }
    for (const result of await pending) {
      expect(result.output).toBe('answer');
      expect(result.cost).toBeUndefined();
    }
    expect(signal?.aborted).toBe(outcome !== 'failure');
    expect((await instance.callApi('recovered')).cost).toBeCloseTo(standard, 12);
    if (outcome === 'late success') {
      held.resolve();
    }
    if (outcome === 'late failure') {
      held.reject(new Error('late'));
    }
    expect((await instance.callApi('after')).cost).toBeCloseTo(standard, 12);
    expect(api.prices).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  },
);

function cancellable(instance: WatsonXProvider, prompt = 'cancelled') {
  const controller = new AbortController();
  const pending = instance.callApi(prompt, undefined, { abortSignal: controller.signal });
  return async () => {
    controller.abort(new Error('network timeout'));
    await expect(Promise.race([pending, nextTurn('still waiting')])).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Request aborted',
    });
    expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  };
}

it('shares a failed client initialization and retries the next request', async () => {
  const instance = provider();
  const error = new Error('initialization failed');
  vi.spyOn(BaseService.prototype, 'configureService').mockImplementationOnce(() => {
    throw error;
  });
  const first = instance.callApi('a');
  const second = instance.callApi('b');
  await Promise.all([expect(first).rejects.toBe(error), expect(second).rejects.toBe(error)]);
  expect((await instance.callApi('recovered')).cost).toBeCloseTo(standard, 12);
});

describe.each(variants)('$name cancellation', ({ name, Provider, generate, output }) => {
  beforeEach(() => {
    enableCache();
  });
  it('skips initialization and cache reads for a pre-aborted caller', async () => {
    const instance = provider(Provider);
    const init = vi.spyOn(instance, 'getAuth');
    const read = vi.spyOn(getCache(), 'get');
    await expect(
      instance.callApi('question', undefined, {
        abortSignal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(init).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('shares initialization and binds the surviving request and replay to the original account', async () => {
    const instance = provider(Provider);
    const auth = await instance.getAuth();
    const held = hold(vi.spyOn(instance, 'getAuth'));
    const cancel = cancellable(instance);
    await held.started;
    instance.config.apiBearerToken = 'rotated';
    const pending = instance.callApi('survivor');
    await cancel();
    held.resolve(auth);
    expect((await pending).cost).toBeCloseTo(standard, 12);
    expect(requests[0].auth).toBe('Bearer private-token');
    expect(await provider(Provider).callApi('survivor')).toMatchObject({ cached: true, output });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('cancels during a shared IAM exchange and dispatches only the surviving prompt', async () => {
    const instance = provider(Provider, { apiKey: 'iam' });
    const held = hold(api.token);
    const cancel = cancellable(instance);
    const pending = instance.callApi('survivor');
    await held.started;
    await cancel();
    held.resolve({ access_token: tokenFor('iam') });
    expect((await pending).cost).toBeCloseTo(standard, 12);
    expect(api.token).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toMatchObject(
      name === 'text'
        ? { input: 'survivor' }
        : { messages: [{ role: 'user', content: 'survivor' }] },
    );
  });

  it('disconnects a stalled generation without sending a pricing request', async () => {
    const held = hold(generate);
    const cancel = cancellable(provider(Provider));
    await held.started;
    const response = generate.mock.calls[0][1];
    await cancel();
    try {
      await expect.poll(() => response.destroyed).toBe(true);
    } finally {
      held.resolve(name === 'text' ? text : chat);
    }
    expect(api.prices).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])(
    'discards a late SDK %s after cancellation',
    async (settlement) => {
      const instance = provider(Provider);
      const held = await holdReply(instance, 'post');
      const write = vi.spyOn(getCache(), 'set');
      const cancel = cancellable(instance);
      await held.started;
      await cancel();
      if (settlement === 'success') {
        held.resolve();
      } else {
        held.reject(new Error('late SDK error'));
      }
      await nextTurn();
      expect(api.prices).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it('reports an SDK AbortError as a provider error for active callers', async () => {
    const instance = provider(Provider);
    const signal = new AbortController().signal;
    for (const abortSignal of [undefined, signal]) {
      generate.mockImplementationOnce((_body, res) => {
        // The SDK copies the HTTP reason phrase to Error.name.
        res.statusMessage = 'AbortError';
        return new Error('SDK timeout');
      });
      const result = await instance.callApi('question', undefined, { abortSignal });
      expect(result).toMatchObject({
        output: '',
        error: 'API call error: AbortError: Error: SDK timeout',
      });
      expect(getEventListeners(signal, 'abort')).toEqual([]);
    }
    expect(
      (await instance.callApi('question', undefined, { abortSignal: signal })).cost,
    ).toBeCloseTo(standard, 12);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('keeps pricing alive for a surviving caller and discards the cancelled result', async () => {
    const instance = provider(Provider);
    const generated = await waitForGenerations(instance);
    const held = hold(api.prices);
    const write = vi.spyOn(getCache(), 'set');
    const cancel = cancellable(instance);
    await held.started;
    const pending = instance.callApi('survivor');
    await generated();
    await cancel();
    held.resolve(metadata());
    expect((await pending).cost).toBeCloseTo(standard, 12);
    expect(write).toHaveBeenCalledTimes(1);
    expect((await instance.callApi('next')).cost).toBeCloseTo(standard, 12);
    expect(api.prices).toHaveBeenCalledTimes(1);
  });

  it('does not store an answer when cancellation wins as pricing settles', async () => {
    const instance = provider(Provider);
    const held = await holdReply(instance, 'get');
    const write = vi.spyOn(getCache(), 'set');
    const cancel = cancellable(instance);
    await held.started;
    held.resolve();
    await cancel();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['get', undefined],
    ['get', '{"output":"stored"}'],
    ['set', undefined],
  ] as const)('settles before a stalled cache %s returns %s', async (operation, value) => {
    const held = hold(vi.spyOn(getCache(), operation));
    const cancel = cancellable(provider(Provider));
    await held.started;
    await cancel();
    held.resolve(value);
    await nextTurn();
    expect(generate).toHaveBeenCalledTimes(operation === 'get' ? 0 : 1);
  });
});

it.each(['success', 'deadline'])(
  'preserves the metadata %s when every pricing waiter cancels',
  async (settlement) => {
    deadline();
    const instance = provider();
    const held = hold(api.prices);
    const generated = await waitForGenerations(instance);
    const a = cancellable(instance, 'first');
    const b = cancellable(instance, 'second');
    await held.started;
    await generated();
    await a();
    await b();
    const res = api.prices.mock.calls[0][1];
    await vi.advanceTimersByTimeAsync(49);
    expect(res.destroyed).toBe(false);
    if (settlement === 'success') {
      held.resolve(metadata('class_9', 'class_9'));
      expect((await instance.callApi('next')).cost).toBeCloseTo(refreshed, 12);
    } else {
      await vi.advanceTimersByTimeAsync(1);
      try {
        await expect.poll(() => res.destroyed).toBe(true);
      } finally {
        held.resolve(metadata());
      }
      expect((await instance.callApi('next')).cost).toBeCloseTo(standard, 12);
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);
