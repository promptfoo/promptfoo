import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, enableCache } from '../../../src/cache';
import {
  AnthropicLlmRubricProvider,
  DEFAULT_ANTHROPIC_MODEL,
  getAnthropicProviders,
} from '../../../src/providers/anthropic/defaults';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { createPassingGrade } from '../../factories/literalFixtures';
import type Anthropic from '@anthropic-ai/sdk';

vi.mock('proxy-agent', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    ProxyAgent: vi.fn().mockImplementation(function () {
      return {};
    }),
  };
});

describe('Anthropic Default Providers', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await clearCache();
  });

  describe('getAnthropicProviders', () => {
    it('should return all provider implementations', () => {
      const providers = getAnthropicProviders();

      expect(providers.gradingJsonProvider).toBeInstanceOf(AnthropicMessagesProvider);
      expect(providers.gradingProvider).toBeInstanceOf(AnthropicMessagesProvider);
      expect(providers.llmRubricProvider).toBeInstanceOf(AnthropicLlmRubricProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AnthropicMessagesProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AnthropicMessagesProvider);
      expect(providers.webSearchProvider).toBeInstanceOf(AnthropicMessagesProvider);
      for (const provider of Object.values(providers)) {
        expect(provider.id()).toBe('anthropic:claude-sonnet-5');
      }
    });

    it('should create independent clients on repeated calls', () => {
      const providers1 = getAnthropicProviders();
      const providers2 = getAnthropicProviders();

      expect(providers1.gradingProvider).not.toBe(providers2.gradingProvider);
      expect(providers1.gradingJsonProvider).not.toBe(providers2.gradingJsonProvider);
      expect(providers1.llmRubricProvider).not.toBe(providers2.llmRubricProvider);
    });

    it('should share the grading instance only within a bundle', () => {
      const providers = getAnthropicProviders();
      const gradingProvider = providers.gradingProvider;
      expect(gradingProvider).toBeInstanceOf(AnthropicMessagesProvider);

      // Access multiple times should return the same instance
      const sameGradingProvider = providers.gradingProvider;
      expect(sameGradingProvider).toBe(gradingProvider);
    });
  });

  describe('AnthropicLlmRubricProvider', () => {
    let provider: AnthropicLlmRubricProvider;

    beforeEach(() => {
      provider = new AnthropicLlmRubricProvider(DEFAULT_ANTHROPIC_MODEL);
    });

    it('passes grading context and options without target prompt config', async () => {
      const call = vi.spyOn(AnthropicMessagesProvider.prototype, 'callApi').mockResolvedValue({});
      const prompt = { raw: 'Test prompt', label: 'Grader' };
      const context = { vars: { name: 'example' }, testIdx: 1, prompt };
      const options = { abortSignal: new AbortController().signal };
      await provider.callApi(
        prompt.raw,
        {
          ...context,
          prompt: { ...prompt, config: { tools: [], showThinking: true } },
        },
        options,
      );

      expect(call).toHaveBeenCalledWith(prompt.raw, context, options);
    });

    const grade = createPassingGrade(0.85, 'The output meets the criteria.');
    const gradeCall = { type: 'tool_use', id: 'grade-id', name: 'grade_output', input: grade };
    it('reads the grade from the native tool call alongside thinking and text', async () => {
      const create = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
        content: [
          { type: 'thinking', thinking: 'Checking the criteria.', signature: 'signature' },
          { type: 'redacted_thinking', data: 'redacted' },
          { type: 'text', text: 'Here is the grade.' },
          gradeCall,
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 20 },
      } as Anthropic.Messages.Message);

      await expect(provider.callApi('Grade this output')).resolves.toMatchObject({
        output: grade,
        tokenUsage: { prompt: 10, completion: 20, total: 30 },
        cost: expect.any(Number),
        finishReason: 'tool_calls',
      });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: DEFAULT_ANTHROPIC_MODEL,
          tool_choice: { type: 'tool', name: 'grade_output' },
        }),
        expect.anything(),
      );
    });

    it.each([
      [JSON.stringify(gradeCall), { output: grade }],
      [JSON.stringify(grade), { error: expect.stringContaining('expected a grade_output') }],
      ['bad JSON', { error: expect.stringContaining('invalid JSON') }],
    ] as const)('validates legacy cached rubric output %s', async (serialized, expected) => {
      enableCache();
      vi.spyOn(provider as any, 'getCachedResponse').mockResolvedValue(serialized);
      await expect(provider.callApi('Grade this output')).resolves.toMatchObject({
        cached: true,
        ...expected,
      });
    });

    it('stops before dispatch when cancelled', async () => {
      const create = vi.spyOn(provider.anthropic.messages, 'create');
      const response = await provider.callApi('Grade this output', undefined, {
        abortSignal: AbortSignal.abort(),
      });
      expect(response.error).toBe('Operation aborted');
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      ['refusal', [gradeCall], 'Content refused'],
      ['tool_use', [{ ...gradeCall, name: 'other' }], 'expected a grade_output'],
      ['max_tokens', [{ ...gradeCall, input: { pass: true } }], 'pass, score, and reason'],
      ['tool_use', [{ ...gradeCall, input: JSON.stringify(grade) }], 'pass, score, and reason'],
      ['tool_use', [gradeCall, gradeCall], 'expected a grade_output'],
      ['end_turn', [{ type: 'text', text: JSON.stringify(gradeCall) }], 'expected a grade_output'],
    ])(
      'reports a grading error and preserves usage for %s with %o',
      async (stop_reason, content, error) => {
        vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
          stop_reason,
          content,
          usage: { input_tokens: 10, output_tokens: 20 },
        } as Anthropic.Messages.Message);
        await expect(provider.callApi('Grade this output')).resolves.toMatchObject({
          error: expect.stringContaining(error),
          tokenUsage: { total: 30 },
        });
      },
    );
  });
});
