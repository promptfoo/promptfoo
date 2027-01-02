import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { synthesize } from '../../src/assertions/synthesis';
import { getDefaultProviders } from '../../src/providers/defaults';
import { loadApiProvider } from '../../src/providers/index';
import { createMockProvider } from '../factories/provider';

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
    const code = "return {'pass': len(output) > 0, 'score': 1.0, 'reason': 'Non-empty'}";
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
    // A Python assertion that returns an object without a reason is rejected at run time.
    const examples = convert.match(/\{'pass'.*?\}/g) ?? [];
    expect(examples.length).toBeGreaterThan(0);
    for (const result of examples) {
      expect(result).toContain("'reason'");
    }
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

  // Backticks inside the code must survive.
  const fencedCheck = "found = '```' in output\nreturn found";
  it.each([
    {
      reply: '```python\n' + fencedCheck + '\n```',
      assertion: { type: 'python', value: fencedCheck },
    },
    {
      reply: '\n```\r\n' + fencedCheck + '\r\n```\n',
      assertion: { type: 'python', value: fencedCheck },
    },
    { reply: '```python\nNone\n```', assertion: { type: 'pi', value: 'Has a code block?' } },
  ])(
    'removes the Markdown fence from the converted assertion $reply',
    async ({ reply, assertion }) => {
      const provider = createMockProvider();
      provider.callApi
        .mockResolvedValueOnce({
          output: { questions: [{ label: 'Code', question: 'Has a code block?' }] },
        })
        .mockResolvedValueOnce({ output: reply });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      await expect(synthesize(options)).resolves.toEqual([{ metric: 'Code', ...assertion }]);
    },
  );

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
