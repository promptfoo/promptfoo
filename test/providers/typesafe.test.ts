import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { matchesClassification } from '../../src/matchers/classification';
import { matchesLlmRubric, matchesTrajectoryGoalSuccess } from '../../src/matchers/llmGrading';
import { TypeSafeProvider } from '../../src/providers/typesafe';
import { isProviderResponseRateLimited } from '../../src/scheduler/types';
import { HttpRateLimitError } from '../../src/util/fetch/errors';
import { fetchWithRetries } from '../../src/util/fetch/index';

import type { TypeSafeConfig } from '../../src/providers/typesafe';
import type { CallApiContextParams, ProviderResponse } from '../../src/types/providers';

vi.mock('../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/fetch/index')>()),
  fetchWithRetries: vi.fn(),
}));

const send = vi.mocked(fetchWithRetries);
const usage = { input_tokens: 1_000, output_tokens: 20 };
const version = 'jev-1.13.0';
const responseMeta = { model: version, requestId: 'req_123' };
const levels = ['Calm', 'Frustrated', 'Very angry'];
const prompt = { raw: 'rendered grading prompt', label: 'llm-rubric' };
const rubric = { prompt, vars: { rubric: 'Is polite', output: 'Thanks!' } };
const questions = {
  urgent: { type: 'noul', instructions: 'Urgent?' },
  team: {
    type: 'choice',
    instructions: 'Which team?',
    criteria: { billing: null, technical: null, sales: null },
  },
} satisfies TypeSafeConfig['questions'];
const classifier = { instructions: 'Which team?', labels: ['billing', 'technical', 'sales'] };
const probabilities = { billing: 0.88, technical: 0.11, sales: 0 };
const choice = { type: 'choice', choice: 'billing', confidence: 0.81, probabilities };
const noul = (value: number) => ({ type: 'noul', noul: value });
const score = (value: number) => ({ type: 'score', score: value });

function reply(body: unknown, init: ResponseInit = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  send.mockResolvedValueOnce(
    new Response(text, { headers: { 'x-typesafe-request-id': 'req_123' }, ...init }),
  );
  return text;
}

function answer(grade: object) {
  reply({ model: version, answers: { grade }, usage });
}

function createProvider(config: TypeSafeConfig = {}) {
  return new TypeSafeProvider('jev-latest', { config: { apiKey: 'test-key', ...config } });
}

function grade(config?: TypeSafeConfig) {
  return createProvider(config).callApi('rendered', rubric);
}

function lastBody() {
  return JSON.parse(send.mock.calls.at(-1)![1]?.body as string);
}

