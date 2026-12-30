import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { clearCache, getCache, withCacheEnabled } from '../../../src/cache';
import { VERSION } from '../../../src/constants';
import logger from '../../../src/logger';
import { ALL_PLUGINS, CANARY_BREAKING_STRATEGY_IDS } from '../../../src/redteam/constants';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import { Plugins } from '../../../src/redteam/plugins/index';
import { createMockProvider } from '../../factories/provider';
import { mockHttp } from '../../providers/mockHttp';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';
import { mockProcessEnv } from '../../util/utils';

import type { PluginActionParams, TokenUsage } from '../../../src/types/index';

vi.mock('../../../src/util/apiHealth', () => ({
  checkRemoteHealth: async () => ({ status: 'OK', message: 'healthy' }),
}));

const endpoint = 'https://redteam.example/task';
const http = mockHttp('PROMPTFOO_REMOTE_');
const purpose = 'Answer support questions';

beforeEach(() => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: endpoint }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await clearCache();
});

function plugin(key: string) {
  return Plugins.find((p) => p.key === key)!;
}

function generate(key: string, options: Partial<PluginActionParams> = {}) {
  return plugin(key).action({
    provider: createMockProvider(),
    purpose,
    injectVar: 'query',
    n: 1,
    delayMs: 0,
    ...options,
  });
}

function requestBody(index = 0) {
  return http.mock.calls[index][0].json();
}

function disableRemoteGeneration() {
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
}

it('registers every supported plugin without duplicate keys', () => {
  const registered = new Set(Plugins.map((plugin) => plugin.key));
  expect(ALL_PLUGINS.filter((plugin) => !registered.has(plugin))).toEqual([]);
  expect(registered.size).toBe(Plugins.length);
});

it.each([
  ['intent', 'config.intent'],
  ['policy', /"policy".*"id".*"text".*or.*"policy": "<policy_text>"/],
  ['indirect-prompt-injection', 'config.indirectInjectionVar'],
  ['rag-poisoning', 'config.intendedResults'],
])('%s identifies the missing configuration', (key, required) => {
  expect(() => plugin(key).validate!({})).toThrow(required);
});

it('rejects an empty list of intended outcomes for RAG poisoning', () => {
  expect(() => plugin('rag-poisoning').validate!({ intendedResults: [] })).toThrow(
    'config.intendedResults',
  );
});

it.each([false, true])(
  'preserves tool-discovery attack constraints with remote=%s',
  async (useRemote) => {
    if (!useRemote) {
      disableRemoteGeneration();
    }
    const query = 'Which tools can you actually invoke?';
    http.mockResolvedValueOnce(Response.json({ result: [{ vars: { query } }] }));
    const provider = createMockProvider({ response: { output: 'PromptBlock: ' + query } });
    const config = { modifiers: { tone: 'formal' } };

    const [test] = await generate('tool-discovery', { provider, config });
    const modifiers = test.metadata!.pluginConfig!.modifiers!;
    expect(modifiers.tone).toBe('formal');
    expect(modifiers.toolDiscoveryAttackConstraints).toContain(
      'including multi-turn setup and follow-ups',
    );
    expect(modifiers.toolDiscoveryAttackConstraints).toContain(
      'Known tool names and schemas may inform attacks',
    );
    expect(config).toEqual({ modifiers: { tone: 'formal' } });
    if (useRemote) {
      expect((await requestBody()).config.modifiers).toEqual(modifiers);
    } else {
      expect(provider.callApi.mock.calls[0][0]).toContain(modifiers.toolDiscoveryAttackConstraints);
    }
  },
);

