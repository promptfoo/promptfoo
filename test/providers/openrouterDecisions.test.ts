import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { OpenRouterDecisionsProvider } from '../../src/providers/openrouter';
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
  beforeEach(() => reply());

  afterEach(() => {
    mockFetch.mockReset();
  });

  it('posts native state and named questions, and retains actual usage and charges', async () => {
    const signal = new AbortController().signal;
    const result = await provider().callApi(
      'A {{literal}} ticket',
      {
        prompt: { raw: '', label: 'prompt', config: { provider: 'openai:grader' } },
        vars: {},
      },
      { abortSignal: signal },
    );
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
    const [url, request] = mockFetch.mock.calls[0];
    expect(url).toBe('https://us.openrouter.ai/api/v1/decisions');
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer scoped-key');
  });

  it('does not send the default key to a proxy configured without auth', async () => {
    const target = new OpenRouterDecisionsProvider(model, {
      config: { questions, apiBaseUrl: 'http://localhost/v1', apiKeyRequired: false },
      env: { OPENROUTER_API_KEY: 'private' },
    });
    await target.callApi('ticket');
    expect(new Headers(mockFetch.mock.lastCall![1]?.headers).has('Authorization')).toBe(false);
  });

  it('can extract a date from an asset alone using the test reference date', async () => {
    const assets = { invoice: { format: 'pdf', data_base64: 'dGVzdA==' } };
    const questions = { due: { type: 'extract_date' } };
    const answers = { due: { type: 'extract_date', value: '2026-12-31' } };
    reply({ answers });
    const target = provider({ assets, questions, reference_date: '{{today}}' });
    const result = await target.callApi('', {
      prompt: { raw: '', label: 'invoice' },
      vars: { today: '2026-12-01' },
    });
    expect(body()).toEqual({ model, state: '', questions, assets, reference_date: '2026-12-01' });
    expect(result.output).toEqual(answers);
  });

  it('does not mistake BYOK charges for total cost and respects explicit rates', async () => {
    reply({ usage: { ...usage, is_byok: true } });
    expect((await provider().callApi('ticket')).cost).toBeUndefined();
    expect((await provider({ inputCost: 0.01, outputCost: 0 }).callApi('ticket')).cost).toBe(0.2);
  });

  it('grades the output, ignoring direct state and questions, and normalizes scores', async () => {
    reply({ answers: { grade: { type: 'noul', noul: 0.5 } } });
    const binary = await provider({
      state: 'ignored',
      assets: {},
      reference_date: '{{today}}',
    }).callApi('', grading);
    expect(binary.output).toMatchObject({ pass: true, score: 0.5 });
    expect(body()).toEqual({
      model,
      state: grading.vars.output,
      questions: { grade: { type: 'noul', instructions: 'Polite?' } },
    });
    const levels = ['No', 'Somewhat', 'Yes'];
    reply({ answers: { grade: { type: 'score', score: 1.5, legend: { ...levels } } } });
    const ordered = await provider({ levels, threshold: 0.8 }).callApi('', grading);
    expect(ordered.output).toMatchObject({ pass: false, score: 0.75 });
    expect(body().questions.grade.criteria).toEqual(levels);
  });

  it('returns classifier probabilities and fails closed when only a choice is returned', async () => {
    const choice = { type: 'choice', choice: 'support' };
    const probabilities = { support: 0.8, billing: 0.2 };
    const target = provider(classifier);
    reply({ answers: { classification: { ...choice, probabilities } } });
    expect((await target.callClassificationApi('Outage')).classification).toEqual(probabilities);
    expect(body().questions.classification.criteria).toEqual({
      support: 'Technical',
      billing: 'billing',
    });
    reply({ answers: { classification: choice } });
    expect((await target.callClassificationApi('Outage')).error).toMatch(/probabilities/);
    reply({ answers: { classification: { type: 'refusal' } } });
    expect(await target.callClassificationApi('Outage')).toMatchObject({
      cost: 0.02,
      error: expect.stringContaining('refused'),
    });
  });

  it('keeps partial refusals for direct calls and never grades a refusal as a pass', async () => {
    const partial = { ...answers, other: { type: 'refusal' } };
    reply({ answers: partial });
    const direct = await provider({ questions: { ...questions, other: questions.urgent } }).callApi(
      'ticket',
    );
    expect(direct.output).toEqual(partial);
    expect(direct.isRefusal).toBeUndefined();
    reply({ answers: { grade: { type: 'refusal' } } });
    expect(await provider().callApi('', grading)).toMatchObject({
      cost: 0.02,
      isRefusal: true,
      error: expect.stringContaining('refused'),
    });
  });

  it.each([
    [{ questions: {} }, undefined, /questions/],
    [{ apiKey: undefined, apiKeyEnvar: 'MISSING_DECISIONS_TEST_KEY' }, undefined, /API key/],
    [{ levels: ['good'] }, grading, /levels/],
    [{ levels: [' ', 'good'] }, grading, /levels/],
    [{ threshold: -1 }, grading, /threshold/],
    [{}, { ...grading, prompt: { label: 'agent-rubric', raw: '' } }, /supports llm-rubric/],
    [{}, { ...grading, vars: { output: 'Blue', rubric: ' ' } }, /assertion value/],
    [{}, { ...grading, hasGradingMedia: true }, /text output only/],
  ] as const)(
    'rejects invalid requests before transport (%s, %s)',
    async (config, context, message) => {
      expect((await provider(config).callApi('ticket', context)).error).toMatch(message);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('omits user-defined keys from validation errors', async () => {
    const questions = { 'private-id': { type: 'invalid' } };
    const { error } = await provider({ questions }).callApi('ticket');
    expect(error).toContain('questions');
    expect(error).not.toContain('private-id');
  });

  it.each([{ labels: ['a', 'a'] }, { instructions: ' ' }])(
    'rejects invalid classifier config',
    async (invalid) => {
      const target = provider({ ...classifier, ...invalid });
      expect((await target.callClassificationApi('ticket')).error).toMatch(/distinct labels/);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { truncated: true },
    { answers: {} },
    { usage: { input_tokens: -1, output_tokens: 0 } },
    { usage: { ...usage, input_tokens: 4 } },
    { usage: { ...usage, output_tokens: Number.MAX_SAFE_INTEGER } },
  ])('rejects incomplete responses %j', async (data) => {
    reply(data);
    const result = await provider().callApi('ticket');
    expect(result.error).toBeTruthy();
    expect(result.output).toBeUndefined();
  });

  it('retains billed usage even when the answers field is missing', async () => {
    mockFetch.mockResolvedValueOnce({ ...ok, data: { model, usage } });
    expect(await provider().callApi('ticket')).toMatchObject({
      cost: 0.02,
      error: expect.stringContaining('answers'),
    });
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
    expect(saved).not.toMatch(/header-secret|test-secret/);
    mockFetch.mockRejectedValueOnce(new Error('test-secret'));
    expect((await provider().callApi('ticket')).error).not.toContain('test-secret');
  });

  it('forwards backoff and successful response headers to the scheduler', async () => {
    const onResponseHeaders = vi.fn();
    await provider().callApi('ticket', undefined, { onResponseHeaders });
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
