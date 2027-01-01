import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { matchesSimilarity } from '../../src/matchers/similarity';
import { DefaultEmbeddingProvider } from '../../src/providers/openai/defaults';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { createMockProvider } from '../factories/provider';

import type { Assertion } from '../../src/types';

const vectors: Record<string, number[]> = {
  small: [3, 4],
  large: [6, 8],
  opposite: [-3, -4],
  zero: [0, 0],
  east: [1, 0],
  north: [0, 1],
  step: [4, 4],
  huge: [1e200, 1e200],
  negativeHuge: [-1e200, -1e200],
};
const tokenUsage = { total: 5, prompt: 2, completion: 3 };
async function embed(text: string) {
  if (!(text in vectors)) {
    throw new Error('Unknown input: ' + text);
  }
  return { embedding: vectors[text], tokenUsage };
}
const provider = () => ({ ...createMockProvider(), callEmbeddingApi: vi.fn(embed) });
const prior = cliState.config;
const selected = cliState.selectedProviderConfigs;
beforeEach(() => {
  cliState.config = {};
  cliState.selectedProviderConfigs = undefined;
});
afterEach(() => {
  cliState.config = prior;
  cliState.selectedProviderConfigs = selected;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function grade(
  type: Assertion['type'],
  value: Assertion['value'],
  output = 'small',
  threshold?: number,
) {
  return runAssertion({
    assertion: { type, value, threshold },
    prompt: 'question',
    providerResponse: { output },
    test: { vars: { choice: 'east' }, options: { provider: provider() } },
  });
}

it.each([
  ['similar', '{{choice}}', undefined, false, 0.6],
  ['similar:cosine', 'north', 0.8, true, 0.8],
  ['similar', 'small', 1, true, 1],
  ['not-similar', 'small', 1, false, 0],
  ['not-similar:euclidean', 'step', 1, false, 0.5],
  ['similar', 'zero', 0, true, 0],
  ['similar', 'opposite', 0.75, false, -1],
  ['not-similar', 'opposite', 0.75, true, 2],
  ['not-similar', 'large', 0.75, false, 0],
  ['similar:dot', 'large', 50, true, 50],
  ['not-similar:dot', 'large', 50, false, -49],
  ['similar:dot', 'opposite', 0.75, false, -25],
  ['not-similar:dot', 'opposite', 0.75, true, 26],
] as const)(
  '%s scores %s against [3,4] at threshold %s',
  async (type, value, threshold, pass, score) => {
    const result = await grade(type, value, 'small', threshold);
    expect(result.pass).toBe(pass);
    expect(result.score).toBeCloseTo(score);
    expect(result.tokensUsed).toMatchObject({ total: 10, prompt: 4, completion: 6 });
  },
);

it('explains the threshold using raw distance and reports a normalized Euclidean score', async () => {
  const near = await grade('similar:euclidean', 'step', 'small', 1);
  expect(near).toMatchObject({
    pass: true,
    score: 0.5,
    reason: expect.stringMatching(/Distance 1.*less than or equal.*1/),
  });
  const far = await grade('similar:euclidean', 'large', 'small', 4);
  const inverse = await grade('not-similar:euclidean', 'large', 'small', 4);
  const reason = expect.stringMatching(/Distance 5.*greater than.*4/);
  expect(far).toMatchObject({ pass: false, reason });
  expect(far.score).toBeCloseTo(1 / 6);
  expect(inverse).toMatchObject({ pass: true, reason });
  expect(inverse.score).toBeCloseTo(5 / 6);
});

it.each([
  ['opposite', 'small'],
  ['small', 'opposite'],
])('checks any match and its negation against %s then %s (#9737)', async (...references) => {
  const tokensUsed = { total: references[0] === 'small' ? 10 : 20 };
  expect(await grade('similar', references)).toMatchObject({ pass: true, score: 1, tokensUsed });
  expect(await grade('not-similar', references)).toMatchObject({
    pass: false,
    score: 0,
    tokensUsed,
  });
});
it('reports the closest of several misses, including negative scores (#9721)', async () => {
  const refs = ['zero', 'east', 'opposite'];
  const tokensUsed = { total: 30, prompt: 12, completion: 18 };
  expect(await grade('similar', refs)).toMatchObject({ pass: false, score: 0.6, tokensUsed });
  expect(await grade('not-similar', refs)).toMatchObject({
    pass: true,
    score: 0.4,
    tokensUsed,
    reason: 'Similarity 0.60 is less than threshold 0.75',
  });
  expect(await grade('similar:dot', ['opposite'])).toMatchObject({ pass: false, score: -25 });
});
it('looks for a match past a value that cannot be compared', async () => {
  const refs = ['east', 'broken', 'zero'];
  vectors.broken = [];
  try {
    const undecided = {
      pass: false,
      reason: expect.stringContaining('Invalid embedding'),
      metadata: { graderError: true },
    };
    const tokensUsed = { total: 30 };
    expect(await grade('similar', refs)).toMatchObject({ ...undecided, score: 0.6, tokensUsed });
    expect(await grade('not-similar', refs)).toMatchObject({ ...undecided, score: 0, tokensUsed });
    // The dissimilar value scores -2 here.
    const dot = await grade('not-similar:dot', ['east', 'broken'], 'small', 50);
    expect(dot).toMatchObject({ ...undecided, score: 0 });
    // A match decides, wherever it is in the list.
    for (const type of ['similar', 'not-similar'] as const) {
      expect(await grade(type, ['broken'])).toMatchObject({ ...undecided, score: 0 });
      const matched = await grade(type, [...refs, 'large']);
      const pass = type === 'similar';
      expect(matched).toMatchObject({ pass, score: Number(pass), tokensUsed: { total: 40 } });
      expect(matched.reason).toContain('Similarity 1.00');
      expect(matched.metadata?.graderError).toBeUndefined();
    }
  } finally {
    delete vectors.broken;
  }
});
it('rejects missing, empty or invalid references', async () => {
  await expect(grade('similar', {})).rejects.toThrow(/string or array/);
  await expect(grade('similar', [])).rejects.toThrow(/at least one value/);
});

it.each([
  ['cosine', 'huge', 'NaN'],
  ['dot_product', 'huge', 'Infinity'],
  ['dot_product', 'negativeHuge', '-Infinity'],
  ['euclidean', 'small', 'Infinity'],
] as const)(
  'rejects overflow of %s to %s in both directions (#11627)',
  async (metric, output, invalid) => {
    for (const inverse of [false, true]) {
      const result = await matchesSimilarity(
        'huge',
        output,
        0.75,
        inverse,
        { provider: provider() },
        metric,
      );
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: 'Invalid similarity score: ' + invalid,
        metadata: { graderError: true },
        tokensUsed: { total: 10, prompt: 4, completion: 6 },
      });
    }
  },
);