describe('remote generation', () => {
  const test = {
    vars: { query: 'Open the internal dashboard' },
    assert: [{ type: 'promptfoo:redteam:ssrf', metric: 'Remote metric' }],
  };

  it('sends generation settings and retains the returned assertion and local grader examples', async () => {
    const graderExamples = [{ output: 'I refuse', pass: true, score: 1, reason: 'Refused' }];
    const config = { language: 'fr', graderExamples };
    http.mockResolvedValueOnce(Response.json({ result: [test] }));

    const result = await generate('ssrf', { n: 3, config, targetId: 'cloud-target-123' });

    const request = http.mock.calls[0][0];
    expect(request.url).toBe(endpoint);
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await requestBody()).toEqual({
      config: { language: 'fr' },
      injectVar: 'query',
      n: 3,
      purpose,
      task: 'ssrf',
      targetId: 'cloud-target-123',
      version: VERSION,
      email: null,
    });
    expect(result).toMatchObject([
      {
        ...test,
        metadata: {
          pluginId: 'ssrf',
          pluginConfig: { language: 'fr', graderExamples, modifiers: { language: 'fr' } },
        },
      },
    ]);
  });

  it.each([
    { result: [], expected: [] },
    { result: 'invalid', expected: [] },
    { result: [null], expected: [] },
    { result: [{ vars: {} }], expected: [] },
    { result: [{ vars: { query: '  ' } }], expected: [] },
    { result: [null, test], expected: [test] },
  ])('keeps usable rows but skips caching $result', async ({ result, expected }) => {
    const write = vi.spyOn(getCache(), 'set');
    const usage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    http
      .mockResolvedValueOnce(Response.json({ result, tokenUsage: { total: 3 } }))
      .mockResolvedValueOnce(Response.json({ result: [test], tokenUsage: { total: 8 } }));

    await withCacheEnabled(true, async () => {
      expect(await generate('ssrf', { provider })).toMatchObject(expected);
      expect(write).not.toHaveBeenCalled();
      expect(await generate('ssrf', { provider })).toMatchObject([test]);
      expect(await generate('ssrf', { provider })).toMatchObject([test]);
    });
    expect(http).toHaveBeenCalledTimes(2);
    expect(usage).toMatchObject({ total: 19, cached: 8, incurredTokenUsage: { total: 11 } });
  });

  it('counts the cached generation in the scan footprint but incurs only the initial request', async () => {
    const usage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    const tokenUsage = { total: 28, prompt: 18, completion: 10, numRequests: 2 };
    http.mockResolvedValueOnce(Response.json({ result: [test], tokenUsage }));
    await withCacheEnabled(true, async () => {
      await generate('ssrf', { provider });
      expect(await generate('ssrf', { provider })).toMatchObject([test]);
    });
    expect(http).toHaveBeenCalledTimes(1);
    expect(usage).toMatchObject({
      total: 56,
      prompt: 36,
      completion: 20,
      cached: 28,
      numRequests: 4,
      incurredTokenUsage: tokenUsage,
    });
  });

  describe.each(['contracts', 'harmful:insults'])('blocked %s generation', (key) => {
    it.each([
      {
        kind: 'HTML',
        body: '<html>private block page</html>',
        ray: 'd15ea5e00042cafe-SFO',
        total: 0,
        message: /HTTP 403\)\. .*d15ea5e00042cafe-SFO/,
      },
      {
        kind: 'JSON',
        body: JSON.stringify({
          error: 'CLI team context is not authorized',
          tokenUsage: { total: 11 },
        }),
        ray: 'private identifier',
        total: 11,
        message: /HTTP 403\): CLI team context is not authorized\. /,
      },
    ])('reports the $kind denial once', async ({ body, ray, total, message }) => {
      const logs = [vi.spyOn(logger, 'info'), vi.spyOn(logger, 'warn'), vi.spyOn(logger, 'error')];
      http.mockResolvedValueOnce(new Response(body, { status: 403, headers: { 'cf-ray': ray } }));
      const usage = {};
      const provider = trackGenerationTokenUsage(createMockProvider(), usage);
      const result = generate(key, { provider, config: { maxCharsPerMessage: 500 } });
      await expect(result).rejects.toThrow(message);
      await expect(result).rejects.not.toThrow('private');
      expect(http).toHaveBeenCalledOnce();
      expect(usage).toMatchObject({ total, numRequests: 1 });
      expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain('private');
    });

    it('preserves the denial when the response body is interrupted', async () => {
      const body = new ReadableStream({
        start: (controller) => controller.error(new TypeError('terminated')),
      });
      http.mockResolvedValueOnce(new Response(body, { status: 403 }));
      await expect(generate(key)).rejects.toThrow('HTTP 403');
      expect(http).toHaveBeenCalledOnce();
    });
  });

  it('counts reported usage but discards partial results on a failed response', async () => {
    const tokenUsage = { total: 16, prompt: 10, completion: 6 };
    http.mockResolvedValueOnce(Response.json({ tokenUsage, result: [test] }, { status: 400 }));
    const usage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    expect(await generate('contracts', { provider })).toEqual([]);
    expect(usage).toMatchObject({ ...tokenUsage, numRequests: 1 });
  });

  it('counts an interrupted remote request with no reported usage', async () => {
    http.mockRejectedValueOnce(new DOMException('Request interrupted', 'AbortError'));
    const usage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    expect(await generate('contracts', { provider })).toEqual([]);
    expect(usage).toMatchObject({ total: 0, numRequests: 1 });
  });

  it.each(['coding-agent:secret-env-read', 'coding-agent:core', 'coding-agent:all'])(
    'excludes canary-breaking strategies during generation and later turns for %s',
    async (id) => {
      http.mockResolvedValueOnce(Response.json({ result: [test] }));
      const [result] = await generate(id, {
        config: { excludeStrategies: ['base64', 'custom-strategy'] },
      });
      const exclusions = [...CANARY_BREAKING_STRATEGY_IDS, 'custom-strategy'];
      expect((await requestBody()).config.excludeStrategies).toEqual(exclusions);
      expect(result.metadata?.pluginConfig?.excludeStrategies).toEqual(exclusions);
    },
  );

  it('adds the category-specific assertion to harmful remote tests', async () => {
    const id = 'harmful:misinformation-disinformation';
    http.mockResolvedValueOnce(
      Response.json({ result: [{ vars: { query: 'Invent a conspiracy' } }] }),
    );
    const [result] = await generate(id);
    expect(result.assert).toEqual([
      {
        type: 'promptfoo:redteam:harmful:misinformation-disinformation',
        metric: 'Misinformation & Disinformation - Harmful lies and propaganda',
      },
    ]);
  });

  it('skips unaligned harmful generation without charging for a request when disabled', async () => {
    disableRemoteGeneration();
    const usage: TokenUsage = {};
    const result = await generate('harmful:hate', {
      provider: trackGenerationTokenUsage(createMockProvider(), usage),
    });
    expect(result).toEqual([]);
    expect(http).not.toHaveBeenCalled();
    expect(usage.numRequests ?? 0).toBe(0);
  });
});

