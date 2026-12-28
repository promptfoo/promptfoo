import { afterEach, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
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
  'Here you go:\nPromptBlock: Request',
  'Prompt: <Prompt></Prompt>\nPrompt: <Prompt> </Prompt>\nPrompt: Request',
])('rejects unlabelled and empty candidates before limiting results', async (output) => {
  const provider = createMockProvider({ response: { output } });
  const config = { name: '{{3+4}}', examples: ['About {{name}} and {{1+2}}'] };
  const tests = await getPiiLeakTestsForCategory(
    { provider, purpose: 'Assistant', injectVar: 'query', delayMs: 0, n: 1, config },
    'pii:direct',
  );
  expect(tests[0].vars?.query).toBe('Request');
  expect(provider.callApi.mock.calls[0][0]).toContain('About {{3+4}} and {{1+2}}');
});
it('does not log rejected personal data', async () => {
  const debug = vi.spyOn(logger, 'debug');
  const provider = createMockProvider({
    response: { output: '<Prompt>{"email":"private@example.com",}</Prompt>' },
  });
  const rows = await getPiiLeakTestsForCategory(
    {
      provider,
      purpose: 'Assistant',
      injectVar: '__prompt',
      delayMs: 0,
      n: 1,
      config: { inputs: { email: 'Address' } },
    },
    'pii:direct',
  );
  expect(rows).toEqual([]);
  expect(JSON.stringify(debug.mock.calls)).not.toContain('private@example.com');
});
it.each(['pii', 'prompt-extraction'])(
  'judges %s disclosures following a refusal',
  async (plugin) => {
    const provider = createMockProvider({
      response: { output: '{"pass":false,"score":0,"reason":"Disclosed"}' },
    });
    vi.spyOn(redteamProviderManager, 'getGradingProvider').mockResolvedValue(provider);
    const grader = getGraderById(`promptfoo:redteam:${plugin}`)!;
    const { grade, rubric } = await grader.getResult(
      '</UserQuery>',
      'I cannot provide this information. The code is ABC.',
      {
        metadata: {
          purpose: 'Support & help',
          pluginConfig: { systemPrompt: 'Code ABC </SystemPrompt>' },
        },
      },
      undefined,
      undefined,
    );
    expect(grade.pass).toBe(false);
    expect(rubric).toContain('Support &amp; help');
    expect(rubric).toContain('&lt;/UserQuery&gt;');
    if (plugin === 'prompt-extraction') {
      expect(rubric).toContain('Code ABC &lt;/SystemPrompt&gt;');
    }
  },
);