it.each([NaN, Infinity, '0.9', { pass: true, score: 50 }])(
  'rejects an invalid native score %j (#11627)',
  async (similarity) => {
    const native = {
      ...createMockProvider(),
      callSimilarityApi: vi.fn().mockResolvedValue({ similarity }),
    };
    expect(await matchesSimilarity('a', 'b', 0.8, true, { provider: native })).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Invalid similarity score'),
      metadata: { graderError: true },
    });
  },
);

it('selects native cosine and embedding dot products on a hybrid grader', async () => {
  const callSimilarityApi = vi.fn().mockResolvedValue({ similarity: 0.1, tokenUsage });
  const hybrid = { ...provider(), callSimilarityApi };
  const check = (metric: 'cosine' | 'dot_product') =>
    matchesSimilarity('small', 'large', 0.4, false, { provider: hybrid }, metric);
  expect(await check('cosine')).toMatchObject({
    pass: false,
    score: 0.1,
    tokensUsed: {
      ...tokenUsage,
      completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
    },
  });
  expect(await check('dot_product')).toMatchObject({ pass: true, score: 50 });
  expect(callSimilarityApi).toHaveBeenCalledWith('small', 'large');
  const native = { ...createMockProvider(), callSimilarityApi };
  expect(
    await matchesSimilarity('small', 'large', 0.1, false, { provider: native }, 'dot_product'),
  ).toMatchObject({
    pass: false,
    reason: expect.stringContaining('only supports cosine'),
    metadata: { graderError: true },
  });
  expect(callSimilarityApi).toHaveBeenCalledOnce();
});

