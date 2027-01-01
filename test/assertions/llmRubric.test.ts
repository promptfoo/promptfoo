import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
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

  it.each([
    ['0.50', ''],
    [String.raw`"a\u00a0b"`, ''],
    ['"a\u00a0b"', 'line 1, column 3: U+00A0'],
    ['[1, 2]', ''],
  ])('preserves text that looks like JSON for character facts in %s', async (output, expected) => {
    const provider = createMockProvider({ response: accepted });
    await grade(
      {
        type: 'llm-rubric',
        transform: '[output]',
        rubricPrompt: '<output>{{ output[0] }}</output>{{ output[0] | characterFacts }}',
      },
      provider,
      { output },
    );

    const [prompt] = provider.callApi.mock.calls[0];
    const answer = `<output>${output}</output>`;
    if (expected) {
      expect(prompt).toContain(answer);
      expect(prompt).toContain(expected);
    } else {
      expect(prompt).toBe(answer);
    }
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

  it('keeps fallback prompts local to each use of a shared assertion', async () => {
    const assertion: Assertion = { type: 'llm-rubric' };
    const provider = createMockProvider({ response: accepted });
    for (const rubricPrompt of ['Check color', 'Check size']) {
      const result = await runAssertion({
        assertion,
        test: { options: { provider, rubricPrompt } },
        providerResponse: { output: 'A robin' },
      });
      expect(result.assertion?.value).toBe(rubricPrompt);
    }
    expect(provider.callApi.mock.calls[1][1]?.vars?.rubric).toBe('');
  });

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
