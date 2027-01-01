import { afterEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { AzureCompletionProvider } from '../../../src/providers/azure/completion';
import { maybeEmitAzureOpenAiWarning } from '../../../src/providers/azure/warnings';
import { HuggingfaceTextGenerationProvider } from '../../../src/providers/huggingface';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { OpenAiCompletionProvider } from '../../../src/providers/openai/completion';

import type { TestCase, TestSuite } from '../../../src/types/index';

describe('maybeEmitAzureOpenAiWarning', () => {
  const azureChat = new AzureChatCompletionProvider('chat');
  const azureCompletion = new AzureCompletionProvider('completion');
  const unrelated = new HuggingfaceTextGenerationProvider('other');
  const modelGraded: TestCase = { assert: [{ type: 'llm-rubric', value: 'be concise' }] };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { providers: [azureChat], test: { assert: [{ type: 'factuality' as const }] } },
    { providers: [unrelated, azureCompletion], test: modelGraded },
  ])('warns about an implicit grader for $test.assert.0.type', ({ providers, test }) => {
    const warn = vi.spyOn(logger, 'warn');
    expect(maybeEmitAzureOpenAiWarning({ providers, prompts: [] }, [test])).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(test.assert![0].type));
  });

  const grader = { provider: 'azure:grader' };
  const cases: {
    name: string;
    providers?: TestSuite['providers'];
    test?: TestCase;
    defaultTest?: TestSuite['defaultTest'];
  }[] = [
    { name: 'no Azure target', providers: [unrelated] },
    {
      name: 'OpenAI chat target',
      providers: [azureChat, new OpenAiChatCompletionProvider('chat')],
    },
    {
      name: 'OpenAI completion target',
      providers: [azureCompletion, new OpenAiCompletionProvider('completion')],
    },
    { name: 'deterministic assertion', test: { assert: [{ type: 'contains', value: 'ok' }] } },
    { name: 'default grader', defaultTest: { options: grader } },
    { name: 'test grader', test: { ...modelGraded, options: grader } },
    { name: 'assertion grader', test: { assert: [{ type: 'factuality', ...grader }] } },
  ];

  it.each(cases)(
    'suppresses the warning for $name',
    ({ providers = [azureChat], test = modelGraded, defaultTest }) => {
      const warn = vi.spyOn(logger, 'warn');
      expect(maybeEmitAzureOpenAiWarning({ prompts: [], providers, defaultTest }, [test])).toBe(
        false,
      );
      expect(warn).not.toHaveBeenCalled();
    },
  );
});
