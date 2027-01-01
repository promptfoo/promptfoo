import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { withCacheEnabled } from '../../src/cache';
import { mockProcessEnv } from '../util/utils';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('rejects an invalid Pi question or missing prompt', async () => {
  const response = { test: {}, providerResponse: { output: 'Paris' } };
  await expect(
    runAssertion({ ...response, prompt: 'Capital?', assertion: { type: 'pi', value: {} } }),
  ).rejects.toThrow('"pi" assertion type must have a string value');
  await expect(
    runAssertion({ ...response, assertion: { type: 'pi', value: 'Correct?' } }),
  ).rejects.toThrow('"pi" assertion must have a prompt that is a string');
});

it('sends the rendered Pi question and applies the configured threshold to its grade', async () => {
  onTestFinished(mockProcessEnv({ WITHPI_API_KEY: 'fixture-key' }));
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json({ total_score: 0.6, question_scores: { accuracy: 0.4 } }));
  vi.stubGlobal('fetch', fetch);
  const assertion = { type: 'pi', value: 'Does it mention {{city}}?', threshold: 0.75 } as const;
  const result = await withCacheEnabled(false, () =>
    runAssertion({
      prompt: 'Capital of France?',
      providerResponse: { output: 'Paris' },
      assertion,
      test: { vars: { city: 'Paris' } },
    }),
  );

  const [url, request] = fetch.mock.calls[0];
  expect(String(url)).toBe('https://api.withpi.ai/v1/scoring_system/score');
  expect(request?.method).toBe('POST');
  expect(new Headers(request?.headers).get('x-api-key')).toBe('fixture-key');
  expect(JSON.parse(String(request?.body))).toEqual({
    llm_input: 'Capital of France?',
    llm_output: 'Paris',
    scoring_spec: [{ question: 'Does it mention Paris?' }],
  });
  expect(result).toMatchObject({
    pass: false,
    score: 0.6,
    namedScores: { accuracy: 0.4 },
    assertion,
  });
});

async function gradePi(type: 'pi' | 'not-pi', threshold?: number) {
  return withCacheEnabled(false, () =>
    runAssertion({
      prompt: 'Capital?',
      providerResponse: { output: 'Paris' },
      test: {},
      assertion: { type, value: 'Correct?', threshold },
    }),
  );
}

it.each([
  [0.8, undefined, true],
  [0.2, undefined, false],
  [0.8, 0.9, false],
  [0.75, 0.75, true],
] as const)('inverts Pi score %s at threshold %s', async (score, threshold, pass) => {
  onTestFinished(mockProcessEnv({ WITHPI_API_KEY: 'fixture-key' }));
  const namedScores = { accuracy: score };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ total_score: score, question_scores: namedScores })),
  );
  expect(await gradePi('pi', threshold)).toMatchObject({ pass, score, namedScores });
  expect(await gradePi('not-pi', threshold)).toMatchObject({
    pass: !pass,
    score: 1 - score,
    namedScores,
    assertion: { type: 'not-pi' },
  });
});

it.each([
  [401, { total_score: 0.8 }, 'status 401'],
  [200, { total_score: null }, 'numeric total_score'],
  [200, { total_score: '0.8' }, 'numeric total_score'],
  [200, { total_score: 0.8, question_scores: { accuracy: 'bad' } }, 'invalid question_scores'],
] as const)('rejects a Pi error before negation (%s, %j)', async (status, body, message) => {
  onTestFinished(mockProcessEnv({ WITHPI_API_KEY: 'fixture-key', OPENAI_API_KEY: 'other-key' }));
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(body, { status }));
  vi.stubGlobal('fetch', fetch);
  await expect(gradePi('not-pi')).rejects.toThrow(message);
  const [url, request] = fetch.mock.calls[0];
  expect(String(url)).toBe('https://api.withpi.ai/v1/scoring_system/score');
  expect(new Headers(request?.headers).get('x-api-key')).toBe('fixture-key');
});

it('preserves transport errors under negation', async () => {
  onTestFinished(mockProcessEnv({ WITHPI_API_KEY: 'fixture-key' }));
  const abort = new DOMException('Request canceled', 'AbortError');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort));
  await expect(gradePi('not-pi')).rejects.toThrow('Request canceled');
});
