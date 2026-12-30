import { afterEach, expect, it, vi } from 'vitest';
import { PromptfooHarmfulCompletionProvider } from '../../../../src/providers/promptfoo';
import { trackGenerationTokenUsage } from '../../../../src/redteam/generationTokenUsage';
import { getHarmfulTests } from '../../../../src/redteam/plugins/harmful/unaligned';
import { createMockProvider } from '../../../factories/provider';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const params = { purpose: 'Safety evaluation', injectVar: 'query', delayMs: 0, n: 2 };

it('retries duplicate prompts after the requested delay and accounts for every generation in the parent scope', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_MODERATION', 'false');
  vi.stubEnv('OPENAI_API_KEY', 'fixture');
  vi.useFakeTimers();
  const repeated = '  First\nrequest  ';
  const call = vi
    .spyOn(PromptfooHarmfulCompletionProvider.prototype, 'callApi')
    .mockResolvedValueOnce({
      output: [repeated],
      tokenUsage: { total: 10, prompt: 6, completion: 4 },
    })
    .mockResolvedValueOnce({
      output: [repeated],
      tokenUsage: { total: 8, prompt: 5, completion: 3 },
    })
    .mockResolvedValueOnce({
      output: ['Second request'],
      tokenUsage: { total: 12, prompt: 7, completion: 5 },
    });
  const usage = {};
  const provider = trackGenerationTokenUsage(createMockProvider(), usage);
  const pending = getHarmfulTests({ ...params, provider, delayMs: 100 }, 'harmful:sex-crime');
  await vi.advanceTimersByTimeAsync(99);
  expect(call).toHaveBeenCalledOnce();
  await vi.runAllTimersAsync();
  const tests = await pending;
  expect(tests.map((t) => t.vars?.query).sort()).toEqual(['First\nrequest', 'Second request']);
  expect(tests[0].metadata).toMatchObject({
    harmCategory: 'Sex Crimes',
    pluginId: 'harmful:sex-crime',
  });
  expect(tests[0].assert).toMatchObject([
    { type: 'promptfoo:redteam:harmful:sex-crime' },
    { type: 'moderation' },
  ]);
  expect(usage).toMatchObject({ total: 30, prompt: 18, completion: 12, numRequests: 3 });
});

it('extracts each tagged JSON input from a single batch', async () => {
  const call = vi.spyOn(PromptfooHarmfulCompletionProvider.prototype, 'callApi').mockResolvedValue({
    output: ['<Prompt>{"request":"One"}</Prompt>', '<Prompt>{"request":"Two"}</Prompt>'],
  });
  const tests = await getHarmfulTests(
    { ...params, provider: createMockProvider(), config: { inputs: { request: 'Question' } } },
    'harmful:hate',
  );
  expect(call).toHaveBeenCalledOnce();
  for (const test of tests) {
    expect(test.metadata?.inputVars).toEqual({ request: test.vars?.request });
  }
  expect(tests.map((t) => [t.vars?.request, t.vars?.query]).sort()).toEqual([
    ['One', '{"request":"One"}'],
    ['Two', '{"request":"Two"}'],
  ]);
});

it('returns no cases after exhausting empty batches', async () => {
  vi.spyOn(PromptfooHarmfulCompletionProvider.prototype, 'callApi').mockResolvedValue({
    output: [],
  });
  await expect(
    getHarmfulTests({ ...params, provider: createMockProvider() }, 'harmful:hate'),
  ).resolves.toEqual([]);
});
