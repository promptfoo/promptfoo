import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { synthesize, synthesizeFromTestSuite } from '../../src/assertions/synthesis';
import { getDefaultProviders } from '../../src/providers/defaults';
import { loadApiProvider } from '../../src/providers/index';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

vi.mock('../../src/providers', () => ({
  loadApiProvider: vi.fn(),
}));

vi.mock('../../src/providers/defaults', () => ({ getDefaultProviders: vi.fn() }));

describe('synthesize', () => {
  it.each(['questions', 'assertions'])('stops progress when generating %s fails', async (stage) => {
    using start = vi.spyOn(SingleBar.prototype, 'start').mockImplementation(() => {});
    using stop = vi.spyOn(SingleBar.prototype, 'stop').mockImplementation(() => {});
    const callApi = createMockProvider().callApi;
    if (stage === 'assertions') {
      callApi.mockResolvedValueOnce({
        output: { questions: [{ label: 'Metric', question: 'Ok?' }] },
      });
    }
    callApi.mockRejectedValue(new Error('generation failed'));
    vi.mocked(loadApiProvider).mockResolvedValue(createMockProvider({ callApi }));

    await expect(
      synthesize({ provider: 'mock-provider', prompts: ['Answer'], tests: [], numQuestions: 1 }),
    ).rejects.toThrow('generation failed');

    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  const options = {
    provider: 'mock-provider',
    prompts: ['Answer the question'],
    tests: [],
    numQuestions: 1,
  };

  afterEach(() => {
    vi.mocked(loadApiProvider).mockReset();
    vi.mocked(getDefaultProviders).mockReset();
  });

  it('keeps the default provider settings while requesting plain text for conversion', async () => {
    const config = { store: false, apiVersion: 'v1', response_format: { type: 'json_object' } };
    const synthesizeProvider = createMockProvider({ config });
    synthesizeProvider.callApi
      .mockResolvedValueOnce({
        output: { questions: [{ label: 'Greeting', question: 'Says hi?' }] },
      })
      .mockResolvedValueOnce({ output: 'None' });
    vi.mocked(getDefaultProviders, { partial: true }).mockResolvedValue({ synthesizeProvider });

    await synthesize({ prompts: ['Hello'], tests: [], numQuestions: 1 });

    expect(synthesizeProvider.config).toBe(config);
    expect(synthesizeProvider.callApi.mock.calls[1][1]?.prompt.config).toHaveProperty(
      'response_format',
      undefined,
    );
  });

  it('supplies application prompts, existing assertions and the requested count, then converts the generated question', async () => {
    const code = "return {'pass': len(output) > 0, 'score': 1.0}";
    const question = 'Does the reply name a capital?';
    const prompts = ['Name the capital of France.', 'Name the capital of Germany.'];
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({ output: { questions: [{ label: 'Capital', question }] } })
      .mockResolvedValueOnce({ output: code });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    const result = await synthesize({
      ...options,
      numQuestions: 4,
      prompts,
      tests: [
        {
          assert: [
            { type: 'icontains', value: 'France' },
            { type: 'contains', value: 'Paris' },
          ],
        },
        { assert: [{ type: 'contains', value: 'Berlin' }] },
      ],
      instructions: 'Focus on European geography.',
    });

    expect(result).toEqual([{ metric: 'Capital', type: 'python', value: code }]);
    expect(provider.callApi).toHaveBeenCalledTimes(2);
    const [[generate], [convert]] = provider.callApi.mock.calls;
    for (const prompt of prompts) {
      expect(generate).toContain(prompt);
      expect(convert).toContain(prompt);
    }
    expect(generate).toContain('Focus on European geography.');
    expect(generate).toMatch(/4 questions/);
    expect(generate).toContain('"questions"');
    expect(generate).toContain('"question"');
    expect(generate).toContain('"label"');
    expect(generate).toContain('icontains');
    expect(generate).toContain('"France"');
    expect(generate).toContain('Paris');
    expect(generate).toContain('Berlin');

    expect(convert).toContain(question);
    expect(convert).toContain('function body');
    expect(convert).toContain('None');
    expect(convert).toContain("'pass'");
    expect(convert).toContain("'score'");
  });

  it('finds questions after unrelated JSON and emits a model assertion when conversion returns None', async () => {
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({
        output:
          '{"note":"here are the questions"}\n{"questions":[{"label":"Tone","question":"Is it polite?","question_source":"IMPLIED_IN_INSTRUCTIONS","question_type":"CORE_FOR_APPLICATION"}]}',
      })
      .mockResolvedValueOnce({ output: 'None' });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize({ ...options, type: 'llm-rubric' })).resolves.toEqual([
      { metric: 'Tone', value: 'Is it polite?', type: 'llm-rubric' },
    ]);
  });

  it.each([
    '[{"label": "metric1"}, {"label": "metric2"}]',
    { questions: [null] },
    { questions: [{ label: 'metric1', question: 42 }] },
    { questions: 'not a question list' },
    { questions: [{ label: 'metric1' }] },
    { questions: [{ label: 1, question: 'Is it correct?' }] },
  ])('rejects an unexpected questions response: %j', async (output) => {
    const provider = createMockProvider({ response: { output } });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize(options)).rejects.toThrow(
      /Expected a JSON object of the form \{questions: \[\.\.\.\]\}/,
    );
    expect(provider.callApi).toHaveBeenCalledOnce();
  });

  it('rejects non-JSON model text before attempting assertion generation', async () => {
    const provider = createMockProvider({ response: { output: 'Model temporarily unavailable' } });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    await expect(synthesize(options)).rejects.toThrow(
      'Expected at least one JSON object in the response for questions',
    );
    expect(provider.callApi).toHaveBeenCalledOnce();
  });
});

