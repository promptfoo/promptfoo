import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { OpenRouterDecisionsProvider } from '../../src/providers/openrouterDecisions';
import { HttpRateLimitError } from '../../src/util/fetch/errors';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cache')>()),
  fetchWithCache: vi.fn(),
}));

const model = 'typesafe/jev-1.16';
const mockFetch = vi.mocked(fetchWithCache);
const questions = { urgent: { type: 'noul' as const, instructions: 'Is this urgent?' } };
const answers = { urgent: { type: 'noul', noul: 0.85 } };
const usage = {
  input_tokens: 20,
  output_tokens: 3,
  cost: 0.02,
  input_tokens_details: { cached_tokens: 5 },
};
const ok = { status: 200, statusText: 'OK', cached: false };
const grading = {
  prompt: { raw: '', label: 'llm-rubric' },
  vars: { output: 'Please fix {{secret}}', rubric: 'Polite?' },
  isGrading: true,
};
const classifier = {
  instructions: 'Choose a team',
  labels: { support: 'Technical', billing: null },
};

function provider(config: Record<string, unknown> = {}) {
  return new OpenRouterDecisionsProvider(model, {
    config: { apiKey: 'test-secret', questions, ...config },
  });
}
function reply(data: Record<string, unknown> = {}) {
  mockFetch.mockResolvedValue({ ...ok, data: { model, usage, answers, ...data } });
}
function body() {
  return JSON.parse(mockFetch.mock.lastCall![1]!.body as string);
}

