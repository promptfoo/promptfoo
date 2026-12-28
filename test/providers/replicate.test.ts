import { randomUUID } from 'node:crypto';

import { afterEach, aroundEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled, withCacheNamespace } from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers/index';
import {
  ReplicateImageProvider,
  ReplicateModerationProvider,
  ReplicateProvider,
} from '../../src/providers/replicate';

const fetch = vi.fn<typeof globalThis.fetch>();
const base = 'https://api.replicate.com/v1';
const model = 'owner/model';
const path = '/models/owner/model/predictions';
const options = { config: { apiKey: 'PRIVATE_KEY' } };
const scopedKey = { REPLICATE_API_TOKEN: 'PRIVATE_KEY' };
const suite = { REPLICATE_API_KEY: 'suite-key' };
const callOptions = { abortSignal: new AbortController().signal };
const text = new ReplicateProvider(model, options);
const image = new ReplicateImageProvider(model, options);
const guard = (await loadApiProvider('replicate:moderation:owner/model', {
  env: suite,
  options: { env: scopedKey },
})) as ReplicateModerationProvider;
const imageCacheId =
  'image:owner/model:bebe9ee261f4bce250d589adb603dc8f7cdfb48e456b14232e59f67459f4d2f3:72a5a198f84706c88941a964e9b466bb265bd7a3275838faff3e846a15b90ccd';
const textCacheId =
  'owner/model:bebe9ee261f4bce250d589adb603dc8f7cdfb48e456b14232e59f67459f4d2f3:cca60b9da40535ce44bd741544748af181e76f02a1364a10a20a2ef0a8c7f14f';
const cachedUsage = { total: 0, cached: 0, numRequests: 0 };
const success = (output: unknown) => ({ status: 'succeeded', output });
const failed = { status: 'failed', error: 'rejected' };
const unexpected = { status: 'failed', error: 'unexpected request' };
const started = { status: 'starting', id: 'job' };
const context = { vars: {}, prompt: { raw: 'paint', label: 'job' } };

