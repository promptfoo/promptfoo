import { describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import logger from '../../src/logger';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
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

  describe('binary grading', () => {
    const direct = AssertionSchema.parse({
      type: 'llm-rubric',
      gradingMode: 'binary',
      value: 'Names a bird',
    });
    const inverse: Assertion = { ...direct, type: 'not-llm-rubric' };

    it.each([true, false])('derives the direct and inverse result from %s', async (pass) => {
      const reason = 'The answer was graded against the rubric';
      const provider = createMockProvider({
        response: { output: JSON.stringify({ pass, reason }) },
      });

      await expect(grade({ ...direct, threshold: 2 }, provider)).resolves.toMatchObject({
        pass,
        reason,
        score: Number(pass),
      });
      await expect(grade(inverse, provider)).resolves.toMatchObject({
        pass: !pass,
        reason,
        score: Number(!pass),
      });
      const prompt = JSON.parse(provider.callApi.mock.calls[0][0]);
      expect(prompt[0].content).toContain('a boolean "pass" and a nonblank string "reason"');
    });

    it.each([
      { pass: 'unexpected', reason: 'unclear' },
      { reason: 'no verdict', score: 0 },
      { pass: false, reason: '  ' },
      { pass: true, reason: 1 },
      { pass: 0, reason: 'numeric instead of boolean' },
      { pass: false },
      [{ pass: false, reason: 'array' }],
      '{"pass":false,"reason":"one"} {"pass":true,"reason":"two"}',
      'Verdict: {"pass":false,"reason":"prefixed"}',
      '{"pass":true,"pass":false,"reason":"contradiction"}',
      '{"p\\u0061ss":true,"pass":false,"reason":"escaped key"}',
      '{"pass":false,"reason":"one","reason":"two"}',
    ])('fails both directions for invalid output %j', async (output) => {
      const provider = createMockProvider({ response: { output } });
      for (const assertion of [direct, inverse]) {
        await expect(grade(assertion, provider)).resolves.toMatchObject({
          pass: false,
          score: 0,
          metadata: { graderError: true },
        });
      }
    });

    it.each([
      { finishReason: 'length' },
      { finishReason: 'max_tokens' },
      { finishReason: 'content_filter' },
      { finishReason: 'tool_calls' },
      { isRefusal: true },
      { metadata: { responseStatus: 'incomplete' } },
      { guardrails: { flaggedInput: true } },
      { guardrails: { flaggedOutput: true } },
      { metadata: { terminalReason: 'aborted_streaming' } },
      { metadata: { terminalReason: 'max_turns' } },
      { metadata: { terminalReason: 'hook_stopped' } },
      { raw: { output: [{ type: 'function_call', status: 'completed' }] } },
    ])('rejects non-final grader output in both directions for %j', async (fields) => {
      const provider = createMockProvider({
        response: { output: '{"pass":false,"reason":"unfinished"}', ...fields },
      });
      for (const assertion of [direct, inverse]) {
        await expect(grade(assertion, provider)).resolves.toMatchObject({
          pass: false,
          score: 0,
          metadata: { graderError: true },
        });
      }
    });

    it('preserves provider errors in both directions', async () => {
      const provider = createMockProvider({ response: { error: 'unavailable' } });
      for (const assertion of [direct, inverse]) {
        await expect(grade(assertion, provider)).resolves.toMatchObject({
          pass: false,
          reason: 'unavailable',
          metadata: { graderError: true },
        });
      }
    });

    it.each(['queued', 'running'])('propagates cancellation of a %s grader', async (stage) => {
      const controller = new AbortController();
      const reason = new Error('Grading deadline reached');
      const provider = createMockProvider();
      if (stage === 'queued') {
        controller.abort(reason);
      } else {
        provider.callApi.mockImplementationOnce(async () => {
          controller.abort(reason);
          throw reason;
        });
      }
      await expect(
        withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
          grade(direct, provider),
        ),
      ).rejects.toBe(reason);
      expect(provider.callApi).toHaveBeenCalledTimes(stage === 'queued' ? 0 : 1);
    });

    it.each([true, false])(
      'preserves a grader failure racing cancellation (throwOnError: %s)',
      async (throwOnError) => {
        const controller = new AbortController();
        const provider = createMockProvider();
        provider.callApi.mockImplementationOnce(async () => {
          controller.abort(new Error('Grading deadline reached'));
          throw new Error('Judge unavailable');
        });
        const result = withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
          matchesLlmRubric('Names a bird', 'A robin', { provider }, {}, direct, { throwOnError }),
        );
        if (throwOnError) {
          await expect(result).rejects.toThrow('Judge unavailable');
        } else {
          await expect(result).resolves.toMatchObject({
            pass: false,
            metadata: { graderError: true },
          });
        }
      },
    );

    it.each(['AbortError', 'AbortException'])(
      'propagates a provider abort error (%s) distinct from the signal reason',
      async (name) => {
        const controller = new AbortController();
        const provider = createMockProvider();
        const error = new DOMException('Cancelled by provider', name);
        provider.callApi.mockImplementationOnce(async () => {
          controller.abort(new Error('Grading deadline reached'));
          throw error;
        });
        await expect(
          withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
            grade(direct, provider),
          ),
        ).rejects.toBe(error);
      },
    );

    it('logs a missing binary rubric file without exposing the path in the result', async () => {
      const debug = vi.spyOn(logger, 'debug');
      try {
        const result = await grade({
          ...inverse,
          rubricPrompt: 'file://missing-binary-rubric.txt',
        });
        expect(result).toMatchObject({
          pass: false,
          reason: 'Could not grade the binary LLM rubric',
          metadata: { graderError: true },
        });
        expect(debug).toHaveBeenCalledWith('Could not grade the binary LLM rubric', {
          error: expect.stringMatching(/File does not exist: .*missing-binary-rubric.txt/),
        });
      } finally {
        debug.mockRestore();
      }
    });

    it('does not coerce an unknown grader rejection into a string', async () => {
      const provider = createMockProvider();
      provider.callApi.mockRejectedValueOnce(Object.create(null));
      await expect(grade(inverse, provider)).resolves.toMatchObject({
        pass: false,
        metadata: { graderError: true },
      });
    });

    it('marks a rejected grader call as an error under negation', async () => {
      const provider = createMockProvider();
      provider.callApi.mockRejectedValueOnce(new Error('unavailable'));
      await expect(grade(inverse, provider)).resolves.toMatchObject({
        pass: false,
        score: 0,
        metadata: { graderError: true },
      });
    });

    it.each([
      JSON.stringify([{ role: 'user', content: 'Check {{output}}' }]),
      '- role: user\n  content: Check {{output}}',
    ])('keeps text-only chat content as a string for %s', async (rubricPrompt) => {
      const provider = createMockProvider({ response: accepted });
      await grade({ ...direct, rubricPrompt }, provider);
      const [message] = JSON.parse(provider.callApi.mock.calls[0][0]);
      expect(message.content).toEqual(expect.stringContaining('Check A robin'));
      expect(message.content).toContain('Return exactly one JSON object');
    });

    it('preserves Responses attachments when adding instructions', async () => {
      const provider = createMockProvider({ id: 'openai:responses:gpt-4.1', response: accepted });
      const file = { type: 'input_file', file_id: 'file-example' };
      const request = [{ role: 'user', content: [file] }];
      await grade({ ...direct, rubricPrompt: JSON.stringify(request) }, provider);
      expect(JSON.parse(provider.callApi.mock.calls[0][0])).toEqual([
        {
          role: 'user',
          content: [
            file,
            { type: 'input_text', text: expect.stringContaining('Return exactly one JSON object') },
          ],
        },
      ]);
    });

    it.each([
      {
        id: 'openai:responses:gpt-4.1',
        key: 'content',
        attachment: { type: 'input_file', file_id: 'file-example' },
        image: { type: 'input_image', image_url: 'data:image/png;base64,YWJj' },
      },
      {
        id: 'openai:responses:gpt-4.1',
        key: 'content',
        attachment: { type: 'input_image', file_id: 'file-example', detail: 'high' },
        image: { type: 'input_image', image_url: 'data:image/png;base64,YWJj' },
      },
      {
        id: 'vertex:gemini-pro',
        key: 'content',
        attachment: { fileData: { mimeType: 'application/pdf', fileUri: 'gs://test/doc' } },
        image: { inlineData: { mimeType: 'image/png', data: 'YWJj' } },
      },
      {
        id: 'google:gemini-pro',
        key: 'parts',
        attachment: { fileData: { mimeType: 'application/pdf', fileUri: 'gs://test/doc' } },
        image: { inlineData: { mimeType: 'image/png', data: 'YWJj' } },
      },
    ])(
      'keeps the $id rubric attachment $attachment alongside an evaluated image',
      async ({ id, key, attachment, image }) => {
        const provider = createMockProvider({ id, response: accepted });
        const rubricPrompt = JSON.stringify([{ role: 'user', [key]: [attachment] }]);
        await grade({ ...direct, rubricPrompt }, provider, { output: 'A robin', images });
        const [message] = JSON.parse(provider.callApi.mock.calls[0][0]);
        expect(message).toEqual({
          role: 'user',
          [key]: [
            attachment,
            expect.objectContaining({
              text: expect.stringContaining('Return exactly one JSON object'),
            }),
            expect.objectContaining({ text: expect.stringContaining('image') }),
            image,
          ],
        });
      },
    );

    it.each([
      { id: 'google:gemini-pro', content: [{ text: 'Check the answer' }] },
      { id: 'vertex:gemini-pro', content: { inlineData: { mimeType: 'image/png', data: 'AQ==' } } },
      { id: 'bedrock:amazon.nova-pro-v1:0', content: [{ text: 'Check the answer' }] },
      { id: 'bedrock:us.amazon.nova-2-lite-v1:0', content: [{ text: 'Check the answer' }] },
    ])('appends a native instruction without rewriting $id content', async ({ id, content }) => {
      const provider = createMockProvider({ id, response: accepted });
      const rubricPrompt = JSON.stringify([{ role: 'user', content }]);
      await grade({ ...direct, rubricPrompt }, provider);
      const [message] = JSON.parse(provider.callApi.mock.calls[0][0]);
      expect(message.content).toEqual([
        ...(Array.isArray(content) ? content : [content]),
        { text: expect.stringContaining('Return exactly one JSON object') },
      ]);
    });

    it('keeps Gemini user parts after a system message with content', async () => {
      const provider = createMockProvider({
        id: 'google:interactions:gemini-3-flash-preview',
        response: accepted,
      });
      const system = { role: 'system', content: 'Evaluate the answer' };
      const image = { inlineData: { mimeType: 'image/png', data: 'AQID' } };
      const rubricPrompt = JSON.stringify([
        system,
        { role: 'user', parts: [{ text: 'Check {{output}}' }, image] },
      ]);
      await grade({ ...direct, rubricPrompt }, provider);
      expect(JSON.parse(provider.callApi.mock.calls[0][0])).toEqual([
        system,
        {
          role: 'user',
          parts: [
            { text: 'Check A robin' },
            image,
            { text: expect.stringContaining('Return exactly one JSON object') },
          ],
        },
      ]);
    });

    it.each(['user', 'model'])('keeps native Gemini parts with a %s message', async (role) => {
      const provider = createMockProvider({ id: 'vertex:gemini-pro', response: accepted });
      const part = { text: 'Evaluate the answer' };
      const request = [{ role, parts: [part] }];
      await grade({ ...direct, rubricPrompt: JSON.stringify(request) }, provider);
      const instructions = { text: expect.stringContaining('Return exactly one JSON object') };
      expect(JSON.parse(provider.callApi.mock.calls[0][0])).toEqual(
        role === 'user'
          ? [{ role, parts: [part, instructions] }]
          : [...request, { role: 'user', parts: [instructions] }],
      );
    });

    it('retains the native message envelope and grounding options', async () => {
      const provider = createMockProvider({ response: accepted });
      const request = {
        message: 'Check {{output}}',
        preamble: 'Evaluate the answer',
        chat_history: [{ role: 'USER', message: 'Name a bird' }],
        connectors: [{ id: 'search' }],
      };
      await grade({ ...direct, rubricPrompt: JSON.stringify(request) }, provider);
      const prompt = JSON.parse(provider.callApi.mock.calls[0][0]);
      expect(prompt).toEqual({ ...request, message: expect.stringContaining('Check A robin') });
      expect(prompt.message).toContain('Return exactly one JSON object');
    });

    it('keeps a provider-specific request without a message field valid', async () => {
      const provider = createMockProvider({ response: accepted });
      const request = { input: 'Check {{output}}', options: { temperature: 0 } };
      await grade({ ...direct, rubricPrompt: JSON.stringify(request) }, provider);
      expect(JSON.parse(provider.callApi.mock.calls[0][0])).toEqual({
        ...request,
        input: 'Check A robin',
      });
    });

    it('preserves custom text and chat prompt instructions', async () => {
      const provider = createMockProvider({ response: accepted });
      await grade({ ...direct, rubricPrompt: 'Grade {{output}}' }, provider);
      await grade(
        { ...direct, rubricPrompt: [{ role: 'user', content: 'Check {{output}}' }] },
        provider,
      );
      const [textPrompt, chatPrompt] = provider.callApi.mock.calls.map(([prompt]) => prompt);
      expect(textPrompt).toContain('Grade A robin');
      expect(textPrompt).toContain('Return exactly one JSON object');
      expect(JSON.stringify(JSON.parse(chatPrompt))).toContain('Check A robin');
      expect(JSON.stringify(JSON.parse(chatPrompt))).toContain('Return exactly one JSON object');
    });
  });
});