describe('OpenRouter Decisions', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    reply();
  });

  afterEach(() => {
    mockFetch.mockReset();
  });

  it('posts native state and named questions, and retains actual usage and charges', async () => {
    const signal = new AbortController().signal;
    const result = await provider().callApi('A {{literal}} ticket', undefined, {
      abortSignal: signal,
    });
    const [url, request, , , bust] = mockFetch.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/decisions');
    expect(request).toMatchObject({ method: 'POST', redirect: 'error', signal });
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer test-secret');
    expect(bust).toBe(true);
    expect(body()).toEqual({ model, state: 'A {{literal}} ticket', questions });
    expect(result).toMatchObject({
      output: answers,
      cost: 0.02,
      metadata: { openrouter: { accountCharge: 0.02 } },
      tokenUsage: {
        prompt: 20,
        completion: 3,
        completionDetails: { cacheReadInputTokens: 5 },
        total: 23,
        numRequests: 1,
      },
    });
  });

  it('renders request templates without allowing prompts to redirect credentials', async () => {
    const target = new OpenRouterDecisionsProvider(model, {
      config: {
        apiBaseUrl: 'https://us.openrouter.ai/api/v1/',
        state: { body: '{{prompt}}' },
        provider: { order: ['TypeSafe'] },
      },
      env: { OPENROUTER_API_KEY: 'scoped-key' },
    });
    await target.callApi('Hi', {
      prompt: {
        raw: '',
        label: 'llm-rubric',
        config: {
          questions: { urgent: { type: 'noul', instructions: '{{question}}' } },
          apiBaseUrl: 'https://example.com',
          provider: { id: 'openai:grader', config: { apiKey: 'private-grader-key' } },
          trace: { metadata: { secret: 'private' } },
        },
      },
      vars: { question: 'Is this urgent?' },
    });
    expect(body()).toEqual({
      model,
      state: { body: 'Hi' },
      questions,
      provider: { order: ['TypeSafe'] },
    });
    expect(mockFetch.mock.calls[0][0]).toBe('https://us.openrouter.ai/api/v1/decisions');
    expect(new Headers(mockFetch.mock.calls[0][1]?.headers).get('Authorization')).toBe(
      'Bearer scoped-key',
    );
  });

  it('does not forward a test-level grader ID when no OpenRouter routing is configured', async () => {
    const result = await provider().callApi('ticket', {
      prompt: { raw: '', label: 'prompt', config: { provider: 'openai:grader' } },
      vars: {},
    });
    expect(result.output).toEqual(answers);
    expect(body()).not.toHaveProperty('provider');
  });

  it('does not mistake BYOK charges for total cost and respects explicit rates', async () => {
    reply({ usage: { ...usage, is_byok: true } });
    expect((await provider().callApi('ticket')).cost).toBeUndefined();
    expect((await provider({ inputCost: 0.01, outputCost: 0 }).callApi('ticket')).cost).toBe(0.2);
  });

  it('grades the output, ignoring direct state and questions, and normalizes scores', async () => {
    reply({ answers: { grade: { type: 'noul', noul: 0.5 } } });
    expect((await provider({ state: 'ignored' }).callApi('', grading)).output).toMatchObject({
      pass: true,
      score: 0.5,
    });
    expect(body()).toEqual({
      model,
      state: grading.vars.output,
      questions: { grade: { type: 'noul', instructions: 'Polite?' } },
    });
    const levels = ['No', 'Somewhat', 'Yes'];
    reply({
      answers: {
        grade: { type: 'score', score: 1.5, legend: { 0: 'No', 1: 'Somewhat', 2: 'Yes' } },
      },
    });
    expect((await provider({ levels, threshold: 0.8 }).callApi('', grading)).output).toMatchObject({
      pass: false,
      score: 0.75,
    });
    expect(body().questions.grade.criteria).toEqual(levels);
  });

  it('returns classifier probabilities and fails closed when only a choice is returned', async () => {
    const choice = { type: 'choice', choice: 'support' };
    const probabilities = { support: 0.8, billing: 0.2 };
    reply({ answers: { classification: { ...choice, probabilities } } });
    expect((await provider(classifier).callClassificationApi('Outage')).classification).toEqual(
      probabilities,
    );
    expect(body().questions.classification.criteria).toEqual({
      support: 'Technical',
      billing: 'billing',
    });
    reply({ answers: { classification: choice } });
    expect((await provider(classifier).callClassificationApi('Outage')).error).toMatch(
      /probabilities/,
    );
  });

  it('keeps partial refusals for direct calls and never grades a refusal as a pass', async () => {
    const partial = { ...answers, other: { type: 'refusal' } };
    reply({ answers: partial });
    const direct = await provider({ questions: { ...questions, other: questions.urgent } }).callApi(
      'ticket',
    );
    expect(direct.output).toEqual(partial);
    expect(direct.isRefusal).toBeUndefined();
    reply({ answers: { urgent: { type: 'refusal' } } });
    expect(await provider().callApi('ticket')).toMatchObject({
      isRefusal: true,
      output: { urgent: { type: 'refusal' } },
    });
    reply({ answers: { grade: { type: 'refusal' } } });
    expect(await provider().callApi('', grading)).toMatchObject({
      cost: 0.02,
      error: expect.stringContaining('refused'),
    });
  });

  it('rejects invalid configuration before sending a request', async () => {
    expect((await provider({ questions: {} }).callApi('ticket')).error).toBeTruthy();
    expect((await provider({ levels: ['good'] }).callApi('', grading)).error).toBeTruthy();
    expect((await provider({ threshold: -1 }).callApi('', grading)).error).toBeTruthy();
    expect(
      (await provider().callApi('', { ...grading, prompt: { label: 'agent-rubric', raw: '' } }))
        .error,
    ).toBeTruthy();
    expect(
      (await provider({ ...classifier, labels: ['a', 'a'] }).callClassificationApi('ticket')).error,
    ).toBeTruthy();
    expect(
      (
        await provider({ apiKey: undefined, apiKeyEnvar: 'MISSING_DECISIONS_TEST_KEY' }).callApi(
          'ticket',
        )
      ).error,
    ).toContain('API key');
    const missingRubric = await provider().callApi('custom rubricPrompt', {
      ...grading,
      vars: { output: 'Blue', rubric: ' ' },
    });
    expect(missingRubric.error).toContain('assertion value');
    const audio = await provider().callApi('[Audio output]', { ...grading, hasGradingMedia: true });
    expect(audio.error).toContain('text output only');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    { truncated: true },
    { answers: {} },
    { usage: { input_tokens: -1, output_tokens: 0 } },
  ])('rejects incomplete responses %j', async (data) => {
    reply(data);
    const result = await provider().callApi('ticket');
    expect(result.error).toBeTruthy();
    expect(result.output).toBeUndefined();
  });

  it('does not expose credentials in API or transport diagnostics', async () => {
    mockFetch.mockResolvedValueOnce({
      ...ok,
      status: 401,
      data: { error: { message: 'Invalid test-secret' } },
    });
    const result = await provider().callApi('ticket');
    expect(result.error).toContain('401');
    expect(JSON.stringify(result)).not.toContain('test-secret');
    const saved = JSON.stringify(provider({ headers: { Authorization: 'Bearer header-secret' } }));
    expect(saved).not.toContain('header-secret');
    expect(saved).not.toContain('test-secret');
    mockFetch.mockRejectedValueOnce(new Error('test-secret'));
    expect((await provider().callApi('ticket')).error).not.toContain('test-secret');
  });

  it('forwards backoff and successful response headers to the scheduler', async () => {
    const onResponseHeaders = vi.fn();
    const target = provider();
    expect(target.id()).toBe(`openrouter:decisions:${model}`);
    await target.callApi('ticket', undefined, { onResponseHeaders });
    const [, , , , , , onResponse, onBackoff] = mockFetch.mock.lastCall!;
    const observation = { headers: { 'retry-after': '1' }, status: 429, resetAt: 1234 };
    const headers = { 'x-ratelimit-remaining': '10' };
    onBackoff?.(observation);
    onResponse?.({ ...ok, headers, data: { model, answers, usage } });
    expect(onResponseHeaders.mock.calls).toEqual([[observation.headers, observation], [headers]]);
  });

  it('preserves retry timing and rate limit metadata', async () => {
    mockFetch.mockRejectedValueOnce(
      new HttpRateLimitError({ status: 429, statusText: 'Too Many Requests', retryAfterMs: 1000 }),
    );
    expect((await provider().callApi('ticket')).metadata).toMatchObject({
      rateLimitKind: 'rate_limit',
      http: { status: 429, headers: { 'retry-after-ms': '1000' } },
    });
  });

  it('propagates cancellation before and during transport', async () => {
    const controller = new AbortController();
    const options = { abortSignal: controller.signal };
    mockFetch.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('aborted');
    });
    await expect(provider().callApi('ticket', undefined, options)).rejects.toThrow();
    await expect(provider(classifier).callClassificationApi('ticket', options)).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