beforeEach(() => {
  vi.stubEnv('TYPESAFE_API_KEY', undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  send.mockReset();
  await clearCache();
});

describe('TypeSafe authentication', () => {
  it('uses the configured key before overrides and process credentials', async () => {
    vi.stubEnv('TYPESAFE_API_KEY', 'process-key');
    const env = { TYPESAFE_API_KEY: 'override-key' };
    const provider = new TypeSafeProvider('jev-latest', {
      id: 'custom',
      env,
      config: { apiKey: 'config-key', apiBaseUrl: 'http://localhost:8080' },
    });
    expect(provider.id()).toBe('custom');
    expect(new TypeSafeProvider('jev-latest').getApiKey()).toBe('process-key');
    expect(new TypeSafeProvider('jev-latest', { env }).getApiKey()).toBe('override-key');
    answer(noul(0.9));
    await provider.callApi('rendered', rubric);
    expect(send.mock.calls[0][0]).toBe('http://localhost:8080/v1/systemone');
    expect(send.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer config-key' },
    });
  });

  it('requires a credential before dispatch', async () => {
    const provider = new TypeSafeProvider('jev-latest');
    expect(provider.id()).toBe('typesafe:jev-latest');
    expect((await provider.callApi('rendered', rubric)).error).toContain('TYPESAFE_API_KEY');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('llm-rubric', () => {
  it('sends the rubric and graded output to Jev and reports the verdict and answering model', async () => {
    answer(noul(0.12));
    const result = await matchesLlmRubric('Speaks like a pirate', 'Good morning, sir.', {
      provider: createProvider(),
    });
    expect(send.mock.calls[0][0]).toBe('https://api.typesafe.ai/v1/systemone');
    expect(lastBody()).toEqual({
      model: 'jev-latest',
      state: 'Good morning, sir.',
      questions: { grade: { type: 'noul', instructions: 'Speaks like a pirate' } },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0.12,
      reason: 'Jev Noul probability 0.12 < threshold 0.5',
      tokensUsed: { total: 1_020, prompt: 1_000, completion: 20 },
      metadata: { typesafe: { ...responseMeta, answer: noul(0.12) } },
    });
  });

  it('reports usage without a public price on private endpoints', async () => {
    reply({ model: 'jev-1.16.0', answers: { grade: noul(0.9) }, usage });
    const result = await grade({ apiBaseUrl: 'http://localhost:8080' });
    expect(result.tokenUsage?.prompt).toBe(1_000);
    expect(result.cost).toBeUndefined();
  });

  it('reports live costs, replays cached tokens and keeps bypasses out of cache', async () => {
    const provider = createProvider({ threshold: 0.7 });
    const call = (flags?: Pick<CallApiContextParams, 'bustCache' | 'debug'>) =>
      provider.callApi('rendered', { ...rubric, ...flags });
    answer(noul(0.7));
    const live = await call();
    expect(live).toEqual({
      output: { pass: true, score: 0.7, reason: 'Jev Noul probability 0.7 >= threshold 0.7' },
      cost: expect.closeTo(0.000042, 12),
      cached: false,
      latencyMs: expect.any(Number),
      tokenUsage: { total: 1_020, prompt: 1_000, completion: 20, numRequests: 1 },
      metadata: { typesafe: { ...responseMeta, answer: noul(0.7) } },
    });
    answer(noul(0.6));
    expect((await call({ bustCache: true })).output).toEqual({
      pass: false,
      score: 0.6,
      reason: 'Jev Noul probability 0.6 < threshold 0.7',
    });
    answer(noul(0.2));
    expect((await call({ debug: true })).output).toMatchObject({ score: 0.2 });
    expect(await call({ debug: true, bustCache: false })).toEqual({
      ...live,
      cached: true,
      tokenUsage: { ...live.tokenUsage, cached: 1_020, numRequests: 0, incurredTokenUsage: {} },
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['jev-1.14.0', '2026-12-31T23:59:59Z', 0.042],
    ['jev-1.16.0', '2026-12-31T23:59:59Z', 0.021],
    ['jev-1.16.0', '2027-01-01T00:00:00Z', 0.042],
  ] as const)('prices the returned %s on %s', async (model, date, rate) => {
    reply({ model, answers: { grade: noul(0.9) }, usage }, { headers: { date } });
    const result = await grade({ apiBaseUrl: 'https://api.us.typesafe.ai/' });
    expect(result.cost).toBeCloseTo((rate * 1.1) / 1000, 12);
  });

  it('opts into image questions without attaching the assets to rubric calls', async () => {
    const assets = { photo: { type: 'image', format: 'jpg', data_base64: 'AQID' } } as const;
    const questions = { mug: { type: 'box', instructions: 'Find the mug' } } as const;
    expect((await createProvider({ questions }).callApi('photo')).error).toContain('assets');
    const malformed = { photo: { ...assets.photo, data_base64: 'data:image/png;base64,AQID' } };
    expect(
      (await createProvider({ questions, assets: malformed }).callApi('photo')).error,
    ).toContain('raw base64');
    const configured = { photo: { ...assets.photo, token: 'private' } };
    const provider = createProvider({ questions, assets: configured });
    const mug = { type: 'box', box: { left: 0.1, right: 0.3, top: 0.2, bottom: 0.5 } };
    reply({ model: 'jev-1.14.0', answers: { mug } });
    expect((await provider.callApi('photo')).output).toEqual({ mug });
    expect(lastBody()).toMatchObject({ questions, state: 'photo' });
    expect(lastBody().assets).toEqual(assets);
    expect(send.mock.calls[0][1]).toMatchObject({
      redirect: 'manual',
      headers: { 'TypeSafe-Danger-Zone-Images': 'true' },
    });

    answer(noul(0.8));
    await provider.callApi('rendered', rubric);
    expect(send.mock.calls[1][1]?.redirect).toBe('manual');
    expect(lastBody()).not.toHaveProperty('assets');
    expect(send.mock.calls[1][1]?.headers).not.toHaveProperty('TypeSafe-Danger-Zone-Images');
  });

  it.each([
    ['jev-9.0.0', usage, 1000],
    ['jev-1.16.0', undefined, undefined],
    ['jev-1.16.0', { input_tokens: -1 }, undefined],
  ] as const)(
    'leaves unknown rates or invalid counts unpriced for %s',
    async (model, counts, prompt) => {
      reply({ model, answers: { grade: noul(0.9) }, usage: counts });
      const result = await grade();
      expect(result.cost).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt, numRequests: 1 });
    },
  );

  it('normalizes Score answers against the ordered levels and names the nearest level', async () => {
    answer(score(1.43));
    const result = await grade({ levels });
    expect(lastBody().questions).toEqual({
      grade: { type: 'score', instructions: 'Is polite', criteria: levels },
    });
    expect(result.output).toEqual({
      pass: true,
      score: 0.715,
      reason:
        'Jev Score 1.43 on levels 0–2 (0.715 normalized) >= threshold 0.5; nearest level: "Frustrated"',
    });
  });

  it('sends numeric levels as text and rounds the score before comparing to the threshold', async () => {
    answer(score(0.3));
    const result = await grade({ levels: [1, 2, 3, 4] as unknown as string[], threshold: 0.1 });
    expect(lastBody().questions.grade.criteria).toEqual(['1', '2', '3', '4']);
    expect(result.output).toMatchObject({ pass: true, score: 0.1 });
  });

  it('requires at least two levels', async () => {
    expect((await grade({ levels: ['Only'] })).error).toContain('at least two Score levels');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['', '0.7', 75, -0.1, Number.NaN])(
    'rejects invalid threshold %j before dispatch',
    async (threshold) => {
      expect((await grade({ threshold: threshold as number })).error).toContain(
        '`threshold` must be a number from 0 to 1',
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('uses the default threshold for a blank YAML value', async () => {
    answer(noul(0.04));
    expect((await grade({ threshold: null as unknown as number })).output).toMatchObject({
      pass: false,
      score: 0.04,
    });
  });

  it.each([
    [undefined, 0.3, false],
    [0.3, 0.5, false],
    [0.3, 0.3, true],
    [0.3, undefined, true],
  ] as const)(
    'requires provider threshold %s and assertion threshold %s',
    async (threshold, assertionThreshold, pass) => {
      answer(noul(0.4));
      const result = await matchesLlmRubric(
        'Is polite',
        'Thanks!',
        { provider: createProvider({ threshold }) },
        undefined,
        { type: 'llm-rubric', value: 'Is polite', threshold: assertionThreshold },
      );
      expect(result).toMatchObject({ pass, score: 0.4 });
    },
  );

  it.each([
    [{ order: 'A-104' }, { order: 'A-104' }],
    [
      ['Hi', 'Refund please'],
      ['Hi', 'Refund please'],
    ],
    ['{"order":"A-104"}', { order: 'A-104' }],
    [42, '42'],
    [false, 'false'],
    [null, 'null'],
    ['', ''],
  ])('sends %j as a supported state', async (output, state) => {
    answer(noul(0.9));
    const vars = { rubric: 'Is valid', output } as CallApiContextParams['vars'];
    await createProvider().callApi('rendered', { prompt, vars });
    expect(lastBody().state).toEqual(state);
  });
});

describe('llm-rubric media', () => {
  const imageUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfN0AAAAASUVORK5CYII=';
  const customTextPrompt = JSON.stringify([{ role: 'user', content: [{ text: 'Describe' }] }]);

  it.each<NonNullable<ProviderResponse['audio']>>([
    { data: 'YXVkaW8=', format: 'wav' },
    { data: 'YXVkaW8=', format: 'wav', transcript: 'A polite greeting' },
    {
      blobRef: {
        uri: `promptfoo://blob/${'a'.repeat(64)}`,
        hash: 'a'.repeat(64),
        mimeType: 'audio/wav',
        sizeBytes: 5,
        provider: 'filesystem',
      },
    },
  ])('rejects audio evidence through the rubric matcher %#', async (audio) => {
    answer(noul(0.99));
    const output = audio.data ?? '[Audio output]';

    const result = await matchesLlmRubric(
      'The speaker sounds calm',
      output,
      { provider: createProvider() },
      {},
      undefined,
      { providerResponse: { output, audio } },
    );

    expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
    expect(result.reason).toContain('supports text output only');
    expect(send).not.toHaveBeenCalled();
  });

  it('grades transcript-only text when no audio evidence is selected', async () => {
    answer(noul(0.9));

    const result = await matchesLlmRubric(
      'The transcript contains a greeting',
      'Hello',
      { provider: createProvider() },
      {},
      undefined,
      { providerResponse: { audio: { transcript: 'Hello' } } },
    );

    expect(result).toMatchObject({ pass: true, score: 0.9 });
    expect(lastBody().state).toBe('Hello');
  });

  it('does not reuse media evidence when grading selected text', async () => {
    answer(noul(0.9));

    const result = await matchesLlmRubric(
      'Is polite',
      'Thanks!',
      { provider: createProvider() },
      {},
      undefined,
      undefined,
      {
        prompt,
        vars: { rubric: 'Previous rubric', output: 'Previous output' },
        hasGradingMedia: true,
      },
    );

    expect(result).toMatchObject({ pass: true, score: 0.9 });
    expect(lastBody().state).toBe('Thanks!');
  });

  it.each([
    { output: imageUrl },
    { output: 'A caption accompanying the image', rubricPrompt: customTextPrompt },
  ])(
    'rejects attached image evidence before requesting a verdict %#',
    async ({ output, rubricPrompt }) => {
      answer(noul(0.99));

      const result = await matchesLlmRubric(
        'The image contains a red circle',
        output,
        { provider: createProvider(), rubricPrompt },
        {},
        undefined,
        { providerResponse: { output, images: [{ data: imageUrl, mimeType: 'image/png' }] } },
      );

      expect(result).toMatchObject({
        pass: false,
        score: 0,
        metadata: { graderError: true },
      });
      expect(result.reason).toContain('supports text output only');
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    { type: 'image_url', image_url: { url: imageUrl } },
    { type: 'input_image', image_url: imageUrl },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    { type: 'input_audio', input_audio: { data: 'YXVkaW8=', format: 'wav' } },
  ])('rejects nontext grading content %# before network', async (part) => {
    answer(noul(0.99));
    const prompt = JSON.stringify([
      { role: 'user', content: [{ type: 'text', text: 'Inspect the attachment' }, part] },
    ]);

    const result = await createProvider().callApi(prompt, {
      ...rubric,
      vars: { rubric: 'Matches the rubric', output: '[Attached output]' },
    });

    expect(result.error).toContain('supports text output only');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    { fileData: { fileUri: 'gs://fixture/image.png' } },
    { inline_data: { mime_type: 'audio/wav', data: 'YXVkaW8=' } },
    { file_data: { mime_type: 'image/png', file_uri: 'gs://fixture/image.png' } },
  ])(
    'rejects Google parts in custom rubric prompts before sending a request',
    async (attachment) => {
      answer(noul(0.99));
      const result = await matchesLlmRubric('Matches the attachment', 'A circle', {
        provider: createProvider(),
        rubricPrompt: JSON.stringify([
          { role: 'user', content: 'Describe', parts: [{ text: 'Describe' }, attachment] },
        ]),
      });
      expect(result).toMatchObject({ pass: false, metadata: { graderError: true } });
      expect(result.reason).toContain('supports text output only');
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('rejects YAML chat attachments before sending a request', async () => {
    answer(noul(0.99));
    const result = await matchesLlmRubric('Matches the attachment', 'A circle', {
      provider: createProvider(),
      rubricPrompt: `- role: user
  content:
    - type: image_url
      image_url:
        url: ${imageUrl}`,
    });

    expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
    expect(result.reason).toContain('supports text output only');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    {
      prompt: [
        { role: 'user', content: { type: 'audio', mime_type: 'audio/wav', data: 'YXVkaW8=' } },
      ],
    },
    {
      prompt: {
        contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] }],
      },
    },
  ])('rejects native Google media prompt %#', async ({ prompt }) => {
    answer(noul(0.99));
    const result = await matchesLlmRubric('Matches the attachment', 'A circle', {
      provider: createProvider(),
      rubricPrompt: JSON.stringify(prompt),
    });

    expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
    expect(result.reason).toContain('supports text output only');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    JSON.stringify([{ role: 'user', content: ['Describe'] }]),
    customTextPrompt,
    '- role: user\n  parts:\n    - text: "Describe inline_data without an attachment"',
    '- role: [unclosed YAML flow sequence',
  ])('grades the output directly for text and unparseable prompts %#', async (rubricPrompt) => {
    answer(noul(0.9));

    const result = await matchesLlmRubric('Is polite', 'Thanks!', {
      provider: createProvider(),
      rubricPrompt,
    });

    expect(result).toMatchObject({ pass: true, score: 0.9 });
    expect(lastBody().state).toBe('Thanks!');
  });

  it.each(['text', 'input_text', 'output_text'])(
    'allows %s grading content that mentions media part names',
    async (type) => {
      answer(noul(0.9));
      const output = { explanation: 'image_url and input_audio describe media content parts' };
      const prompt = JSON.stringify([
        { role: 'user', content: [{ type, text: JSON.stringify(output) }] },
      ]);

      const result = await createProvider().callApi(prompt, {
        ...rubric,
        vars: { rubric: 'Explains the API', output },
      });

      expect(result.error).toBeUndefined();
      expect(lastBody().state).toEqual(output);
    },
  );
});

describe('Choice classification', () => {
  it('asks about each label and grades with its probability', async () => {
    reply({ model: 'jev-1.14.0', answers: { classification: choice }, usage });
    const result = await matchesClassification('billing', 'Charged twice', 0.5, {
      provider: createProvider(classifier),
    });
    expect(lastBody()).toEqual({
      state: 'Charged twice',
      model: 'jev-latest',
      questions: {
        classification: {
          type: 'choice',
          instructions: 'Which team?',
          criteria: { billing: null, technical: null, sales: null },
        },
      },
    });
    expect(result).toMatchObject({
      tokensUsed: { total: 1020, numRequests: 1 },
      pass: true,
      score: 0.88,
      reason: 'Classification billing has score 0.88 >= 0.5',
    });
  });

  it('sends descriptions and preserves rounded probabilities including zero', async () => {
    const labels = { billing: 'Payments', technical: 'Bugs', sales: null };
    reply({ answers: { classification: choice } });
    const provider = createProvider({ ...classifier, labels });
    expect(await provider.callClassificationApi('text')).toMatchObject({
      classification: probabilities,
    });
    expect(lastBody().questions.classification.criteria).toEqual(labels);
  });

  it.each([{ labels: ['a', 'b'] }, { instructions: 'Which?' }])(
    'rejects incomplete classification config %j',
    async (config) => {
      expect((await createProvider(config).callClassificationApi('text')).error).toContain(
        'needs `instructions` and `labels`',
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('returns HTTP failures to classification callers', async () => {
    reply({ detail: 'Too many choices.' }, { status: 400, statusText: 'Bad Request' });
    expect(await createProvider(classifier).callClassificationApi('text')).toEqual({
      error: 'TypeSafe API error: 400 Bad Request (request id req_123)\nToo many choices.',
    });
  });
});

describe('configured questions', () => {
  it('asks all configured questions about the prompt and returns the answers', async () => {
    const answers = { urgent: noul(0.95), team: choice };
    reply({ model: version, answers, usage });
    const result = await createProvider({ questions, assets: {} }).callApi('Payouts are failing!');
    expect(send.mock.calls[0][1]?.headers).not.toHaveProperty('TypeSafe-Danger-Zone-Images');
    expect(lastBody()).toEqual({ state: 'Payouts are failing!', model: 'jev-latest', questions });
    expect(result).toEqual({
      output: answers,
      cached: false,
      latencyMs: expect.any(Number),
      cost: expect.closeTo(0.000042, 12),
      tokenUsage: { total: 1_020, prompt: 1_000, completion: 20, numRequests: 1 },
      metadata: { typesafe: responseMeta },
    });
  });

  it('sends JSON state with the question override from prompt config', async () => {
    const override = { spam: { type: 'noul', instructions: 'Spam?' } };
    const answers = { spam: noul(0.01) };
    reply({ answers });
    const result = await createProvider({ questions }).callApi('{"plan":"pro"}', {
      prompt: { raw: 'template', label: 'template', config: { questions: override } },
      vars: {},
    });
    expect(lastBody()).toMatchObject({ state: { plan: 'pro' }, questions: override });
    expect(result.output).toEqual(answers);
  });

  it.each([undefined, { prompt: { raw: 'p', label: 'factuality' }, vars: { rubric: 'r' } }])(
    'requires questions outside rubric grading with context %j',
    async (context) => {
      const { error } = await createProvider().callApi('Hello', context);
      expect(error).toContain('needs `questions`');
      expect(error).toContain('`llm-rubric` or `classifier`');
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('rejects agent-rubric even when questions are configured', async () => {
    const provider = createProvider({ questions });
    const result = await provider.callApi('grade', {
      prompt: { raw: 'grade', label: 'agent-rubric' },
      vars: {},
    });
    expect(result.error).toContain('cannot grade `agent-rubric` assertions');
    expect(send).not.toHaveBeenCalled();
  });

  it('prevents the trajectory matcher from accepting answers with no pass field', async () => {
    reply({ answers: { urgent: noul(0.04), team: choice } });
    const result = await matchesTrajectoryGoalSuccess('Book a flight', '[]', 'Done', {
      provider: createProvider({ questions }),
    });
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('cannot grade `trajectory:goal-success` assertions');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('API failures', () => {
  it.each([
    [
      401,
      'Unauthorized',
      { detail: { error_type: 'authentication_error', message: 'Cannot authenticate' } },
      'Cannot authenticate',
    ],
    [400, 'Bad Request', { detail: { error_type: 'max_tokens_exceeded' } }, 'max_tokens_exceeded'],
    [
      422,
      'Unprocessable Entity',
      {
        detail: [
          { loc: ['body', 'state', 'str'], msg: 'Input should be a valid string', input: 42 },
          { loc: ['body', 'questions'], msg: 'Field required' },
          { loc: ['body', 'x'] },
        ],
      },
      'body.state.str: Input should be a valid string; body.questions: Field required; {"loc":["body","x"]}',
    ],
    [502, 'Bad Gateway', '<html>Bad Gateway</html>', '<html>Bad Gateway</html>'],
    [500, 'Server Error', { detail: null, trace: 'abc' }, '{"detail":null,"trace":"abc"}'],
    [400, 'Bad Request', { detail: { message: { code: 1 } } }, '{"message":{"code":1}}'],
  ] as const)(
    'reports status %i %s and detail from %j',
    async (status, statusText, body, detail) => {
      reply(body, { status, statusText });
      expect(await grade()).toEqual({
        error: `TypeSafe API error: ${status} ${statusText} (request id req_123)\n${detail}`,
      });
    },
  );

  it.each([
    [{ 'retry-after': '7', 'set-cookie': 'session=1' }, '7000'],
    [{ 'retry-after-ms': '250' }, '250'],
    [{}, '2000'],
    [{ 'retry-after': '0.5' }, '2000'],
  ] as const)('hands 529 timing %j to the scheduler', async (headers, delay) => {
    reply({ detail: 'Overloaded' }, { status: 529, headers });
    const result = await grade();
    expect(result).toEqual({
      error: 'TypeSafe API error: 529\nOverloaded',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: { status: 529, statusText: '', headers: { 'retry-after-ms': delay } },
      },
    });
    expect(isProviderResponseRateLimited(result, undefined)).toBe(true);
  });

  it.each([
    [529, true],
    [503, false],
  ] as const)('reports an empty HTTP %i response', async (status, retry) => {
    reply('', { status });
    const result = await createProvider().callApi('grade', { ...rubric, bustCache: true });
    expect(result.error).toBe(`TypeSafe API error: ${status} (request id req_123)`);
    expect(isProviderResponseRateLimited(result, undefined)).toBe(retry);
  });

  it('keeps server timing after the transport exhausts 429 retries', async () => {
    send.mockRejectedValue(
      new HttpRateLimitError({
        status: 429,
        statusText: 'Too Many Requests',
        retryAfterMs: 1000,
        body: { detail: 'Slow down' },
      }),
    );
    const result = await grade();
    expect(result).toEqual({
      error: expect.stringMatching(
        /^TypeSafe API error: Rate limit exceeded: HTTP 429 Too Many Requests Slow down/,
      ),
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after-ms': '1000' },
        },
      },
    });
    expect(isProviderResponseRateLimited(result, undefined)).toBe(true);
  });

  it('does not retry exhausted quota', async () => {
    send.mockRejectedValue(
      new HttpRateLimitError({
        status: 429,
        statusText: 'Too Many Requests',
        code: 'insufficient_quota',
      }),
    );
    const result = await grade();
    expect(result.error).toContain('Quota exceeded');
    expect(result.metadata?.rateLimitKind).toBe('quota');
    expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
  });

  it('returns transport errors and propagates cancellation', async () => {
    send.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await grade()).toEqual({ error: 'TypeSafe API call error: Error: ECONNRESET' });
    const controller = new AbortController();
    const reason = new Error('cancelled');
    send.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new Error('fetch failed');
    });
    await expect(
      createProvider().callApi('grade', rubric, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(send.mock.calls.at(-1)![1]?.signal?.reason).toBe(reason);
  });
});

describe('malformed response eviction', () => {
  it.each([
    { model: version },
    { answers: {} },
    { answers: { grade: { type: 'noul', noul: '0.9' } } },
    { answers: { grade: noul(1.2) } },
    { answers: { grade: noul(-0.1) } },
    '<html>OK</html>',
  ])('reports the malformed grade %j and fetches a new verdict', async (body) => {
    const text = reply(body);
    answer(noul(0.9));
    expect(await grade()).toEqual({
      error: `TypeSafe API returned an unexpected response (request id req_123): ${text}`,
    });
    expect((await grade()).output).toMatchObject({ pass: true, score: 0.9 });
  });

  it('replaces a Score beyond the configured levels', async () => {
    answer(score(5));
    answer(score(2));
    expect((await grade({ levels })).error).toContain('unexpected response');
    expect((await grade({ levels })).output).toMatchObject({ score: 1 });
  });

  it.each([{ urgent: noul(0.9) }, { urgent: noul(0.9), team: null }])(
    'replaces incomplete answers %j',
    async (partial) => {
      const answers = { urgent: noul(0.9), team: choice };
      const text = reply({ answers: partial });
      reply({ answers });
      const provider = createProvider({ questions });
      expect(await provider.callApi('text')).toEqual({
        error: `TypeSafe API returned an unexpected response (request id req_123): ${text}`,
      });
      expect((await provider.callApi('text')).output).toEqual(answers);
    },
  );

  it.each([
    { type: 'choice', choice: 'billing' },
    { type: 'choice', probabilities: { billing: 1 } },
    { type: 'choice', probabilities: { billing: 1.1, technical: -0.1, sales: 0 } },
    { type: 'choice', probabilities: { billing: 1, technical: 0, other: 0 } },
    { type: 'choice', probabilities: { billing: 0.1, technical: '0.9', sales: 0 } },
  ])('replaces invalid probabilities %j', async (invalid) => {
    reply({ answers: { classification: invalid } });
    reply({ answers: { classification: choice } });
    const provider = createProvider(classifier);
    expect((await provider.callClassificationApi('text')).error).toContain('unexpected response');
    expect(await provider.callClassificationApi('text')).toMatchObject({
      classification: probabilities,
    });
  });
});
