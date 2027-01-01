import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers/index';
import { extractPersonas, synthesize } from '../../src/testCase/synthesis';
import { createMockProvider } from '../factories/provider';

import type { ApiProvider, VarMapping } from '../../src/types/index';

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
    expect(first).toContain('1 sets of values');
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

  function mockGeneration(
    personas: string[],
    generate: (persona: string, count: number, request: number) => VarMapping[],
  ) {
    const requests: string[] = [];
    const responses = new Map<string, string>();
    const mockProvider = createMockProvider({
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async (prompt) => {
        if (prompt.includes('List up to')) {
          return { output: JSON.stringify({ personas }) };
        }
        const persona = prompt.match(/<Persona>\s*([^<]+?)\s*<\/Persona>/)?.[1];
        const count = Number(prompt.match(/think of (\d+) sets of values/)?.[1]);
        if (!persona || !Number.isInteger(count) || count < 1) {
          throw new Error('Unexpected generation prompt');
        }
        requests.push(`${persona}:${count}`);
        let output = responses.get(prompt);
        if (output === undefined) {
          output = JSON.stringify({ vars: generate(persona, count, requests.length) });
          responses.set(prompt, output);
        }
        return { output };
      }),
    });
    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);
    return requests;
  }

  it.each([
    {
      options: { numPersonas: 2, numTestCasesPerPersona: 1 },
      personas: ['A', 'B'],
      expected: ['A:1', 'B:1'],
    },
    {
      options: {},
      personas: ['A', 'B', 'C', 'D', 'E'],
      expected: ['A:3', 'B:3', 'C:3', 'D:3', 'E:3'],
    },
    {
      options: { numPersonas: 2, numTestCasesPerPersona: 25 },
      personas: ['A', 'B'],
      expected: ['A:20', 'A:5', 'B:20', 'B:5'],
    },
    {
      options: { numPersonas: 5, numTestCasesPerPersona: 3 },
      personas: ['A', 'B'],
      seedCount: 100,
      expected: ['A:3', 'B:3', 'A:3', 'B:3', 'A:3'],
    },
    {
      options: { numPersonas: 1, numTestCasesPerPersona: 45 },
      personas: ['A'],
      expected: ['A:20', 'A:20', 'A:5'],
    },
  ])(
    'allocates persona quotas for $options with $personas',
    async ({ options, personas, expected, seedCount = 0 }) => {
      const requests = mockGeneration(personas, (persona, count, request) =>
        Array.from({ length: count }, (_, index) => ({ persona, question: `${request}-${index}` })),
      );
      const result = await synthesize({
        ...options,
        provider: 'mock-provider',
        prompts: ['Answer {{question}}'],
        tests: Array.from({ length: seedCount }, (_, index) => ({
          vars: { question: `seed-${index}` },
        })),
      });

      expect(requests).toEqual(expected);
      expect(result.map((row) => row.persona)).toEqual(
        expected.flatMap((request) => {
          const [persona, count] = request.split(':');
          return Array(Number(count)).fill(persona);
        }),
      );
    },
  );

  const twoPerPersona = { ...options, tests: [], numTestCasesPerPersona: 2 };

  it('counts only unique accepted cases toward each persona quota', async () => {
    const a = { question: 'a' };
    const b = { question: 'b' };
    const c = { question: 'c' };
    const d = { question: 'd' };
    const responses = [[a, a], [a, b], [a, c, c], [d]];
    const requests = mockGeneration(
      ['A', 'B'],
      (_persona, _count, request) => responses[request - 1],
    );
    const result = await synthesize(twoPerPersona);
    expect(requests).toEqual(['A:2', 'A:1', 'B:2', 'B:1']);
    expect(result).toEqual([a, b, c, d]);
  });

  it('counts reordered variables once and retains the first representation', async () => {
    const a = { question: 'a', language: 'en' };
    const b = { question: 'a', language: 'fr' };
    const requests = mockGeneration(['A'], (_persona, _count, request) =>
      request === 1 ? [a, { language: 'en', question: 'a' }] : [b],
    );
    const result = await synthesize({ ...twoPerPersona, numPersonas: 1 });
    expect(requests).toEqual(['A:2', 'A:1']);
    expect(result).toEqual([a, b]);
    expect(Object.keys(result[0])).toEqual(Object.keys(a));
  });

  it('does not let an oversized response consume the next persona quota', async () => {
    const requests = mockGeneration(['A', 'B'], (persona) =>
      Array.from({ length: 5 }, (_, index) => ({ persona, question: `${persona}-${index}` })),
    );
    const result = await synthesize(twoPerPersona);
    expect(requests).toEqual(['A:2', 'B:2']);
    expect(result.map((row) => row.persona)).toEqual(['A', 'A', 'B', 'B']);
  });

  it('retains the global consecutive no-progress retry limit', async () => {
    const generate = vi.fn(() => []);
    const requests = mockGeneration(['A', 'B'], generate);
    const result = await synthesize(options);
    expect(requests).toEqual(['A:1', 'A:1', 'A:1']);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result).toEqual([]);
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