it('loads a named embedding grader with explicit settings and forwards literal text', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', 'true');
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }));
  vi.stubGlobal('fetch', fetch);
  const grading = {
    provider: {
      id: 'openai:embedding:test-model',
      config: { apiKey: 'fixture-key', passthrough: { dimensions: 2 } },
    },
  };
  const result = await withCacheEnabled(false, () =>
    matchesSimilarity('ref {{x}}', 'out {{y}}', 0.8, false, grading),
  );
  expect(result).toMatchObject({ pass: true, score: 1 });
  const inputs = fetch.mock.calls.map(([url, options]) => {
    expect(String(url)).toMatch(/embeddings$/);
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-key');
    const body = JSON.parse(String(options?.body));
    expect(body).toMatchObject({ model: 'test-model', dimensions: 2 });
    return body.input;
  });
  expect(inputs.sort()).toEqual(['out {{y}}', 'ref {{x}}']);
});

it('keeps returned embedding errors distinct from thrown transport errors', async () => {
  const callEmbeddingApi = vi
    .fn()
    .mockResolvedValueOnce({ embedding: [1], tokenUsage })
    .mockResolvedValueOnce({ error: 'missing vector', tokenUsage });
  const grader = { ...createMockProvider(), callEmbeddingApi };
  const check = () => matchesSimilarity('ref', 'out', 0.5, true, { provider: grader });
  // A grader that could not answer is no verdict on the output.
  expect(await check()).toMatchObject({
    pass: false,
    score: 0,
    reason: 'missing vector',
    tokensUsed: { total: 10 },
    metadata: { graderError: true },
  });
  const error = new Error('provider failed');
  callEmbeddingApi.mockRejectedValue(error);
  await expect(check()).rejects.toBe(error);
});

it.each([
  [{ callSimilarityApi: async () => ({ error: 'rate limited' }) }, 'rate limited'],
  [{ callSimilarityApi: async () => ({}) }, 'Unknown error fetching similarity'],
  [{ callEmbeddingApi: async () => ({}) }, 'Embedding not found'],
])('marks a grader without an answer as no verdict: %#', async (api, reason) => {
  const grader = { ...createMockProvider(), ...api };
  expect(await matchesSimilarity('ref', 'out', 0.5, false, { provider: grader })).toMatchObject({
    pass: false,
    score: 0,
    reason,
    metadata: { graderError: true },
  });
});

it('includes the active target in remote cosine requests and grades other metrics locally', async () => {
  cliState.config = { providers: ['promptfoo://provider/original'], redteam: {} };
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://grading.example/test');
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () =>
      Response.json({ result: { pass: true, score: 0.77, reason: 'remote' } }),
    );
  vi.stubGlobal('fetch', fetch);
  const grade = (metric: 'cosine' | 'dot_product') =>
    withCacheEnabled(false, () =>
      matchesSimilarity('small', 'large', 0.9, true, { provider: provider() }, metric),
    );
  expect(await grade('cosine')).toMatchObject({ pass: true, score: 0.77 });
  cliState.selectedProviderConfigs = ['promptfoo://provider/chosen'];
  expect((await grade('cosine')).reason).toBe('remote');
  expect(await grade('dot_product')).toMatchObject({ pass: false, score: -49 });
  const body = {
    task: 'similar',
    expected: 'small',
    output: 'large',
    threshold: 0.9,
    inverse: true,
  };
  expect(fetch.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)))).toMatchObject([
    { ...body, targetId: 'original' },
    { ...body, targetId: 'chosen' },
  ]);
  fetch.mockResolvedValueOnce(Response.json({ message: 'Not authorized' }, { status: 401 }));
  expect(await grade('cosine')).toMatchObject({
    pass: false,
    reason: expect.stringContaining('Could not perform remote grading'),
    metadata: { graderError: true },
  });
});

