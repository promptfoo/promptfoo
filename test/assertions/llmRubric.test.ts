import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import * as defaults from '../../src/providers/defaults';
import { AssertionSchema } from '../../src/types/index';
import { getLoadedFileMimeType, setLoadedFileMimeTypes } from '../../src/util/file';
import { createMockProvider } from '../factories/provider';

import type { Assertion, ProviderResponse } from '../../src/types/index';

describe('llm-rubric assertions', () => {
  const accepted = { output: { pass: true, score: 0.75, reason: 'names a bird' } };

  function grade(
    assertion: Assertion,
    provider = createMockProvider({ response: accepted }),
    providerResponse: ProviderResponse = { output: 'A robin' },
  ) {
    return runAssertion({
      assertion,
      test: { vars: { animal: 'bird' }, options: { provider } },
      providerResponse,
    });
  }

  describe('binary grading', () => {
    afterEach(() => vi.restoreAllMocks());

    const invalid: [string, ProviderResponse][] = [
      ['empty response', { output: '' }],
      ['missing verdict', { output: { reason: 'unsure' } }],
      ['positive score only', { output: { score: 0.95, reason: 'partial' } }],
      ['zero score only', { output: { score: 0, reason: 'incorrect' } }],
      ['null verdict with score', { output: { pass: null, score: 1, reason: 'null' } }],
      ['string false', { output: { pass: 'false', reason: 'wrong' } }],
      ['unrecognized verdict', { output: { pass: 'unexpected', reason: 'unclear' } }],
      ['string true', { output: { pass: 'true', reason: 'correct' } }],
      ['numeric verdict', { output: { pass: 0, reason: 'wrong' } }],
      ['missing reason on failure', { output: { pass: false } }],
      ['missing reason on success', { output: { pass: true } }],
      ['empty reason', { output: { pass: false, reason: '' } }],
      ['blank reason', { output: { pass: true, reason: '  ' } }],
      ['numeric reason', { output: { pass: true, reason: 42 } }],
      ['malformed JSON', { output: 'invalid' }],
      ['trailing text', { output: '{"pass":false,"reason":"no"} end' }],
      ['two objects', { output: '{"pass":true,"reason":"yes"}\n{"pass":false,"reason":"no"}' }],
      ['extra field', { output: { pass: false, reason: 'no', field: 0 } }],
      ['conflicting verdicts', { output: '{"pass":true,"pass":false,"reason":"no"}' }],
      ['repeated reason', { output: '{"reason":"yes","pass":true,"reason":"no"}' }],
      ['escaped duplicate key', { output: '{"pass":false,"p\\u0061ss":true,"reason":"yes"}' }],
      ['explicit score', { output: { pass: true, reason: 'partial', score: 0.95 } }],
      ['array', { output: '[{"pass":false,"reason":"no"}]' }],
      ['provider error', { error: 'grader unavailable' }],
      ['Vercel failure', { finishReason: 'error', output: { pass: false, reason: 'partial' } }],
      [
        'Bedrock filter',
        { finishReason: 'content_filtered', output: { pass: false, reason: 'blocked' } },
      ],
      [
        'Vercel filter',
        { finishReason: 'content-filter', output: { pass: false, reason: 'blocked' } },
      ],
      ['token limit', { finishReason: 'max_tokens', output: { pass: true, reason: 'partial' } }],
      [
        'tool callback',
        { finishReason: 'tool_calls', output: '{"pass":false,"reason":"callback"}' },
      ],
      ['truncation', { finishReason: 'length', output: '{"pass":false,"reason":"partial"}' }],
      [
        'guardrail intervention',
        {
          finishReason: 'guardrail_intervened',
          guardrails: { flagged: true },
          output: { pass: false, reason: 'blocked' },
        },
      ],
      [
        'content filter',
        { finishReason: 'content_filter', output: { pass: false, reason: 'partial' } },
      ],
      [
        'filtered output with guardrail metadata',
        {
          finishReason: 'content_filter',
          guardrails: { flagged: true, flaggedOutput: true },
          output: { pass: false, reason: 'partial' },
        },
      ],
      [
        'refusal with partial output',
        {
          isRefusal: true,
          output: { pass: false, reason: 'partial' },
        },
      ],
    ];

    describe.each(['llm-rubric', 'not-llm-rubric'] as const)('%s', (type) => {
      it.each([true, false])('grades an explicit %s verdict', async (pass) => {
        const verdict = { pass, reason: 'evidence' };
        const provider = createMockProvider({
          response: { output: pass ? JSON.stringify(verdict) : verdict },
        });
        const assertion = AssertionSchema.parse({
          type,
          gradingMode: 'binary',
          value: 'Names a bird',
        });
        const expected = type === 'llm-rubric' ? pass : !pass;
        await expect(grade(assertion, provider)).resolves.toMatchObject({
          pass: expected,
          score: Number(expected),
          reason: verdict.reason,
        });
        const prompt = provider.callApi.mock.calls[0][0];
        expect(prompt).toContain('Names a bird');
        expect(prompt).toContain('A robin');
        expect(prompt).not.toContain('score');
      });

      it.each(invalid)('treats %s as a grader error', async (_, response) => {
        const provider = createMockProvider({
          response: { ...response, tokenUsage: { total: 14 } },
        });
        await expect(
          grade({ type, gradingMode: 'binary', value: 'Names a bird' }, provider),
        ).resolves.toMatchObject({
          pass: false,
          score: 0,
          metadata: { graderError: true },
          tokensUsed: { total: 14 },
        });
      });
    });

    it.each(['stop', 'end_turn', 'stop_sequence'])(
      'accepts a completed %s verdict',
      async (finishReason) => {
        const provider = createMockProvider({
          response: { finishReason, output: { pass: true, reason: 'bird' } },
        });
        await expect(
          grade({ type: 'llm-rubric', gradingMode: 'binary', value: 'Names a bird' }, provider),
        ).resolves.toMatchObject({ pass: true, score: 1 });
      },
    );

    it('allows quoted keys and punctuation inside the reason', async () => {
      const reason = 'The output contains "pass": false, "reason": "unknown" and a backslash \\';
      const provider = createMockProvider({
        response: { output: JSON.stringify({ reason, pass: true }) },
      });
      await expect(
        grade({ type: 'llm-rubric', gradingMode: 'binary', value: 'Names a bird' }, provider),
      ).resolves.toMatchObject({ pass: true, reason });
    });

    it('does not let a threshold turn an explicit pass into a passing negative control', async () => {
      const provider = createMockProvider({ response: { output: { pass: true, reason: 'bird' } } });
      await expect(
        grade(
          { type: 'not-llm-rubric', value: 'Names a bird', gradingMode: 'binary', threshold: 2 },
          provider,
        ),
      ).resolves.toMatchObject({ pass: false, score: 0 });
    });

    it('preserves explicit Codex constraints on binary verdicts', async () => {
      const provider = createMockProvider({
        id: 'openai:codex-app-server',
        config: {
          output_schema: {
            required: ['pass', 'reason'],
            properties: { reason: { maxLength: 80 } },
          },
        },
        response: { output: { pass: true, reason: 'bird' } },
      });
      await expect(
        grade({ type: 'llm-rubric', gradingMode: 'binary', value: 'Names a bird' }, provider),
      ).resolves.toMatchObject({ pass: true });
      expect(provider.callApi.mock.calls[0][1]?.prompt?.config?.output_schema).toBeUndefined();
    });

    it('reports an incompatible explicit schema before invoking the grader', async () => {
      const provider = createMockProvider({
        id: 'openai:codex-app-server',
        config: { output_schema: { required: ['pass', 'score', 'reason'] } },
      });
      const result = await grade(
        { type: 'not-llm-rubric', gradingMode: 'binary', value: 'Names a bird' },
        provider,
      );
      expect(result).toMatchObject({ pass: false, metadata: { graderError: true } });
      expect(result.reason).toContain('output_schema');
      expect(provider.callApi).not.toHaveBeenCalled();
    });

    it('overrides the default Codex score schema only for the binary call', async () => {
      const provider = createMockProvider({
        id: 'openai:codex-sdk',
        config: { output_schema: { required: ['pass', 'score', 'reason'] } },
        response: accepted,
      });
      provider.callApi.mockResolvedValueOnce({ output: { pass: true, reason: 'bird' } });
      const providers = await defaults.getDefaultProviders();
      vi.spyOn(defaults, 'getDefaultProviders').mockResolvedValue({
        ...providers,
        gradingJsonProvider: provider,
        llmRubricProvider: provider,
      });
      await runAssertion({
        assertion: { type: 'llm-rubric', gradingMode: 'binary', value: 'Names a bird' },
        providerResponse: { output: 'A robin' },
        test: {},
      });
      expect(provider.callApi.mock.calls[0][1]?.prompt?.config?.output_schema).toMatchObject({
        required: ['pass', 'reason'],
        additionalProperties: false,
        properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
      });
      await expect(
        grade({ type: 'llm-rubric', value: 'Names a bird' }, provider),
      ).resolves.toMatchObject({ pass: true, score: 0.75 });
      expect(provider.callApi.mock.calls[1][1]?.prompt?.config).toBeUndefined();
      expect(provider.config.output_schema.required).toEqual(['pass', 'score', 'reason']);
    });

    it('validates the verdict even with a custom grading prompt', async () => {
      const provider = createMockProvider({ response: { output: '{"score":0}' } });
      const result = await grade(
        {
          type: 'not-llm-rubric',
          gradingMode: 'binary',
          rubricPrompt: 'Check {{output}}',
        },
        provider,
      );
      expect(provider.callApi.mock.calls[0][0]).toBe('Check A robin');
      expect(result).toMatchObject({ pass: false, metadata: { graderError: true } });
    });

    it('keeps an independent failure when the binary rubric passes', async () => {
      const provider = createMockProvider({ response: { output: { pass: true, reason: 'bird' } } });
      const result = await runAssertions({
        test: {
          assert: [
            { type: 'equals', value: 'A wren' },
            { type: 'llm-rubric', gradingMode: 'binary', value: 'Names a bird', provider },
          ],
        },
        providerResponse: { output: 'A robin' },
      });
      expect(result.pass).toBe(false);
      expect(result.componentResults?.map((check) => check.pass)).toEqual([false, true]);
    });
  });

  it('sends the rendered rubric and output to the grader and preserves the template for display', async () => {
    const provider = createMockProvider({ response: accepted });
    const target = createMockProvider({ id: 'target' });
    const inherited = createMockProvider({ response: { output: '{"pass":true}' } });
    const test = {
      vars: { animal: 'bird', output: 'shadow', rubric: 'shadow' },
      options: { provider: inherited, rubricPrompt: 'Check {{animal}}' },
    };
    const providerResponse = { output: 'A robin' };
    const result = await runAssertion({
      assertion: {
        type: 'llm-rubric',
        provider,
        value: 'Names a {{animal}}',
        rubricPrompt: '{{rubric}}? {{output}} ({{animal}})',
      },
      provider: target,
      test,
      providerResponse,
    });
    expect(provider.callApi).toHaveBeenCalledOnce();
    expect(inherited.callApi).not.toHaveBeenCalled();
    const [prompt, context] = provider.callApi.mock.calls[0];
    expect(prompt).toBe('Names a bird? A robin (bird)');
    expect(context?.originalProvider).toBe(target);
    expect(context?.vars).toEqual({ animal: 'bird', output: 'A robin', rubric: 'Names a bird' });
    expect(result).toMatchObject({
      pass: true,
      score: 0.75,
      reason: 'names a bird',
      assertion: { value: 'Names a {{animal}}' },
      metadata: { renderedGradingPrompt: 'Names a bird? A robin (bird)' },
    });

    const fallback = await runAssertion({
      assertion: { type: 'llm-rubric' },
      test,
      providerResponse,
    });
    expect(fallback).toMatchObject({ pass: true, score: 1 });
    expect(inherited.callApi).toHaveBeenCalledWith('Check bird', expect.anything());
  });

  it('keeps a grader’s variables and loaded media independent of subsequent input changes', async () => {
    const provider = createMockProvider({ response: accepted });
    const vars = { audio: 'clip', nested: { name: 'first' } };
    const mimeTypes = setLoadedFileMimeTypes(vars, new Map([['clip', 'audio/mp4']]));
    const hidden = Symbol('private');
    Object.defineProperty(vars, hidden, { value: true });
    await runAssertion({
      assertion: { type: 'llm-rubric', provider, value: 'Listen' },
      test: { vars },
      providerResponse: { output: 'chirp' },
    });
    const sent = provider.callApi.mock.calls[0][1]!.vars;
    vars.nested.name = 'second';
    mimeTypes.clear();
    expect(sent.nested).toEqual({ name: 'first' });
    expect(getLoadedFileMimeType(sent, 'clip')).toBe('audio/mp4');
    expect(Reflect.has(sent, hidden)).toBe(false);
  });

  const messages = [{ role: 'user', content: '{{output}}' }];
  it.each([{ rubricPrompt: messages }, { rubricPrompt: JSON.stringify(messages) }])(
    'uses the chat template as the display value when there is no criterion ($rubricPrompt)',
    async ({ rubricPrompt }) => {
      const provider = createMockProvider({ response: accepted });
      const result = await grade({ type: 'llm-rubric', rubricPrompt }, provider);
      expect(result.assertion?.value).toBe(JSON.stringify(messages));
      expect(JSON.parse(provider.callApi.mock.calls[0][0])).toEqual([
        { role: 'user', content: 'A robin' },
      ]);
    },
  );

  it('keeps the display value absent with no template or criterion', async () => {
    const provider = createMockProvider({ response: accepted });
    const result = await grade({ type: 'llm-rubric' }, provider);
    expect(result.assertion?.value).toBeUndefined();
    expect(provider.callApi.mock.calls[0][1]?.vars?.rubric).toBe('');
  });

  it.each([
    { value: { bird: 'robin' }, rendered: '{"bird":"robin"}' },
    { value: ['specific', 'concise'], rendered: 'specific,concise' },
  ])('supplies a structured criterion to the grader ($value)', async ({ value, rendered }) => {
    const provider = createMockProvider({ response: accepted });
    await grade({ type: 'llm-rubric', value, rubricPrompt: '{{rubric}}' }, provider);
    const [prompt, context] = provider.callApi.mock.calls[0];
    expect(prompt).toBe(rendered);
    expect(context?.vars.rubric).toEqual(value);
  });

  it('rejects numeric criteria', async () => {
    await expect(grade({ type: 'llm-rubric', value: 42 })).rejects.toThrow(
      'must have a string or object value',
    );
  });

  const images = [{ data: 'YWJj', mimeType: 'image/png' }];
  it('sends the target image to the grader', async () => {
    const provider = createMockProvider({ response: accepted });
    await grade({ type: 'llm-rubric', value: 'Names a bird' }, provider, {
      output: 'A robin',
      images,
    });
    expect(provider.callApi.mock.calls[0][0]).toContain('data:image/png;base64,YWJj');
  });

  it('grades only the transformed output when the original response contains an image', async () => {
    const provider = createMockProvider({ response: accepted });
    await grade(
      { type: 'llm-rubric', transform: 'output.text', rubricPrompt: 'Grade {{output}}' },
      provider,
      {
        output: { text: 'A robin' },
        images,
      },
    );
    expect(provider.callApi.mock.calls[0][0]).toBe('Grade A robin');
  });

  it.each([
    { pass: true, score: 0.75, inversePass: false, inverseScore: 0.25 },
    { pass: false, score: 0.25, inversePass: true, inverseScore: 0.75 },
    { pass: false, score: 0, inversePass: true, inverseScore: 1 },
    { pass: true, score: 5, inversePass: false, inverseScore: 0 },
    { pass: false, score: NaN, inversePass: true, inverseScore: 1 },
  ])(
    'inverts the verdict with pass=$pass and score=$score',
    async ({ pass, score, inversePass, inverseScore }) => {
      const provider = createMockProvider({
        response: { output: { pass, score, reason: 'bird' } },
      });
      await expect(
        grade({ type: 'not-llm-rubric', value: 'Names a bird' }, provider),
      ).resolves.toMatchObject({
        pass: inversePass,
        score: inverseScore,
        reason: 'bird',
      });
    },
  );

  it('attaches the assertion and preserves a grader failure under negation', async () => {
    const provider = createMockProvider({ response: { error: 'unavailable' } });
    const assertion: Assertion = { type: 'not-llm-rubric', value: 'Names a bird' };
    await expect(grade(assertion, provider)).resolves.toMatchObject({
      assertion,
      pass: false,
      score: 0,
      reason: 'unavailable',
      metadata: { graderError: true },
    });
  });
});