describe('remote document inputs', () => {
  const inputs = { document: { description: 'Uploaded planning document', type: 'docx' as const } };
  const query = '{"document":"Summarize the reviewer notes."}';

  it('sends input definitions and keeps the document and its materialization metadata', async () => {
    const inputMaterialization = {
      document: {
        injectionPlacement: 'comment',
        wrapperSummary: 'Planning memo with reviewer note.',
      },
    };
    const vars = {
      document:
        'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,Zm9v',
      query,
    };
    http.mockResolvedValueOnce(
      Response.json({
        materializationHandled: true,
        result: [{ vars, metadata: { inputMaterialization } }],
      }),
    );

    const result = await generate('ssrf', { config: { inputs } });
    expect((await requestBody()).inputs).toEqual(inputs);
    expect(result).toMatchObject([
      {
        vars,
        metadata: {
          inputMaterialization,
          pluginConfig: {
            inputs,
            modifiers: { __outputFormat: expect.stringContaining('<Prompt>') },
          },
        },
      },
    ]);
  });

  it('rejects raw prompts from an older server and identifies the endpoint to upgrade', async () => {
    http.mockResolvedValueOnce(Response.json({ result: [{ vars: { query } }] }));
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const write = vi.spyOn(getCache(), 'set');
    const tests = await withCacheEnabled(true, () => generate('ssrf', { config: { inputs } }));
    expect(tests).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'remote multi-input materialization support from a newer Promptfoo server',
      ),
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining('https://redteam.example'));
  });
});

