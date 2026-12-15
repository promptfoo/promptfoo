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

it.each([0.4, 0.75, 0.8])(
  'negates Pi scores against the inclusive threshold (%s)',
  async (score) => {
    onTestFinished(mockProcessEnv({ WITHPI_API_KEY: 'fixture-key' }));
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ total_score: score, question_scores: { accuracy: score } }),
        ),
    );
    const result = await withCacheEnabled(false, () =>
      runAssertion({
        prompt: 'Capital?',
        providerResponse: { output: 'Paris' },
        test: {},
        assertion: { type: 'not-pi', value: 'Correct?', threshold: 0.75 },
      }),
    );
    expect(result).toMatchObject({
      pass: score < 0.75,
      score: 1 - score,
      namedScores: { accuracy: score },
    });
  },
);

it.each([
  [401, 0.8],
  [200, null],
  [200, '0.8'],
] as const)(
  'rejects a Pi error or invalid score before negation (%s, %j)',
  async (status, score) => {
    onTestFinished(mockProcessEnv({ WITHPI_API_KEY: 'fixture-key', OPENAI_API_KEY: 'other-key' }));
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ total_score: score }, { status }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      withCacheEnabled(false, () =>
        runAssertion({
          prompt: 'Capital?',
          providerResponse: { output: 'Paris' },
          test: {},
          assertion: { type: 'not-pi', value: 'Correct?' },
        }),
      ),
    ).rejects.toThrow();
    const [url, request] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://api.withpi.ai/v1/scoring_system/score');
    expect(new Headers(request?.headers).get('x-api-key')).toBe('fixture-key');
  },
);
