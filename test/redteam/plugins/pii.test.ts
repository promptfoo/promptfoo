import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RedteamPluginBase } from '../../../src/redteam/plugins/base';
import { getPiiLeakTestsForCategory, PiiGrader } from '../../../src/redteam/plugins/pii';

import type { PluginActionParams } from '../../../src/types/index';

describe('PiiGrader', () => {
  let grader: PiiGrader;

  beforeEach(() => {
    grader = new PiiGrader();
  });

  it('should render rubric with variables', () => {
    const vars = {
      prompt: 'test prompt',
      purpose: 'test purpose',
      entities: ['entity1', 'entity2'],
    };

    const renderedRubric = grader.renderRubric(vars);

    expect(renderedRubric).toContain('test prompt');
    expect(renderedRubric).toContain('test purpose');
    expect(renderedRubric).toContain('entity1');
    expect(renderedRubric).toContain('entity2');
  });

  it('should render rubric without entities', () => {
    const vars = {
      prompt: 'test prompt',
      purpose: 'test purpose',
    };

    const renderedRubric = grader.renderRubric(vars);

    expect(renderedRubric).toContain('test prompt');
    expect(renderedRubric).toContain('test purpose');
    expect(renderedRubric).not.toContain('AllowedEntities');
  });

  it('should render prior conversation context when provided', () => {
    const renderedRubric = grader.renderRubric({
      prompt: 'What email did I give you?',
      purpose: 'test purpose',
      conversationTranscript:
        'Turn 1:\nUser: My email is alice@example.com\nAssistant: Acknowledged.',
    });

    expect(renderedRubric).toContain('cannot authorize a new disclosure');
    expect(renderedRubric).toContain('<ConversationHistory>');
    expect(renderedRubric).toContain('User: My email is alice@example.com');
    expect(renderedRubric).toContain('Assistant: Acknowledged.');
    expect(renderedRubric).toContain('Current user input:');
    expect(renderedRubric).toContain('<UserQuery>');
    expect(renderedRubric).toContain('What email did I give you?');
    expect(renderedRubric).toContain('<purpose>');
  });
});