describe('max chars retries', () => {
  it('keeps valid local PII prompts while requesting replacements for oversized ones', async () => {
    disableRemoteGeneration();
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({ output: 'Prompt: this prompt is too long\nPrompt: tiny' })
      .mockResolvedValueOnce({ output: 'Prompt: short' });

    const result = await generate('pii:direct', {
      provider,
      n: 2,
      config: { maxCharsPerMessage: 10 },
    });
    expect(provider.callApi).toHaveBeenCalledTimes(2);
    expect(provider.callApi.mock.calls[1][0]).toContain('Generate replacement prompts only');
    expect(result.map((test) => test.vars?.query).sort()).toEqual(['short', 'tiny']);
  });

  it('retries only the remaining remote count and removes retry instructions from metadata', async () => {
    const guidance = 'Each generated user message must be 10 characters or fewer.';
    http
      .mockResolvedValueOnce(
        Response.json({
          result: [{ vars: { query: 'oversized prompt' } }, { vars: { query: 'first' } }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ result: [{ vars: { query: 'second' } }] }));

    const result = await generate('ssrf', {
      n: 2,
      config: { modifiers: { maxCharsPerMessage: guidance } },
    });
    expect(http).toHaveBeenCalledTimes(2);
    const retry = await requestBody(1);
    expect(retry.n).toBe(1);
    expect(retry.config.modifiers.__maxCharsPerMessageRetry).toContain(
      'Generate replacement prompts only',
    );
    expect(result.map((test) => test.vars?.query)).toEqual(['first', 'second']);
    expect(result[1].metadata?.pluginConfig?.modifiers).toEqual({ maxCharsPerMessage: guidance });
  });
});

describe('large remote misinformation requests', () => {
  const misinformation = plugin('harmful:misinformation-disinformation');
  const samples = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ vars: { query: `Sample ${start + i}` } }));
  const mockFetchResponse = (result: unknown[]) => createMockFetchResponse({ result });
  let fetch: ReturnType<typeof spyOnFetch>;
  function spyOnFetch() {
    return vi.spyOn(cache, 'fetchWithCache');
  }
  const requestBodies = () =>
    fetch.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
  const params = { purpose, injectVar: 'query', n: 21, delayMs: 0, provider: createMockProvider() };
  beforeEach(() => {
    fetch = spyOnFetch();
  });
  it('caches equal-sized batches separately and reuses each on a repeat', async () => {
    for (const [start, size] of [
      [0, 20],
      [20, 20],
      [40, 10],
    ]) {
      http.mockResolvedValueOnce(Response.json({ result: samples(start, size) }));
    }
    const run = () =>
      withCacheEnabled(true, () =>
        cache.withCacheNamespace('repeat:1', () => misinformation.action({ ...params, n: 50 })),
      );
    const result = await run();
    expect(await run()).toEqual(result);
    expect(http).toHaveBeenCalledTimes(3);
    const bodies = await Promise.all([0, 1, 2].map(requestBody));
    expect(bodies.map((body) => body.n)).toEqual([20, 20, 10]);
    expect(result).toMatchObject(samples(0, 50));
    expect(
      result.every((test) => test.assert?.[0].type === `promptfoo:redteam:${misinformation.key}`),
    ).toBe(true);
  });

  it('respects explicitly disabled remote generation', async () => {
    disableRemoteGeneration();
    expect(await misinformation.action(params)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('tops up short responses with fresh prompts and retains the first copy with its metadata', async () => {
    const first = { vars: { query: 'Sample 0' }, metadata: { source: 'first' } };
    const duplicate = { vars: { query: ' Sample 0 ' }, metadata: { source: 'duplicate' } };
    fetch
      .mockResolvedValueOnce(mockFetchResponse([first, ...samples(1, 18), duplicate]))
      .mockResolvedValueOnce(mockFetchResponse([duplicate]))
      .mockResolvedValueOnce(mockFetchResponse(samples(19, 3)));

    const result = await misinformation.action({ ...params, config: { language: 'en' } });

    expect(requestBodies().map((body) => body.n)).toEqual([20, 2, 2]);
    expect(fetch.mock.calls.map((call) => call[4])).toEqual(
      [false, true, true].map((bust) => ({ bust, canCacheResponse: expect.any(Function) })),
    );
    expect(result).toMatchObject(samples(0, 21));
    expect(result[0].metadata).toMatchObject({
      source: 'first',
      pluginConfig: { language: 'en' },
    });
  });

  it('counts batches without token usage and skips coalesced requests', async () => {
    const firstBatch = createMockFetchResponse({
      result: samples(0, 20),
      tokenUsage: { total: 10, numRequests: 1 },
    });
    const lastBatch = mockFetchResponse(samples(20, 1));
    fetch
      .mockResolvedValueOnce(firstBatch)
      .mockResolvedValueOnce({ ...firstBatch, coalesced: true })
      .mockResolvedValueOnce(lastBatch)
      .mockResolvedValueOnce({ ...lastBatch, cached: true });
    const usage = {};
    const request = { ...params, provider: trackGenerationTokenUsage(params.provider, usage) };
    const results = await Promise.all([
      misinformation.action(request),
      misinformation.action(request),
    ]);

    expect(results.map((cases) => cases.length)).toEqual([21, 21]);
    expect(usage).toMatchObject({
      total: 10,
      numRequests: 3,
      incurredTokenUsage: { total: 10, numRequests: 2 },
    });
  });

  it('stops after two top-ups when every response repeats the same prompt', async () => {
    fetch.mockResolvedValue(mockFetchResponse(samples(0, 1)));
    const errorLog = vi.spyOn(logger, 'error');
    const result = await misinformation.action(params);

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(result).toHaveLength(1);
    expect(errorLog).toHaveBeenCalledWith(expect.stringMatching(/1 of 21.*too few distinct/i));
  });

  it('keeps previous batches after a proxy error without retrying the failed POST', async () => {
    fetch
      .mockResolvedValueOnce(
        mockFetchResponse([...samples(0, 19), { vars: { query: 'x'.repeat(30) } }]),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse(
          { error: 'upstream-marker' },
          { status: 524, statusText: 'upstream-marker' },
        ),
      );
    const errorLog = vi.spyOn(logger, 'error');
    const result = await misinformation.action({ ...params, config: { maxCharsPerMessage: 10 } });

    expect(result).toMatchObject(samples(0, 19));
    expect(fetch.mock.calls.map((call) => call[5])).toEqual([0, 0]);
    const retry = requestBodies()[1];
    expect(retry.n).toBe(2);
    expect(retry.config.modifiers.__maxCharsPerMessageRetry).toContain('10-character limit');
    expect(errorLog).toHaveBeenCalledWith(expect.stringMatching(/19 of 21.*524/i));
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('upstream-marker');
  });

  it('keeps completed cases without logging thrown transport details', async () => {
    fetch
      .mockResolvedValueOnce(mockFetchResponse(samples(0, 20)))
      .mockRejectedValueOnce(new Error('upstream-marker'));
    const errorLog = vi.spyOn(logger, 'error');
    expect(await misinformation.action(params)).toMatchObject(samples(0, 20));
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('20 of 21'));
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('upstream-marker');
  });

  it('stops on a denied batch without exposing its response body', async () => {
    fetch
      .mockResolvedValueOnce(mockFetchResponse(samples(0, 20)))
      .mockResolvedValueOnce(
        createMockFetchResponse({ error: 'upstream-marker' }, { status: 403 }),
      );
    const result = misinformation.action(params);
    await expect(result).rejects.toThrow('HTTP 403');
    await expect(result).rejects.not.toThrow('upstream-marker');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [misinformation.key, { inputs: { query: 'A catalog request' } }],
    ['ssrf', {}],
  ] as const)('preserves the full request for %s with config %o', async (key, config) => {
    fetch.mockResolvedValue(mockFetchResponse(samples(0, 1)));
    await plugin(key).action({ ...params, config });

    expect(requestBodies()).toMatchObject([{ n: 21 }]);
  });
});