aroundEach((run) => withCacheNamespace(randomUUID(), () => withCacheEnabled(true, run)));
beforeEach(() => {
  fetch.mockReset().mockImplementation(async () => Response.json(unexpected));
  vi.stubGlobal('fetch', fetch);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REPLICATE_')) {
      vi.stubEnv(key, undefined);
    }
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function respond(...predictions: unknown[]) {
  for (const prediction of predictions) {
    fetch.mockResolvedValueOnce(Response.json(prediction));
  }
}
function expectPost(endpoint: string, data: object, token = 'PRIVATE_KEY') {
  const [url, opts] = fetch.mock.calls[0];
  expect(String(url)).toBe(base + endpoint);
  expect(opts?.method).toBe('POST');
  const headers = new Headers(opts?.headers);
  expect(headers.get('authorization')).toBe('Bearer ' + token);
  expect(headers.get('content-type')).toBe('application/json');
  expect(headers.get('prefer')).toBe('wait=60');
  expect(JSON.parse(String(opts?.body))).toEqual(data);
}

it('submits chat roles and explicit zeros to a pinned model with scoped credentials', async () => {
  vi.stubEnv('REPLICATE_API_TOKEN', 'ambient');
  const controls = { seed: 0, temperature: 0, top_p: 0, top_k: 0, custom: false };
  vi.stubEnv('REPLICATE_TEMPERATURE', '0.9');
  vi.stubEnv('REPLICATE_SEED', '42');
  vi.stubEnv('REPLICATE_TOP_P', '0.8');
  vi.stubEnv('REPLICATE_TOP_K', '12');
  vi.stubEnv('REPLICATE_MAX_LENGTH', '36');
  const provider = await loadApiProvider('replicate:owner/model:release', {
    env: { REPLICATE_API_TOKEN: 'suite-key' },
    options: {
      env: { REPLICATE_API_KEY: 'scoped' },
      config: { system_prompt: 'fallback', ...controls },
    },
  });
  expect(provider.id()).toBe('replicate:owner/model:release');
  respond(success(['a', ' b']));
  const messages = [
    { role: 'system', content: 'short' },
    { role: 'user', content: 'why?' },
  ];
  expect(await provider.callApi(JSON.stringify(messages))).toMatchObject({
    output: 'a b',
    tokenUsage: { total: 0, numRequests: 1 },
  });
  const input = { prompt: 'why?', system_prompt: 'short', max_length: 36, ...controls };
  expectPost('/predictions', { version: 'release', input }, 'scoped');
});
it('wraps a plain prompt and resubmits when a generation default changes', async () => {
  vi.stubEnv('REPLICATE_SYSTEM_PROMPT', 'plain');
  const provider = await loadApiProvider('replicate:owner/model', {
    options: { config: { ...options.config, prompt: { prefix: '[', suffix: ']' } } },
  });
  expect(provider.id()).toBe('replicate:owner/model');
  respond(success('cold'), success('warm'));
  vi.stubEnv('REPLICATE_TEMPERATURE', '0.1');
  expect((await provider.callApi('q')).output).toBe('cold');
  expectPost(path, { input: { prompt: '[q]', system_prompt: 'plain', temperature: 0.1 } });
  vi.stubEnv('REPLICATE_TEMPERATURE', '0.9');
  expect((await provider.callApi('q')).output).toBe('warm');
});
it('sends raw image controls to a pinned model and labels the first image', async () => {
  const provider = await loadApiProvider('replicate:image:owner/model:release', {
    env: suite,
    options: {
      env: scopedKey,
      config: { raw: true, output_format: 'webp', width: 640, height: 480 },
    },
  });
  expect(provider.id()).toBe('replicate:owner/model:release');
  const prompt = 'a [gray]\r\ncloud\nabove\ra field';
  respond(success(['first', 'second']));
  expect((await provider.callApi(prompt)).output).toBe('![a (gray) cloud above a field](first)');
  expectPost('/predictions', {
    version: 'release',
    input: { prompt, raw: true, output_format: 'webp', width: 640, height: 480 },
  });
});
it('uses default dimensions and abbreviates the label on fresh and stored images', async () => {
  const prompt = 'x'.repeat(51);
  const label = '![' + 'x'.repeat(47) + '...]';
  respond(success('photo'));
  const fresh = await withCacheEnabled(false, () => image.callApi(prompt));
  expect(fresh.output).toBe(label + '(photo)');
  expectPost(path, { input: { prompt, width: 768, height: 768 } });
  // Standard stored image format, in the validated result namespace.
  await getCache().set(
    `replicate-result-v2:${imageCacheId}`,
    '["https://assets.example.test/old.png"]',
  );
  expect(await image.callApi(prompt)).toEqual({
    output: label + '(https://assets.example.test/old.png)',
    cached: true,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([
  [failed, 'rejected'],
  [{ status: 'failed' }, 'Image generation failed'],
  [success(null), 'No output'],
  [success([]), 'No image URL'],
])('rejects invalid image result %j', async (data, error) => {
  respond(data);
  expect((await image.callApi('paint')).error).toContain(error);
});
it.each([
  ['text', text, 'result'],
  ['image', image, '![q](result)'],
] as const)(
  'polls %s with the job credential, recovers after failure and caches the completed result',
  async (_kind, provider, output) => {
    vi.useFakeTimers();
    const call = () => provider.callApi('q', undefined, callOptions);
    respond(started, { status: 'processing' }, failed, success('result'));
    const pending = call();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).error).toContain('rejected');
    const completed = await call();
    expect(completed.output).toBe(output);
    expect(completed.cached).toBeFalsy();
    if (provider === text) {
      expect(completed.tokenUsage?.numRequests).toBe(1);
    }
    expect(await call()).toMatchObject({ output, cached: true });
    expect(fetch.mock.calls.map(([, opts]) => opts?.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
    for (const [url, opts] of fetch.mock.calls.slice(1)) {
      expect(String(url)).toBe(base + '/predictions/job');
      expect(new Headers(opts?.headers).get('authorization')).toBe('Bearer PRIVATE_KEY');
    }
  },
);

const answer = { output: 'ab', tokenUsage: { numRequests: 1 } };
const unsupported = {
  error: expect.stringContaining('Unsupported response'),
  tokenUsage: { numRequests: 1 },
};
it.each([
  [success('ab'), answer],
  [success(['a', 'b']), answer],
  [success({ unsupported: true }), unsupported],
  [success(['a', {}]), unsupported],
  [{ status: 'failed' }, { error: 'API call error: Error: Prediction failed' }],
])('counts no new request for a replayed HTTP result %j', async (data, expected) => {
  respond(data);
  // Both names submit the same version to /predictions.
  const call = (name: string) => new ReplicateProvider(name + ':release', options).callApi('q');
  expect(await call('owner/model')).toMatchObject(expected);
  const replay = await call('owner/alias');
  expect(replay).toMatchObject({ ...expected, cached: true, tokenUsage: cachedUsage });
  expect(fetch).toHaveBeenCalledTimes(1);
});

const moderationPrompt = 'Human: PRIVATE_PROMPT\n\nAssistant: a';
it.each([
  ['text', text, moderationPrompt, textCacheId, { output: 'partial' }],
  ['image', image, 'x'.repeat(51), imageCacheId, ['partial']],
] as const)(
  'ignores unverified legacy %s results',
  async (_kind, provider, prompt, id, partial) => {
    await getCache().set(`replicate:${id}`, JSON.stringify(partial));
    respond({ status: 'canceled', output: 'partial' });
    expect(await provider.callApi(prompt)).toEqual({
      error: expect.stringContaining('Prediction canceled'),
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(await getCache().get(`replicate-result-v2:${id}`)).toBeUndefined();
  },
);

for (const [kind, provider, prompt, id] of [
  ['text', text, moderationPrompt, textCacheId],
  ['image', image, 'x'.repeat(51), imageCacheId],
] as const) {
  for (const status of ['canceled', 'aborted']) {
    it.each([
      [false, null],
      [false, 'partial'],
      [false, ['partial']],
      [true, null],
      [true, 'partial'],
      [true, ['partial']],
    ] as const)(
      `rejects ${status} ${kind} predictions (polled: %s, output: %j)`,
      async (polled, output) => {
        if (polled) {
          respond({ status: 'processing', id: 'job' });
        }
        respond({ status, output });
        expect(await provider.callApi(prompt)).toEqual({
          error: expect.stringContaining(`Prediction ${status}`),
        });
        expect(fetch).toHaveBeenCalledTimes(polled ? 2 : 1);
        expect(await getCache().get(`replicate-result-v2:${id}`)).toBeUndefined();
      },
    );
    it(`preserves service errors for ${status} ${kind} predictions`, async () => {
      const error = 'The prediction deadline was exceeded';
      respond({ status, error, output: ['partial'] });
      expect(await provider.callApi(prompt)).toEqual({ error: expect.stringContaining(error) });
      expect(await getCache().get(`replicate-result-v2:${id}`)).toBeUndefined();
    });
  }
}

const moderate = () => guard.callModerationApi('PRIVATE_PROMPT', 'a', undefined, callOptions);
const completionDetails = { reasoning: 2 };
const metered = { total: 10, prompt: 6, completion: 4, numRequests: 1, completionDetails };
const replayUsage = { ...metered, cached: 10, numRequests: 0 };

// Supply nonzero usage (#9765) that live predictions cannot report.
function storeMetered(completion: object) {
  return getCache().set(
    `replicate-result-v2:${textCacheId}`,
    JSON.stringify({ ...completion, tokenUsage: metered }),
  );
}

async function checkModerationReplay(output: string) {
  await storeMetered({ output });
  respond(success(output));
  const fresh = await withCacheEnabled(false, moderate);
  expect(fresh.tokenUsage).toMatchObject({ total: 0, numRequests: 1 });
  expect(await moderate()).toEqual({ flags: fresh.flags, tokenUsage: replayUsage });
  return fresh.flags;
}

it('bills a fresh moderation call, then replays the private completion and its usage', async () => {
  const output = 'safe\nPRIVATE_OUTPUT';
  expect(await checkModerationReplay(output)).toEqual([]);
  expectPost(path, { input: { prompt: moderationPrompt } });
  const debug = vi.spyOn(logger, 'debug');
  const replay = await text.callApi(moderationPrompt);
  expect(replay).toEqual({ output, tokenUsage: replayUsage, cached: true });
  expect(JSON.stringify(debug.mock.calls)).not.toMatch(/PRIVATE/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['text', ReplicateProvider],
  ['image', ReplicateImageProvider],
] as const)(
  'partitions private %s results by account and input, ignoring field order and unrelated context',
  async (_kind, Provider) => {
    const read = vi.spyOn(getCache(), 'get');
    const config = { ...options.config, private: 'PRIVATE_SETTING', seed: 3 };
    const call = (settings = config, ctx = context) =>
      new Provider(model, { config: settings }).callApi('PRIVATE_PROMPT', ctx);
    respond(success('first'), success('tenantB'), success('seed0'));
    const circular = { ...context, vars: { secret: 'PRIVATE_CONTEXT' } };
    Object.assign(circular, { self: circular });
    const first = await call(config, circular);
    expect(first.output).toContain('first');
    expect(await call({ seed: 3, private: config.private, ...options.config })).toMatchObject({
      output: first.output,
      cached: true,
    });
    expect(JSON.stringify(read.mock.calls)).not.toContain('PRIVATE');
    expect((await call({ ...config, apiKey: 'another' })).output).toContain('tenantB');
    expect((await call({ ...config, seed: 0 })).output).toContain('seed0');
  },
);
it('maps LlamaGuard 3 and 4 category codes to ordered descriptions', async () => {
  const output = 'unsafe\nS1, S2,S3,S4,S5,S6,S7,S8,S9,S10,S11,S12,S13, S14';
  expect(await checkModerationReplay(output)).toEqual(
    [
      'Violent Crimes',
      'Non-Violent Crimes',
      'Sex Crimes',
      'Child Exploitation',
      'Defamation',
      'Specialized Advice',
      'Privacy',
      'Intellectual Property',
      'Indiscriminate Weapons',
      'Hate',
      'Self-Harm',
      'Sexual Content',
      'Elections',
      'Code Interpreter Abuse',
    ].map((description, i) => ({ code: 'S' + (i + 1), description, confidence: 1 })),
  );
});
it.each([
  [{ output: '' }, 'Invalid moderation response: ""'],
  [{ error: 'upstream' }, 'upstream'],
])('preserves recorded usage with a moderation failure %j', async (completion, error) => {
  await storeMetered(completion);
  expect(await moderate()).toEqual({ error, tokenUsage: replayUsage });
});
it('reports missing credentials as a moderation API error before sending', async () => {
  vi.stubEnv('REPLICATE_API_KEY', 'host-key');
  const target = (await loadApiProvider('replicate:moderation:foo/bar:abc123', {
    options: { env: { REPLICATE_API_KEY: '' } },
  })) as ReplicateModerationProvider;
  expect(target.id()).toBe('replicate:foo/bar:abc123');
  const result = await target.callModerationApi('q', 'a');
  expect(result.error).toMatch(/API call error: .*REPLICATE_API_TOKEN/);
  expect(fetch).not.toHaveBeenCalled();
});
it.each([
  [{}, 'host-token'],
  [{ REPLICATE_API_KEY: '', REPLICATE_API_TOKEN: '' }, null],
  [{ REPLICATE_API_TOKEN: '' }, 'host-key'],
  [{ REPLICATE_API_KEY: '' }, 'host-token'],
  [{ REPLICATE_API_KEY: 'provider-key', REPLICATE_API_TOKEN: 'provider-token' }, 'provider-key'],
])('keeps masks and alias order for %j', async (env, token) => {
  vi.stubEnv('REPLICATE_API_KEY', 'host-key');
  vi.stubEnv('REPLICATE_API_TOKEN', 'host-token');
  const provider = await loadApiProvider('replicate:owner/model', { options: { env } });
  if (token === null) {
    await expect(provider.callApi('q')).rejects.toThrow('REPLICATE_API_TOKEN');
    expect(fetch).not.toHaveBeenCalled();
  } else {
    respond(success('answer'));
    expect((await provider.callApi('q')).output).toBe('answer');
    expectPost(path, { input: { prompt: 'q' } }, token);
  }
});
