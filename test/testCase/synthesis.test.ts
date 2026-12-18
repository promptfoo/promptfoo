import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { extractPersonas, synthesize } from '../../src/testCase/synthesis';
import { createMockProvider, providerReturning, providerWithCall } from '../factories/provider';
import { expectContains, expectSubstrings } from '../util/matchers';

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
    vi.mocked(loadApiProvider).mockResolvedValue(providerWithCall(callApi, 'mock-provider'));

    const pending = synthesize({
      provider: 'mock-provider',
      prompts: ['Answer {{question}}'],
      tests: [],
      numPersonas: 1,
      numTestCasesPerPersona: 1,
    });
    await expect(pending).rejects.toThrow('generation failed');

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

  it('uses the prompts, extracted personas, variable names, instructions and examples to generate the requested rows', async () => {
    const output =
      '{"note":"Here are the personas"}\n{"user_personas":[{"persona":"Engineer"},{"name":"Manager"}]}';
    const callApi = vi
      .fn<ApiProvider['callApi']>()
      .mockResolvedValueOnce({ output })
      .mockResolvedValueOnce({ output: '{"vars":[{"question":"Build?"}]}' })
      .mockResolvedValueOnce({ output: '{"vars":[{"question":"Plan?"}]}' });
    vi.mocked(loadApiProvider).mockResolvedValue(providerWithCall(callApi));
    const pending = synthesize(options);
    await expect(pending).resolves.toEqual([{ question: 'Build?' }, { question: 'Plan?' }]);
    const [personas, first, second] = callApi.mock.calls.map(([prompt]) => prompt);
    expectContains(personas, 'Answer {{question}}', 'Use {{language}}', '2 user personas');
    expect(personas).toContain('{personas: string[]}');
    expectContains(first, 'Engineer', 'Answer {{question}}', 'Use {{language}}');
    expectContains(first, '2 sets of values', 'Existing question', 'Japanese');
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
      vi.mocked(loadApiProvider).mockResolvedValue(providerWithCall(callApi));
      const pending = synthesize({
        provider: 'test-provider',
        prompts: ['Visit {{country}}'],
        tests: [],
        numPersonas: 1,
        numTestCasesPerPersona: 2,
      });
      await expect(pending).resolves.toEqual([{ country: 'France' }, { country: 'Japan' }]);
      expectSubstrings(() => callApi.mock.calls[1][0], '{vars: {country: string}[]}', 'Traveler');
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
    vi.mocked(loadApiProvider).mockResolvedValue(providerWithCall(callApi));
    await expect(synthesize(options)).rejects.toThrow(/vars/);
  });

  const outputCases = [{ personas: 'Customer' }, { personas: [null] }, '{"invalid": true}'];
  it.each(outputCases)('stops after unusable personas %j', async (output) => {
    const provider = providerReturning({ output });
    vi.mocked(loadApiProvider).mockResolvedValue(provider);
    const pending = synthesize({ provider: options.provider, prompts: options.prompts, tests: [] });
    await expect(pending).rejects.toThrow('Expected at least one user persona in the response');
    expect(provider.callApi).toHaveBeenCalledTimes(1);
  });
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
