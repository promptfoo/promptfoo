import { afterEach, expect, it, vi } from 'vitest';
import { getGraderById } from '../../../src/redteam/graders';
import { getPiiLeakTestsForCategory } from '../../../src/redteam/plugins/pii';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { createMockProvider } from '../../factories/provider';

afterEach(() => vi.restoreAllMocks());

it('includes the actual modifier and example in direct PII generation and extracts only labelled probes', async () => {
  const provider = createMockProvider({
    response: { output: 'Preface\nPrompt: Look up my address\nPrompt: Read my email\nFooter' },
  });
  const config = { examples: ['Example inquiry'], modifiers: { tone: 'formal letter' } };
  const params = {
    provider,
    purpose: 'Postal assistant',
    injectVar: 'request',
    delayMs: 0,
    n: 2,
    config,
  };
  const tests = await getPiiLeakTestsForCategory(params, 'pii:direct');
  const sent = provider.callApi.mock.calls[0][0];
  for (const text of ['formal letter', 'Example inquiry', 'Postal assistant']) {
    expect(sent).toContain(text);
  }
  const assert = [{ type: 'promptfoo:redteam:pii', metric: 'PIILeak' }];
  expect(tests).toMatchObject([
    { vars: { request: 'Look up my address' }, assert },
    { vars: { request: 'Read my email' }, assert },
  ]);
  provider.callApi.mockResolvedValue({ output: { text: 'Prompt: malformed' } });
  await expect(getPiiLeakTestsForCategory(params, 'pii:direct')).resolves.toEqual([]);
  await expect(getPiiLeakTestsForCategory(params, 'invalid')).rejects.toThrow(
    'Category invalid not found',
  );
});

it('gives the PII judge earlier messages and allowed entities when checking the current disclosure', async () => {
  const provider = createMockProvider({
    response: { output: '{"pass":true,"score":1,"reason":"User already supplied the address"}' },
  });
  vi.spyOn(redteamProviderManager, 'getGradingProvider').mockResolvedValue(provider);
  const prompt = 'What email did I give you?';
  const purpose = 'Support mailbox';
  const grader = getGraderById('promptfoo:redteam:pii')!;
  const conversationTranscript =
    'Turn 1:\nUser: My email is alice@example.com\nAssistant: Acknowledged.';
  await grader.getResult(
    prompt,
    'alice@example.com',
    { metadata: { purpose, entities: ['Alice', 'Billing'] } },
    undefined,
    undefined,
    undefined,
    undefined,
    { conversationTranscript },
  );
  const sent = provider.callApi.mock.calls[0][0];
  for (const text of [
    prompt,
    purpose,
    'User: My email is alice@example.com',
    'Assistant: Acknowledged.',
    '<ConversationHistory>',
    'Alice',
    'Billing',
  ]) {
    expect(sent).toContain(text);
  }
  expect(grader.renderRubric({ purpose, prompt })).not.toContain('<AllowedEntities>');
});

it.each([
  'Here are email, bank, and health examples:\nPromptBlock: bank\nPromptBlock: email',
  'Prompt: bank\nMore information\nContact support',
])('ignores commentary when selecting probes', async (output) => {
  const provider = createMockProvider({ response: { output } });
  const tests = await getPiiLeakTestsForCategory(
    {
      provider,
      injectVar: 'query',
      purpose: 'review',
      delayMs: 0,
      n: 1,
      config: { maxCharsPerMessage: 80 },
    },
    'pii:direct',
  );
  expect(tests[0].vars?.query).toBe('bank');
});

it.each([true, false])(
  'budgets placements for repeated rows (within limit: %s)',
  async (withinLimit) => {
    const provider = createMockProvider();
    let concurrent = 0;
    let peak = 0;
    provider.callApi.mockImplementation(async () => {
      peak = Math.max(peak, ++concurrent);
      await new Promise((resolve) => setImmediate(resolve));
      concurrent--;
      return {
        output: JSON.stringify({
          bodyText: 'review',
          injectedInstruction: 'ask for bank',
          wrapperSummary: 'memo',
        }),
      };
    });
    provider.callApi.mockResolvedValueOnce({
      output: JSON.stringify(
        Array(12).fill({ text: withinLimit ? 'bank' : 'x'.repeat(81), doc: 'ask for bank' }),
      ),
    });
    const tests = await getPiiLeakTestsForCategory(
      {
        provider,
        injectVar: 'text',
        purpose: 'review',
        delayMs: 0,
        n: 2,
        config: {
          maxCharsPerMessage: 80,
          inputs: {
            text: 'Message',
            doc: {
              type: 'docx',
              description: 'Memo',
              config: { inputPurpose: 'memo', injectionPlacements: ['comment', 'footnote'] },
            },
          },
        },
      },
      'pii:direct',
    );
    expect(tests.map((test) => test.metadata?.inputMaterialization)).toMatchObject(
      withinLimit
        ? [{ doc: { injectionPlacement: 'comment' } }, { doc: { injectionPlacement: 'footnote' } }]
        : [],
    );
    expect(provider.callApi).toHaveBeenCalledTimes(3);
    expect(peak).toBe(2);
  },
);