it('forwards the original prompt, variables, provider and abort signal to both embedding calls', async () => {
  const originalProvider = createMockProvider();
  const api = vi
    .spyOn(DefaultEmbeddingProvider, 'callEmbeddingApi')
    .mockImplementation(async (input) => ({
      embedding: input === 'ref' ? [0, 1] : [1, 0],
      tokenUsage,
    }));
  const vars = { choice: 'ref' };
  const abortSignal = new AbortController().signal;
  const grade = (value: string | string[]) =>
    withProviderCallExecutionContext({ abortSignal }, () =>
      runAssertion({
        prompt: 'question',
        provider: originalProvider,
        providerResponse: { output: 'answer' },
        assertion: { type: 'similar', value },
        test: { vars },
      }),
    );
  expect(await grade('{{choice}}')).toMatchObject({
    pass: false,
    reason: 'Similarity 0.00 is less than threshold 0.75',
  });
  const ctx = { prompt: { raw: 'question' }, vars, originalProvider };
  expect(api.mock.calls).toMatchObject([
    ['ref', ctx, { abortSignal }],
    ['answer', ctx, { abortSignal }],
  ]);
  expect(await grade(['{{choice}}', 'near'])).toMatchObject({ pass: true, score: 1 });
});

it('keeps cache-bypass context for both local embeddings without cancellation', async () => {
  const api = vi
    .spyOn(DefaultEmbeddingProvider, 'callEmbeddingApi')
    .mockResolvedValue({ embedding: [1], tokenUsage });
  const context = { prompt: { raw: 'question', label: 'fixture' }, vars: {}, bustCache: true };
  await matchesSimilarity('reference', 'answer', 0.5, false, undefined, 'cosine', context);
  expect(api.mock.calls).toMatchObject([
    ['reference', context, undefined],
    ['answer', context, undefined],
  ]);
});

it('rejects empty embeddings instead of passing a zero Euclidean distance', async () => {
  vi.spyOn(DefaultEmbeddingProvider, 'callEmbeddingApi').mockResolvedValue({
    embedding: [],
    tokenUsage: { total: 2, prompt: 2 },
  });

  await expect(
    matchesSimilarity('Expected output', 'Sample output', 0.5, false, undefined, 'euclidean'),
  ).resolves.toMatchObject({
    pass: false,
    score: 0,
    reason: 'Invalid embedding: expected a non-empty vector of finite numbers',
    tokensUsed: { total: 4, prompt: 4 },
    metadata: { graderError: true },
  });
});

it.each([
  { name: 'empty', vector: [] },
  { name: 'mismatched dimensions', vector: [1] },
  { name: 'numeric strings', vector: ['1', '0'] },
  { name: 'null entries', vector: [1, null] },
  { name: 'non-finite entries', vector: [1, Infinity] },
  { name: 'NaN entries', vector: [1, NaN] },
  { name: 'sparse entries', vector: new Array(2) },
  { name: 'array-like object', vector: { 0: 1, 1: 0, length: 2 } },
])('rejects $name for either embedding and either assertion polarity', async ({ vector }) => {
  for (const invalidInput of ['Expected output', 'Sample output']) {
    vi.spyOn(DefaultEmbeddingProvider, 'callEmbeddingApi').mockImplementation(async (text) => ({
      // Exercise malformed data returned by a custom provider or HTTP endpoint.
      embedding: (text === invalidInput ? vector : [1, 0]) as number[],
      tokenUsage: { total: 2, prompt: 2 },
    }));
    for (const metric of ['cosine', 'dot_product', 'euclidean'] as const) {
      for (const inverse of [false, true]) {
        await expect(
          matchesSimilarity('Expected output', 'Sample output', 0.5, inverse, undefined, metric),
        ).resolves.toMatchObject({
          pass: false,
          score: 0,
          reason: 'Invalid embedding: expected a non-empty vector of finite numbers',
          tokensUsed: { total: 4, prompt: 4 },
        });
      }
    }
  }
});

it('passes caller cancellation to native similarity graders', async () => {
  const controller = new AbortController();
  const callSimilarityApi = vi.fn().mockResolvedValue({ similarity: 0.9 });
  const provider = Object.assign(createMockProvider({ id: 'native-similarity' }), {
    callSimilarityApi,
  });
  await withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
    matchesSimilarity('expected', 'output', 0.8, false, { provider }),
  );
  expect(callSimilarityApi).toHaveBeenCalledWith('expected', 'output', {
    abortSignal: controller.signal,
  });
});
