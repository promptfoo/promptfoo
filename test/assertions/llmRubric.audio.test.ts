import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { clearCache, withCacheEnabled } from '../../src/cache';
import logger from '../../src/logger';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiLiveProvider } from '../../src/providers/openai/live';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';

import type { Assertion, ProviderResponse } from '../../src/types/index';

describe('llm-rubric audio grading', () => {
  const send = mockHttp('OPENAI_');
  const data = 'UklGRgAAAABXQVZF';
  const wrapped = data.replace(/.{4}/g, '$&\r\n');
  const audio = { data, format: 'wav', transcript: 'Hello.' };
  const voice = { output: 'Hello.', audio };
  const system = { role: 'system', content: 'Return a JSON grade.' };
  const text = 'Grade Hello. for The speaker sounds calm.';
  const calm = { pass: true, score: 0.9, reason: 'Calm.' };

  function grade(providerResponse: ProviderResponse, assertion: Partial<Assertion> = {}) {
    return runAssertion({
      assertion: { type: 'llm-rubric', value: 'The speaker sounds calm.', ...assertion },
      test: {
        options: {
          provider: 'openai:chat:gpt-audio-1.5',
          rubricPrompt: [system, { role: 'user', content: 'Grade {{output}} for {{rubric}}' }],
        },
      },
      providerResponse,
    });
  }

  function reply(verdict = calm) {
    return Response.json({
      choices: [{ message: { role: 'assistant', content: JSON.stringify(verdict) } }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    });
  }

  aroundEach((run) => withCacheEnabled(false, run));
  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    send.mockImplementation(async () => reply());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['gpt-4.1', 'voice-quality-judge', 'gpt-audio-1.5'],
    ['gpt-4o-audio-preview', 'voice-quality-judge'],
    ['gpt-4o-mini-audio-preview', 'voice-quality-judge'],
    ['gpt-audio-1.5', 'responses:voice-quality-judge'],
    ['gpt-audio-1.5', 'google:voice-quality-judge'],
  ])(
    'sends WAV using the effective Chat model for %s with alias %s',
    async (model, id, override?: string) => {
      const apiBaseUrl = model.endsWith('-preview')
        ? 'https://gateway.example.com/v1'
        : 'https://api.openai.com/v1';
      const provider = new OpenAiChatCompletionProvider(model, {
        id,
        config: {
          apiBaseUrl,
          modalities: ['text'],
          passthrough: override ? { model: override } : undefined,
        },
      });
      const result = await grade(voice, { provider });
      const [request] = send.mock.calls[0];
      expect(request.url).toBe(apiBaseUrl + '/chat/completions');
      expect(await request.json()).toMatchObject({
        model: override ?? model,
        modalities: ['text'],
        messages: [
          system,
          {
            role: 'user',
            content: expect.arrayContaining([
              { type: 'text', text },
              { type: 'input_audio', input_audio: { data, format: 'wav' } },
            ]),
          },
        ],
      });
      expect(result).toMatchObject({
        ...calm,
        tokensUsed: { total: 30 },
        metadata: { renderedGradingPromptAudio: true },
      });
      expect(result.metadata?.renderedGradingPrompt).not.toContain(data);
    },
  );

  it('caches the verdict for each MP3 by its bytes without including them in grading metadata', async () => {
    const clipped = { pass: false, score: 0.2, reason: 'Speech is clipped.' };
    send.mockResolvedValueOnce(reply(clipped));
    const first = { output: 'Hello.', audio: { ...audio, format: 'mp3', data: 'SUQzAQID' } };
    const second = { output: 'Hello.', audio: { ...first.audio, data: 'SUQzBAUG' } };
    await clearCache();
    await withCacheEnabled(true, async () => {
      await expect(grade(first)).resolves.toMatchObject(clipped);
      await expect(grade(second)).resolves.toMatchObject(calm);
      const replay = await grade(first);
      expect(replay).toMatchObject({
        ...clipped,
        tokensUsed: { cached: 30 },
        metadata: { cachedResponse: true, renderedGradingPromptAudio: true },
      });
      expect(JSON.stringify(replay)).not.toContain(first.audio.data);
    });
    expect(send).toHaveBeenCalledTimes(2);
    const bodies = await Promise.all(send.mock.calls.map(([request]) => request.json()));
    for (const [index, target] of [first, second].entries()) {
      expect(bodies[index].messages[1].content).toContainEqual({
        type: 'input_audio',
        input_audio: { data: target.audio.data, format: 'mp3' },
      });
    }
  });

  it.each([
    {
      label: 'no transcript',
      target: { output: data, isBase64: true, audio: { data, format: 'wav' } },
      expected: 'Grade [Audio output] for The speaker sounds calm.',
    },
    {
      label: 'wrapped audio',
      target: { output: data, isBase64: true, audio: { ...audio, data: wrapped } },
      expected: text,
    },
    { label: 'wrapped output', target: { output: wrapped, audio }, expected: text },
    {
      label: 'data URI',
      target: { output: 'data:audio/wav;base64,' + data, audio },
      expected: text,
    },
  ])('sends duplicate bytes only as audio ($label)', async ({ target, expected }) => {
    const result = await grade(target);
    const { messages } = await send.mock.calls[0][0].json();
    expect(messages[1].content[0]).toEqual({ type: 'text', text: expected });
    expect(messages[1].content).toContainEqual({
      type: 'input_audio',
      input_audio: { data, format: 'wav' },
    });
    expect(result.metadata?.renderedGradingPrompt).not.toContain(data);
  });

  it('allows line-wrapped audio at 20 MiB and rejects one decoded byte more', async () => {
    const provider = new OpenAiChatCompletionProvider('gpt-audio-1.5');
    const call = vi.spyOn(provider, 'callApi').mockResolvedValue({ output: '{"pass":true}' });
    const limit = 20 * 1024 * 1024;
    const data = Buffer.alloc(limit).toString('base64');
    const target = (data: string) => ({ output: 'Hello.', audio: { ...audio, data } });
    await expect(
      grade(target(data.replace(/.{76}/g, '$&\r\n')), { provider }),
    ).resolves.toMatchObject({ pass: true });
    expect(JSON.parse(call.mock.calls[0][0])[1].content).toContainEqual({
      type: 'input_audio',
      input_audio: { data, format: 'wav' },
    });
    const oversized = Buffer.alloc(limit + 1).toString('base64');
    await expect(grade(target(oversized), { provider })).rejects.toThrow('20 MiB');
    expect(call).toHaveBeenCalledOnce();
  });

  it.each([
    { provider: new OpenAiChatCompletionProvider('gpt-4.1'), audio: { transcript: 'Hello.' } },
    { provider: new OpenAiResponsesProvider('gpt-5.6'), audio: { transcript: 'Hello.' } },
    { provider: new OpenAiLiveProvider('gpt-live-1'), audio: { ...audio, format: 'mp3' } },
    { provider: new OpenAiLiveProvider('gpt-live-1'), audio },
  ])(
    'grades the transcript for $provider.modelName ($audio.format)',
    async ({ provider, audio }) => {
      const call = vi
        .spyOn(provider, 'callApi')
        .mockResolvedValue({ output: JSON.stringify(calm) });
      const warn = vi.spyOn(logger, 'warn');
      const result = await grade({ output: 'status: complete', audio }, { provider });
      expect(JSON.parse(call.mock.calls[0][0])[1].content).toBe(text);
      expect(call.mock.calls[0][1]?.vars.output).toBe('Hello.');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('grading the text output instead'),
        expect.objectContaining({ grader: expect.stringContaining(provider.id()) }),
      );
      expect(result).toMatchObject(calm);
      expect(result.metadata).not.toHaveProperty('renderedGradingPromptAudio');
    },
  );

  it('requests a text grade without requiring a modalities override', async () => {
    expect(await grade(voice)).toMatchObject(calm);
    expect((await send.mock.calls[0][0].json()).modalities).toEqual(['text']);
  });

  it('uses the custom grader audio hook once and requests a text verdict', async () => {
    const getAudioInputFormat = vi.fn(() => 'openai' as const);
    const provider = createMockProvider({
      getAudioInputFormat,
      response: { output: JSON.stringify(calm) },
    });
    expect(await grade(voice, { provider })).toMatchObject(calm);
    expect(getAudioInputFormat).toHaveBeenCalledOnce();
    const [prompt, context] = provider.callApi.mock.calls[0];
    expect(JSON.parse(prompt)[1].content).toContainEqual({
      type: 'input_audio',
      input_audio: { data, format: 'wav' },
    });
    expect(context?.prompt.config?.modalities).toEqual(['text']);
  });

  it.each([new OpenAiChatCompletionProvider('gpt-4.1'), new OpenAiResponsesProvider('gpt-5.6')])(
    'accepts separate text but not duplicate audio bytes without a transcript ($modelName)',
    async (provider) => {
      const call = vi
        .spyOn(provider, 'callApi')
        .mockResolvedValue({ output: JSON.stringify(calm) });
      const audio = { data, format: 'wav' };
      expect(await grade({ output: 'Hello.', audio }, { provider })).toMatchObject(calm);
      expect(JSON.parse(call.mock.calls[0][0])[1].content).toBe(text);
      await expect(grade({ output: data, isBase64: true, audio }, { provider })).rejects.toThrow(
        'no transcript or usable text',
      );
      expect(call).toHaveBeenCalledOnce();
    },
  );

  const blobRef = {
    hash: 'a'.repeat(64),
    uri: 'promptfoo://blob/' + 'a'.repeat(64),
    provider: 'filesystem',
    mimeType: 'audio/wav',
    sizeBytes: 12,
  };
  const status = 'Generated 42 characters of speech';
  it.each([
    { output: 'status: complete', audio },
    { output: '', audio },
    { output: '   ', audio },
    { output: 'status: complete', audio: { blobRef, transcript: 'Hello.' } },
    { output: '', audio: { data, transcript: status } },
  ])('prefers the transcript when the output is "$output"', async ({ output, audio }) => {
    const provider = createMockProvider({ response: { output: JSON.stringify(calm) } });
    expect(await grade({ output, audio }, { provider })).toMatchObject(calm);
    const [prompt, context] = provider.callApi.mock.calls[0];
    expect(JSON.parse(prompt)[1].content).toBe(
      'Grade ' + audio.transcript + ' for The speaker sounds calm.',
    );
    expect(context?.vars.output).toBe(audio.transcript);
  });

  it.each([
    { output: '', audio: { data } },
    { output: '   ', audio: { data } },
    { output: '', audio: { data, transcript: '   ' } },
    { output: '  [Audio output]  ', audio: { data } },
    { output: '', audio: { blobRef } },
    { output: status, audio: { blobRef } },
    { output: status + ' (streaming)', audio: { blobRef } },
  ])('rejects "$output" without usable evidence before calling a text grader', async (target) => {
    const provider = new OpenAiChatCompletionProvider('gpt-4.1');
    const call = vi.spyOn(provider, 'callApi');
    await expect(grade(target, { provider })).rejects.toThrow('no transcript or usable text');
    expect(call).not.toHaveBeenCalled();
  });

  it('grades transformed text without attaching the original audio', async () => {
    const result = await grade(voice, {
      value: 'Contains hello',
      transform: 'output.toLowerCase()',
    });
    const { messages } = await send.mock.calls[0][0].json();
    expect(messages[1]).toEqual({ role: 'user', content: 'Grade hello. for Contains hello' });
    expect(result.metadata).not.toHaveProperty('renderedGradingPromptAudio');
  });

  it.each([
    [{ format: 'wav' }, 'valid base64'],
    [{ ...audio, data: 'not base64!' }, 'valid base64'],
    [{ ...audio, format: 'pcm16' }, 'WAV or MP3'],
    [{ ...audio, format: undefined }, 'WAV or MP3'],
    [{ ...audio, data: 'promptfoo://blob/' + 'a'.repeat(64) }, 'blob references'],
  ] as const)('rejects %j before contacting the grader', async (audio, error) => {
    await expect(grade({ output: 'Hello.', audio }, { type: 'not-llm-rubric' })).rejects.toThrow(
      error,
    );
    expect(send).not.toHaveBeenCalled();
  });
});
