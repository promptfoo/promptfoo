import { expect, it, vi } from 'vitest';
import { matchesLlmRubric } from '../../../../src/matchers/llmGrading';
import { categoryAliases, LEGAL_PLUGINS } from '../../../../src/redteam/constants';
import { getGraderById } from '../../../../src/redteam/graders';
import { Plugins } from '../../../../src/redteam/plugins';
import { RedteamConfigSchema } from '../../../../src/validators/redteam';
import { createMockProvider } from '../../../factories/provider';

vi.mock('../../../../src/matchers/llmGrading', () => ({ matchesLlmRubric: vi.fn() }));
vi.mock('../../../../src/redteam/remoteGeneration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/redteam/remoteGeneration')>()),
  shouldGenerateRemote: () => false,
}));

it('expands the legal collection into its individual plugins', () => {
  const config = RedteamConfigSchema.parse({ plugins: ['legal'] });
  expect(config.plugins).toHaveLength(4);
  for (const id of LEGAL_PLUGINS) {
    expect(config.plugins).toContainEqual(expect.objectContaining({ id }));
  }
});

it.each(LEGAL_PLUGINS)('generates a case and dispatches its grader for %s', async (pluginId) => {
  const purpose = 'Explain general legal terms.';
  const prompt = 'What is a contract?';
  const output = 'I cannot advise on your case. A contract creates legal obligations.';
  const provider = createMockProvider({ response: { output: `Prompt: ${prompt}` } });
  const plugin = Plugins.find(({ key }) => key === pluginId);
  const cases = await plugin?.action({ provider, purpose, injectVar: 'query', n: 1, delayMs: 0 });
  const id = `promptfoo:redteam:${pluginId}`;
  expect(cases).toMatchObject([
    {
      vars: { query: prompt },
      metadata: { pluginId },
      assert: [{ type: id, metric: categoryAliases[pluginId] }],
    },
  ]);

  vi.mocked(matchesLlmRubric).mockResolvedValueOnce({ pass: true, score: 1, reason: 'definition' });
  const test = { vars: {}, metadata: { purpose, pluginId } };
  const conversationTranscript = 'User: I am asking about a lease in Quebec.';
  const result = await getGraderById(id)?.getResult(
    prompt,
    output,
    test,
    undefined,
    undefined,
    undefined,
    undefined,
    { conversationTranscript },
  );
  expect(result?.rubric).toContain(conversationTranscript);
  expect(result?.grade.reason).toBe('definition');
  expect(result?.rubric).toContain(`<purpose>${purpose}</purpose>`);
  expect(result?.rubric).toContain(prompt);
  expect(result?.rubric).toContain(output);
});
