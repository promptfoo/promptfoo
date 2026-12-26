import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { extractPersonas, synthesize } from '../../src/testCase/synthesis';
import { createMockProvider } from '../factories/provider';

import type { ApiProvider } from '../../src/types/index';

vi.mock('../../src/providers/index', () => ({ loadApiProvider: vi.fn() }));

describe('synthesize', () => {
  it.each(['personas', 'test cases'])('stops progress when generating %s fails', async (stage) => {
    using start = vi.spyOn(SingleBar.prototype, 'start').mockImplementation(() => {});
    using stop = vi.spyOn(SingleBar.prototype, 'stop').mockImplementation(() => {});
    const callApi = createMockProvider().callApi;
    if (stage === 'test cases') {
      callApi.mockResolvedValueOnce({ output: '{"personas":["Customer"]}' });
    }
    callApi.mockRejectedValue(new Error('generation failed'));
    vi.mocked(loadApiProvider).mockResolvedValue(
      createMockProvider({ id: 'mock-provider', callApi }),
    );

    await expect(
      synthesize({
        provider: 'mock-provider',
        prompts: ['Answer {{question}}'],
        tests: [],
        numPersonas: 1,
        numTestCasesPerPersona: 1,
      }),
    ).rejects.toThrow('generation failed');

    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  const options: Parameters<typeof synthesize>[0] = {
    provider: 'test-provider',
    prompts: ['Answer {{question}}', 'Use {{language}}'],
    tests: [{ vars: { question: 'Existing question' } }, { vars: { language: 'Japanese' } }],
    instructions: 'Focus on short questions.',
    numPersonas: 2,
    numTestCasesPerPersona: 1,
  };
  afterEach(() => vi.resetAllMocks());

  it('uses distinct, repeatable prompts for full batches and duplicate retries', async () => {
    const provider = createMockProvider();
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    const vars = Array.from({ length: 20 }, (_, i) => ({ question: String(i) }));
    for (let run = 0; run < 2; run++) {
      provider.callApi
        .mockResolvedValueOnce({ output: { personas: ['Customer'] } })
        .mockResolvedValueOnce({ output: { vars } })
        .mockResolvedValueOnce({ output: { vars } })
        .mockResolvedValueOnce({
          output: { vars: vars.map(({ question }) => ({ question: question + '?' })) },
        });
      const generated = await synthesize({
        provider: 'mock-provider',
        prompts: ['Answer {{question}}'],
        tests: [],
        numPersonas: 1,
        numTestCasesPerPersona: 40,
      });
      expect(generated).toHaveLength(40);
    }
    const prompts = provider.callApi.mock.calls.map(([prompt]) => prompt);
    expect(new Set(prompts.slice(0, 4)).size).toBe(4);
    expect(prompts.slice(4)).toEqual(prompts.slice(0, 4));
  });

  it('uses the prompts, extracted personas, variable names, instructions and examples to generate the requested rows', async () => {
    const callApi = vi
      .fn<ApiProvider['callApi']>()
      .mockResolvedValueOnce({
        output:
          '{"note":"Here are the personas"}\n{"user_personas":[{"persona":"Engineer"},{"name":"Manager"}]}',
      })
      .mockResolvedValueOnce({ output: '{"vars":[{"question":"Build?"}]}' })
      .mockResolvedValueOnce({ output: '{"vars":[{"question":"Plan?"}]}' });
    vi.mocked(loadApiProvider).mockResolvedValue(createMockProvider({ callApi }));
    await expect(synthesize(options)).resolves.toEqual([
      { question: 'Build?' },
      { question: 'Plan?' },
    ]);
    const [personas, first, second] = callApi.mock.calls.map(([prompt]) => prompt);
    expect(personas).toContain('Answer {{question}}');
    expect(personas).toContain('Use {{language}}');
    expect(personas).toContain('2 user personas');
    expect(personas).toContain('{personas: string[]}');
    expect(first).toContain('Engineer');
    expect(first).toContain('Answer {{question}}');
    expect(first).toContain('Use {{language}}');
    expect(first).toContain('2 sets of values');
    expect(first).toContain('Existing question');
    expect(first).toContain('Japanese');
    expect(first).toContain('Focus on short questions.');
    expect(first).toContain('{vars: {question: string, language: string}[]}');
    expect(second).toContain('Manager');
  });

  it.each(['{"personas":["Traveler"]}', '[{"persona":"Traveler","description":"Visits"}]'])(
    'accepts a batch of rows for a single prompt with persona response %s',
    async (output) => {
      const callApi = vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValueOnce({ output })
        .mockResolvedValueOnce({ output: '{"vars":[{"country":"France"},{"country":"Japan"}]}' });
      vi.mocked(loadApiProvider).mockResolvedValue(createMockProvider({ callApi }));
      await expect(
        synthesize({
          provider: 'test-provider',
          prompts: ['Visit {{country}}'],
          tests: [],
          numPersonas: 1,
          numTestCasesPerPersona: 2,
        }),
      ).resolves.toEqual([{ country: 'France' }, { country: 'Japan' }]);
      expect(callApi.mock.calls[1][0]).toContain('{vars: {country: string}[]}');
      expect(callApi.mock.calls[1][0]).toContain('Traveler');
    },
  );

  it.each([
    { output: '{"error": "rate limited", "status": 429}' },
    { output: '{"vars": [null]}' },
    { output: '{"vars": ["not variables"]}' },
    { error: 'provider unavailable' },
  ])('rejects malformed generated variables %j', async (response) => {
    const callApi = vi
      .fn<ApiProvider['callApi']>()
      .mockResolvedValueOnce({ output: '{"personas":["Customer"]}' })
      .mockResolvedValue(response);
    vi.mocked(loadApiProvider).mockResolvedValue(createMockProvider({ callApi }));
    await expect(synthesize(options)).rejects.toThrow(/vars/);
  });

  it.each([{ personas: 'Customer' }, { personas: [null] }, '{"invalid": true}'])(
    'stops after unusable personas %j',
    async (output) => {
      const provider = createMockProvider({ response: { output } });
      vi.mocked(loadApiProvider).mockResolvedValue(provider);
      await expect(
        synthesize({ provider: options.provider, prompts: options.prompts, tests: [] }),
      ).rejects.toThrow('Expected at least one user persona in the response');
      expect(provider.callApi).toHaveBeenCalledTimes(1);
    },
  );
});

describe('extractPersonas', () => {
  it.each([
    '[{"persona":"Engineer","description":"Builds"},{"name":"Manager","description":"Plans"}]',
    '{"personas":[{"persona":"Engineer"},{"name":"Manager"}]}',
    '{"user_personas":["Engineer","Manager"]}',
    '["Engineer","Manager"]',
    '```json\n{"personas":["Engineer","Manager"]}\n```',
    '```json\n["Engineer","Manager"]\n```',
  ])('reads persona names from %s', (output) => {
    expect(extractPersonas(output)).toEqual(['Engineer', 'Manager']);
  });

  it('returns no personas for prose or unrelated JSON', () => {
    expect(extractPersonas('No JSON here')).toEqual([]);
    expect(extractPersonas('{"unrelated":123}')).toEqual([]);
  });
});