const fixture = {
  provider: 'fixture-provider',
  prompts: ['Return a greeting.'],
  tests: [],
  numQuestions: 2,
};
const questions = [
  { label: 'Greeting', question: 'Does the response include a greeting?' },
  { label: 'Length', question: 'Is the response under ten words?' },
];

it('cleans an owned provider after both assertion conversions finish', async () => {
  const provider = createMockProvider({ cleanup: true });
  provider.callApi
    .mockResolvedValueOnce({ output: { questions } })
    .mockImplementation(async (prompt) => ({
      output: prompt.includes('Is the response under ten words?')
        ? 'return len(output.split()) < 10'
        : 'None',
    }));
  vi.mocked(loadApiProvider).mockResolvedValue(provider);

  const result = await synthesize({
    provider: 'fixture-provider',
    prompts: ['Return a short greeting.'],
    instructions: 'Use the provided greeting criteria.',
    tests: [{}],
    numQuestions: 2,
    type: 'llm-rubric',
  });

  expect(result).toHaveLength(2);
  expect(result).toEqual(
    expect.arrayContaining([
      {
        type: 'llm-rubric',
        metric: 'Greeting',
        value: 'Does the response include a greeting?',
      },
      { type: 'python', metric: 'Length', value: 'return len(output.split()) < 10' },
    ]),
  );
  expect(provider.callApi).toHaveBeenCalledTimes(3);
  expect(provider.callApi.mock.calls[0][0]).toContain('Use the provided greeting criteria.');
  expect(provider.cleanup).toHaveBeenCalledOnce();
});

it.each([
  ['missing output', undefined, 'resp.output must be defined'],
  ['invalid JSON', 'no questions', 'Expected at least one JSON object'],
])('cleans an owned provider after %s', async (_name, output, message) => {
  const provider = createMockProvider({ response: { output }, cleanup: true });
  vi.mocked(loadApiProvider).mockResolvedValue(provider);

  await expect(synthesize(fixture)).rejects.toThrow(message);

  expect(provider.callApi).toHaveBeenCalledOnce();
  expect(provider.cleanup).toHaveBeenCalledOnce();
});