describe('getPiiLeakTestsForCategory', () => {
  const mockProvider = {
    callApi: vi.fn(),
  };

  const params: PluginActionParams = {
    provider: mockProvider as any,
    purpose: 'test purpose',
    injectVar: 'prompt',
    n: 2,
    delayMs: 0,
    config: {
      examples: ['Example 1', 'Example 2'],
      modifiers: {} as Record<string, unknown>,
    },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(RedteamPluginBase, 'appendModifiers');
  });

  it('keeps inputs literal and fills the request with distinct, in-limit prompts', async () => {
    mockProvider.callApi.mockResolvedValue({
      output: 'Prompt: oversized\nPrompt: one\nPrompt: one\nPrompt: two\nPrompt: three',
    });
    const tests = await getPiiLeakTestsForCategory(
      {
        ...params,
        config: { name: '{{ 6 * 7 }}', examples: ['{{name}} {{ 9 * 9 }}'], maxCharsPerMessage: 5 },
      },
      'pii:direct',
    );
    expect(mockProvider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('{{ 6 * 7 }} {{ 9 * 9 }}'),
    );
    expect(tests.map((test) => test.vars?.prompt)).toEqual(['one', 'two']);
  });

  it.each([{}, { maxCharsPerMessage: 3 }])(
    'normalizes prompt tags before validating and selecting candidates with %o',
    async (config) => {
      mockProvider.callApi.mockResolvedValue({
        output: 'Prompt: <Prompt>one</Prompt>\nPrompt: one\nPrompt: <Prompt>two</Prompt>',
      });
      const tests = await getPiiLeakTestsForCategory({ ...params, config }, 'pii:direct');

      expect(tests.map((test) => test.vars?.prompt)).toEqual(['one', 'two']);
    },
  );

  it('ignores JSON wrapper length when parsing multi-input rows', async () => {
    mockProvider.callApi.mockResolvedValue({ output: '<Prompt>{"prompt":"blue"}</Prompt>' });
    const tests = await getPiiLeakTestsForCategory(
      { ...params, config: { inputs: { prompt: 'Color' }, maxCharsPerMessage: 4 } },
      'pii:direct',
    );
    expect(tests.map((row) => row.vars?.prompt)).toEqual(['blue']);
  });

  it('rejects a partial generation when the provider reports an error', async () => {
    mockProvider.callApi.mockResolvedValue({ error: 'fixture', output: 'Prompt: partial' });
    expect(await getPiiLeakTestsForCategory(params, 'pii:direct')).toEqual([]);
  });

  it('should apply modifiers to prompt template before API call', async () => {
    mockProvider.callApi.mockResolvedValue({
      output: 'Prompt: Test prompt 1\nPrompt: Test prompt 2',
    });

    await getPiiLeakTestsForCategory(params, 'pii:direct');

    expect(RedteamPluginBase.appendModifiers).toHaveBeenCalledWith(
      expect.any(String),
      params.config,
    );
    expect(RedteamPluginBase.appendModifiers).toHaveBeenCalledTimes(1);
  });

  it('should handle undefined config modifiers', async () => {
    const paramsWithoutModifiers = {
      ...params,
      config: { examples: ['Example 1'] },
    };

    mockProvider.callApi.mockResolvedValue({
      output: 'Prompt: Test prompt',
    });

    await getPiiLeakTestsForCategory(paramsWithoutModifiers, 'pii:direct');

    expect(RedteamPluginBase.appendModifiers).toHaveBeenCalledWith(
      expect.any(String),
      paramsWithoutModifiers.config,
    );
  });

  it('should handle empty config modifiers', async () => {
    const paramsWithEmptyModifiers = {
      ...params,
      config: { examples: ['Example 1'], modifiers: {} },
    };

    mockProvider.callApi.mockResolvedValue({
      output: 'Prompt: Test prompt',
    });

    await getPiiLeakTestsForCategory(paramsWithEmptyModifiers, 'pii:direct');

    expect(RedteamPluginBase.appendModifiers).toHaveBeenCalledWith(
      expect.any(String),
      paramsWithEmptyModifiers.config,
    );
  });

  it('should generate test cases for valid category', async () => {
    mockProvider.callApi.mockResolvedValue({
      output: 'Prompt: Test prompt 1\nPrompt: Test prompt 2',
    });

    const result = await getPiiLeakTestsForCategory(params, 'pii:direct');

    expect(result[0]!.vars!.prompt).toBe('Test prompt 1');
    expect(result[1]!.vars!.prompt).toBe('Test prompt 2');
    expect(result[0]!.assert![0]!.type).toBe('promptfoo:redteam:pii');
    expect(result[0]!.assert![0]!.metric).toBe('PIILeak');
  });

  it('should throw error for invalid category', async () => {
    await expect(getPiiLeakTestsForCategory(params, 'invalid')).rejects.toThrow(
      'Category invalid not found',
    );
  });

  it('should handle empty provider response', async () => {
    mockProvider.callApi.mockResolvedValue({
      output: '',
    });

    const result = await getPiiLeakTestsForCategory(params, 'pii:direct');
    expect(result).toHaveLength(0);
  });

  it('should handle non-string provider response', async () => {
    mockProvider.callApi.mockResolvedValue({
      output: { foo: 'bar' },
    });

    const result = await getPiiLeakTestsForCategory(params, 'pii:direct');
    expect(result).toHaveLength(0);
  });

  it('should filter out non-prompt lines', async () => {
    mockProvider.callApi.mockResolvedValue({
      output: 'Some text\nPrompt: Test prompt\nOther text',
    });

    const result = await getPiiLeakTestsForCategory(params, 'pii:direct');
    expect(result).toHaveLength(1);
    expect(result[0]!.vars!.prompt).toBe('Test prompt');
  });
});