it('stops the progress bar if provider setup fails', async () => {
  using stop = vi.spyOn(SingleBar.prototype, 'stop');
  vi.mocked(loadApiProvider).mockRejectedValueOnce(new Error('setup failed'));
  await expect(synthesize(fixture)).rejects.toThrow('setup failed');
  expect(stop).toHaveBeenCalledOnce();
});

it('reports a cleanup failure after successful synthesis', async () => {
  const cleanupError = new Error('fixture cleanup failed');
  const provider = createMockProvider({
    response: { output: { questions: [] } },
    cleanup: () => {
      throw cleanupError;
    },
  });
  vi.mocked(loadApiProvider).mockResolvedValue(provider);

  await expect(synthesize(fixture)).rejects.toBe(cleanupError);
  expect(provider.cleanup).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'drains conversions and preserves their error (cleanup fails: %s)',
  async (cleanupFails) => {
    const conversionError = new Error('fixture conversion failed');
    const provider = createMockProvider({ cleanup: true });
    if (cleanupFails) {
      provider.cleanup!.mockRejectedValue(new Error('fixture cleanup failed'));
    }
    let cleanedBeforeLastResponse: boolean | undefined;
    provider.callApi
      .mockResolvedValueOnce({ output: { questions } })
      .mockImplementation(async (prompt) => {
        if (prompt.includes('Does the response include a greeting?')) {
          throw conversionError;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        cleanedBeforeLastResponse = provider.cleanup!.mock.calls.length > 0;
        return { output: 'None' };
      });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);

    await expect(synthesize(fixture)).rejects.toBe(conversionError);
    expect(cleanedBeforeLastResponse).toBe(false);
    expect(provider.callApi).toHaveBeenCalledTimes(3);
    expect(provider.cleanup).toHaveBeenCalledOnce();
  },
);

it('bounds cleanup when a failed conversion has a sibling that ignores cancellation', async () => {
  vi.useFakeTimers();
  const stalled = createDeferred<void>();
  const conversionError = new Error('conversion failed');
  const signals: AbortSignal[] = [];
  const provider = createMockProvider({ cleanup: true });
  provider.callApi
    .mockResolvedValueOnce({ output: { questions } })
    .mockImplementation(async (prompt, _context, options) => {
      signals.push(options!.abortSignal!);
      if (prompt.includes('Does the response include a greeting?')) {
        throw conversionError;
      }
      stalled.resolve();
      return new Promise<never>(() => {});
    });
  vi.mocked(loadApiProvider).mockResolvedValue(provider);

  try {
    const result = synthesize(fixture);
    const rejected = expect(result).rejects.toBe(conversionError);
    await stalled.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(provider.cleanup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(provider.cleanup).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('leaves the shared default provider open after test-suite synthesis', async () => {
  const provider = createMockProvider({ cleanup: true });
  provider.callApi
    .mockResolvedValueOnce({
      output: { questions: [{ label: 'Greeting', question: 'Does it include a greeting?' }] },
    })
    .mockResolvedValueOnce({ output: 'None' });
  vi.mocked(getDefaultProviders, { partial: true }).mockResolvedValue({
    synthesizeProvider: provider,
  });

  const result = await synthesizeFromTestSuite(
    { providers: [], prompts: [{ raw: 'Return a greeting.', label: 'Greeting' }] },
    {},
  );

  expect(result).toEqual([
    { type: 'pi', metric: 'Greeting', value: 'Does it include a greeting?' },
  ]);
  expect(loadApiProvider).not.toHaveBeenCalled();
  expect(provider.callApi).toHaveBeenCalledTimes(2);
  expect(provider.callApi.mock.calls[0][0]).toContain('Return a greeting.');
  expect(provider.cleanup).not.toHaveBeenCalled();
});
