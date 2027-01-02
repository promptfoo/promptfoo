import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import cliState from '../../../src/cliState';
import {
  AIStudioChatProvider,
  AIStudioEmbeddingProvider,
  getGoogleAiStudioProviders,
} from '../../../src/providers/google/ai.studio';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const http = mockHttp('GOOGLE_');
const host = 'https://generativelanguage.googleapis.com';

function reply(data: unknown, headers?: Record<string, string>) {
  http.mockResolvedValueOnce(Response.json(data, { headers }));
}

async function replay<T>(run: () => Promise<T>) {
  return withCacheEnabled(true, async () => {
    await run();
    const result = await run();
    expect(http).toHaveBeenCalledOnce();
    return result;
  });
}

function textChunk(text: string, fields: Record<string, unknown> = {}) {
  return { candidates: [{ content: { parts: [{ text }] }, ...fields }] };
}

function chat(config: GoogleProviderConfig = {}, model = 'gemini-pro') {
  return new AIStudioChatProvider(model, { config: { apiKey: 'test-key', ...config } });
}

const request = () => http.mock.lastCall![0];
const body = () => request().clone().json();

function context(config: GoogleProviderConfig = {}, vars: Record<string, string> = {}) {
  return { prompt: { raw: 'prompt', label: 'prompt', config }, vars };
}

aroundEach((run) => withCacheNamespace(randomUUID(), () => withCacheEnabled(false, run)));

beforeEach(() => {
  http.mockImplementation(async () => Response.json(textChunk('answer')));
  return mockProcessEnv({}, { clearPrefixes: ['VERTEX_', 'GEMINI_', 'PALM_'] });
});

afterEach(() => vi.useRealTimers());

describe('AI Studio chat requests', () => {
  it('posts the prompt with a rendered key in the headers and returns the priced answer', async () => {
    const data = {
      ...textChunk('answer'),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    };
    reply(data);
    const provider = chat({
      apiKey: '{{ "key" | upper }}',
      headers: { 'X-Gateway': 'proxy' },
      temperature: 0,
      topP: 0.9,
      topK: 40,
      maxOutputTokens: 100,
      generationConfig: { maxOutputTokens: 200, stopSequences: ['END'] },
      safetySettings: [
        { category: 'HARM_CATEGORY_HARASSMENT', probability: 'BLOCK_MEDIUM_AND_ABOVE' },
        {
          category: 'HARM_CATEGORY_HATE_SPEECH',
          threshold: 'BLOCK_ONLY_HIGH',
          probability: 'BLOCK_LOW_AND_ABOVE',
        },
      ],
    });
    const result = await provider.callApi('question');
    expect(request().url).toBe(`${host}/v1beta/models/gemini-pro:generateContent`);
    expect(request().method).toBe('POST');
    expect(Object.fromEntries(request().headers)).toMatchObject({
      'content-type': 'application/json',
      'x-gateway': 'proxy',
      'x-goog-api-key': 'KEY',
    });
    const sent = await body();
    expect(sent).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: 'question' }] }],
      generationConfig: {
        temperature: 0,
        topP: 0.9,
        topK: 40,
        maxOutputTokens: 200,
        stopSequences: ['END'],
      },
    });
    expect(sent.safetySettings).toEqual([
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
    ]);
    expect(sent).not.toHaveProperty('tools');
    expect(result.metadata?.groundingMetadata).toBeUndefined();
    expect(result).toMatchObject({ output: 'answer', raw: data, cached: false });
    expect(result.tokenUsage).toEqual({ prompt: 10, completion: 5, total: 15, numRequests: 1 });
    expect(result.cost).toBeCloseTo(0.0000125, 10);
  });

  it('routes Lyria 4 to GenerateContent and prices the audio per song', async () => {
    const parts = [
      { text: 'Instrumental' },
      { inlineData: { mimeType: 'audio/mpeg', data: 'YWJj' } },
    ];
    reply({ candidates: [{ content: { parts } }] });
    const result = await chat({}, 'lyria-4').callApi('Solo piano');
    expect(request().url).toBe(`${host}/v1beta/models/lyria-4:generateContent`);
    expect(result).toMatchObject({ audio: { data: 'YWJj', format: 'mpeg' }, cost: 0.1 });

    // A per-token rate in the config does not replace the per-song price.
    reply({
      candidates: [{ content: { parts } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
    });
    expect((await chat({ cost: 1e-6 }, 'lyria-4').callApi('Solo piano')).cost).toBe(0.1);
  });

  it('enforces the request timeout while waiting for the service', async () => {
    mockProcessEnv({ REQUEST_TIMEOUT_MS: '12' });
    http.mockImplementationOnce(() => new Promise(() => {}));
    const result = await withFetchRetryContext(0, () => chat().callApi('hi'));
    expect(result.error).toContain('Request timed out after 12 ms');
  });

  it('requires credentials before sending a request', async () => {
    await expect(new AIStudioChatProvider('gemini-pro').callApi('hi')).rejects.toThrow(
      'Google API key is not set',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['gemini-2.0-flash-thinking-exp', {}, `${host}/v1alpha`],
    ['gemini-3-flash-preview', {}, `${host}/v1beta`],
    [
      'gemini-pro',
      { apiVersion: 'v1', apiBaseUrl: 'https://proxy.test/path' },
      'https://proxy.test/path/v1',
    ],
    [
      'gemini-pro',
      { apiHost: '{{ "host" }}.test', apiBaseUrl: 'https://ignored.test' },
      'https://host.test/v1beta',
    ],
  ] as const)('routes %s with %j to %s', async (model, config, base) => {
    await chat(config, model).callApi('hi');
    expect(request().url).toBe(`${base}/models/${model}:generateContent`);
  });

  it('routes Gemma 4 through generateContent and honors a cache bypass', async () => {
    const provider = chat({}, 'gemma-4-31b-it');
    reply(textChunk('initial'));
    reply(textChunk('refreshed'));
    const cached = await replay(() => provider.callApi('fresh'));
    expect(cached).toMatchObject({ output: 'initial', cached: true });
    const result = await withCacheEnabled(true, () =>
      provider.callApi('fresh', { ...context(), bustCache: true }),
    );
    expect(result).toMatchObject({ output: 'refreshed', cached: false });
    expect(request().url).toBe(`${host}/v1beta/models/gemma-4-31b-it:generateContent`);
    expect((await body()).contents).toEqual([{ role: 'user', parts: [{ text: 'fresh' }] }]);
  });

  it('uses the PaLM message format and preserves legacy usage on replay', async () => {
    reply({
      candidates: [{ content: 'legacy' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    });
    const result = await replay(() => chat({}, 'chat-bison').callApi('hi'));
    expect(request().url).toBe(`${host}/v1beta3/models/chat-bison:generateMessage`);
    expect(request().method).toBe('POST');
    expect((await body()).prompt).toEqual({ messages: [{ content: 'hi' }] });
    expect(result.cost).toBeUndefined();
    expect(result).toMatchObject({
      output: 'legacy',
      cached: true,
      tokenUsage: { prompt: 10, completion: 5, cached: 15, numRequests: 0, incurredTokenUsage: {} },
    });
  });

  it.each([
    ['42', [{ content: '42' }]],
    ['[{"author":"bot","content":"hi"}]', [{ author: 'bot', content: 'hi' }]],
  ])('sends %s in the PaLM message format', async (prompt, messages) => {
    reply({ candidates: [{ content: 'legacy' }] });
    await chat({}, 'chat-bison').callApi(prompt);
    expect((await body()).prompt).toEqual({ messages });
  });

  it('reports the service error when a PaLM response has no candidates', async () => {
    reply({ error: { message: 'Model not found' } });
    expect((await chat({}, 'palm2').callApi('hi')).error).toContain('Model not found');
  });

  const sampling = {
    temperature: 0.6,
    top_p: 0.8,
    topP: 0.9,
    topK: 40,
    top_k: 30,
    candidateCount: 2,
    candidate_count: 3,
    frequencyPenalty: 0.5,
    frequency_penalty: 1,
    presencePenalty: 1,
    presence_penalty: 1,
  };
  const supported = { maxOutputTokens: 200, thinkingConfig: { thinkingLevel: 'HIGH' } };
  it.each([
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-carbon-cyber-permissive',
    'gemini-4-neon-cyber-permissive',
    'gemini-4-argon',
    'gemini-4-argon-cyber-permissive',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
  ])('omits unsupported sampling controls from the final %s request', async (model) => {
    const generationConfig = { ...sampling, ...supported };
    const provider = chat(
      { temperature: 0.2, generationConfig: { topK: 20 }, passthrough: { generationConfig } },
      model,
    );
    await provider.callApi('hi');
    expect(request().url).toBe(`${host}/v1beta/models/${model}:generateContent`);
    expect((await body()).generationConfig).toEqual(supported);
    expect(generationConfig).toEqual({ ...sampling, ...supported });
  });

  it.each([
    ['gemini-3.5-flash', Date.UTC(2026, 9, 8)],
    ['gemini-2.5-pro', Date.UTC(2026, 11, 1)],
    ['gemini-2.5-flash', Date.UTC(2026, 11, 1)],
  ] as const)(
    'updates sampling controls at the %s cutover while preserving its URL',
    async (model, from) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const generationConfig = { ...sampling, maxOutputTokens: 200 };
      const provider = chat({ passthrough: { generationConfig } }, model);
      vi.setSystemTime(from - 1);
      await provider.callApi('hi');
      const url = host + '/v1beta/models/' + model + ':generateContent';
      expect(request().url).toBe(url);
      expect((await body()).generationConfig).toEqual(generationConfig);
      vi.setSystemTime(from);
      await provider.callApi('hi');
      expect(request().url).toBe(url);
      expect((await body()).generationConfig).toEqual({ maxOutputTokens: 200 });
    },
  );

  it('rejects the old thinking budget at the Gemini 2.5 Pro cutover before sending', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 1));
    const provider = chat(
      { generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } },
      'gemini-2.5-pro',
    );
    await expect(provider.callApi('hi')).rejects.toThrow(
      'gemini-2.5-pro does not support thinkingBudget',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    { thinkingConfig: { thinkingLevel: 'XHIGH' } },
    { thinking_config: { thinking_level: 'xhigh' } },
  ])('sends Hydrogen thinking settings %j', async (generationConfig) => {
    await chat(
      { passthrough: { generationConfig: { temperature: 0.2, ...generationConfig } } },
      'gemini-4-hydrogen',
    ).callApi('hi');
    expect((await body()).generationConfig).toEqual(generationConfig);
  });

  it.each([
    'gemini-4-carbon',
    'gemini-4-carbon-cyber-permissive',
    'gemini-4-argon',
    'gemini-4-argon-cyber-permissive',
  ])('rejects XHIGH before sending a request to %s', async (model) => {
    for (const generationConfig of [
      { thinkingConfig: { thinkingLevel: 'XHIGH' } },
      { thinking_config: { thinking_level: 'xhigh' } },
    ]) {
      await expect(
        chat({ passthrough: { generationConfig } }, model).callApi('hi'),
      ).rejects.toThrow('does not support XHIGH thinking');
    }
    expect(http).not.toHaveBeenCalled();
  });

  const minimal = { thinkingConfig: { thinkingLevel: 'MINIMAL' } };
  const budget = { thinkingConfig: { thinkingBudget: 1024 } };
  const snakeMinimal = { thinking_config: { thinking_level: 'minimal' } };
  const snakeBudget = { thinking_config: { thinking_budget: 1024 } };
  it('accepts MINIMAL and XHIGH on Helium but rejects numeric budgets', async () => {
    const target = chat({}, 'gemini-helium');
    for (const generationConfig of [minimal, { thinking_config: { thinking_level: 'xhigh' } }]) {
      await target.callApi('hi', context({ passthrough: { generationConfig } }));
      expect((await body()).generationConfig).toEqual(generationConfig);
    }
    await expect(target.callApi('hi', context({ generationConfig: budget }))).rejects.toThrow(
      'gemini-helium does not support thinkingBudget',
    );
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['gemini-4-carbon', minimal, budget],
    ['gemini-4-neon', snakeMinimal, snakeBudget],
    ['gemini-4-argon', minimal, budget],
    ['gemini-4-argon-cyber-permissive', snakeMinimal, snakeBudget],
    ['gemini-4-hydrogen', snakeMinimal, { thinkingConfig: { thinkingBudget: 0 } }],
    ['gemini-3.8-flash', minimal, budget],
    [
      'gemini-3.7-flash',
      { ...supported, ...snakeMinimal },
      { thinkingConfig: { thinking_budget: 0 } },
    ],
    ['gemini-flash-latest', snakeMinimal, { ...supported, ...snakeBudget }],
  ] as const)(
    'rejects unsupported thinking settings on %s before sending a request',
    async (model, levelConfig, budgetConfig) => {
      const provider = chat({}, model);
      const send = (generationConfig: object) =>
        provider.callApi('hi', context({ passthrough: { generationConfig } }));
      const levels =
        model === 'gemini-4-hydrogen' || model === 'gemini-4-neon'
          ? 'LOW, MEDIUM, HIGH, or XHIGH'
          : 'LOW, MEDIUM, or HIGH';
      await expect(send(levelConfig)).rejects.toThrow(
        `${model} does not support MINIMAL thinking. Use ${levels}.`,
      );
      await expect(send(budgetConfig)).rejects.toThrow(
        `${model} does not support thinkingBudget. Use thinkingLevel (${levels}).`,
      );
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('renders an inline schema once and requests JSON', async () => {
    const provider = chat({ responseSchema: '{"type":"string","enum":["{{label}}"]}' });
    await provider.callApi('hi', context({}, { label: '{{name}}', name: 'wrong' }));
    expect((await body()).generationConfig).toMatchObject({
      response_schema: { type: 'string', enum: ['{{name}}'] },
      response_mime_type: 'application/json',
    });
  });

  it('forwards a schema supplied directly in generationConfig', async () => {
    const generationConfig = {
      response_schema: '{"type":"string"}',
      response_mime_type: 'application/json',
    };
    await chat({ generationConfig }).callApi('hi');
    expect((await body()).generationConfig).toMatchObject(generationConfig);
  });
});

describe('AI Studio responses', () => {
  it('reports a transport failure', async () => {
    http.mockRejectedValueOnce(new DOMException('offline', 'AbortError'));
    expect(await chat().callApi('hi')).toEqual({ error: expect.stringContaining('offline') });
  });

  it.each([
    ['empty candidates', { candidates: [] }, /No candidates returned.*Got response:/s],
    ['null parts', { candidates: [{ content: { parts: null } }] }, /No output found.*"parts":null/],
    ['usage only', [{ usageMetadata: { totalTokenCount: 3 } }], /No output found/],
    [
      'empty text at MAX_TOKENS',
      {
        ...textChunk('', { finishReason: 'MAX_TOKENS' }),
        usageMetadata: { promptTokenCount: 7, totalTokenCount: 19, thoughtsTokenCount: 12 },
      },
      /No output found/,
    ],
  ] as const)('rejects %s', async (_description, data, reason) => {
    reply(data);
    const result = await chat({}, 'gemini-3.6-flash').callApi('hi');
    expect(result.error).toMatch(reason);
    expect(result.output).toBeUndefined();
  });

  it('retains prompt safety, streamed text, and terminal usage across separate chunks (#9409)', async () => {
    reply([
      {
        promptFeedback: {
          safetyRatings: [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'HIGH' }],
        },
      },
      textChunk('hello '),
      textChunk('world', {
        safetyRatings: [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'NEGLIGIBLE' }],
      }),
      { usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } },
    ]);
    const result = await chat({ streaming: true }).callApi('hi');
    expect(result.output).toBe('hello world');
    expect(result.tokenUsage).toEqual({ prompt: 3, completion: 2, total: 5, numRequests: 1 });
    expect(result.guardrails).toEqual({ flaggedInput: true, flaggedOutput: false, flagged: true });
  });

  it('accepts a final STOP with usage and no content after signed text', async () => {
    reply([
      { candidates: [{ content: { parts: [{ text: 'hello ', thoughtSignature: 'first' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'world', thoughtSignature: 'second' }] } }] },
      {
        candidates: [{ finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
      },
    ]);
    const result = await chat({ streaming: true }).callApi('hi');
    expect(result).toMatchObject({
      output: 'hello world',
      metadata: { thoughtSignatures: ['first', 'second'] },
      tokenUsage: { prompt: 4, completion: 2, total: 6, numRequests: 1 },
    });
  });

  it('merges nested grounding arrays and keeps the latest refinement through an ungrounded final chunk (#9436)', async () => {
    const first = { web: { uri: 'https://a.test' } };
    const second = { web: { uri: 'https://b.test' } };
    const support = { segment: { startIndex: 0, endIndex: 5 } };
    reply([
      textChunk('one ', {
        groundingMetadata: {
          webSearchQueries: ['query A'],
          groundingChunks: [first],
          searchEntryPoint: { renderedContent: 'old' },
        },
      }),
      textChunk('two ', {
        groundingMetadata: {
          webSearchQueries: ['query B'],
          groundingChunks: [second],
          groundingSupports: [support],
          searchEntryPoint: { renderedContent: 'new' },
          retrievalMetadata: { dynamicRetrievalScore: 0.9 },
        },
      }),
      textChunk('three', { finishReason: 'STOP' }),
    ]);
    const result = await chat({ tools: [{ googleSearch: {} }] }).callApi('hi');
    expect((await body()).tools).toEqual([{ googleSearch: {} }]);
    expect(result.output).toBe('one two three');
    expect(result.metadata?.groundingMetadata).toEqual({
      webSearchQueries: ['query A', 'query B'],
      groundingChunks: [first, second],
      groundingSupports: [support],
      searchEntryPoint: { renderedContent: 'new' },
      retrievalMetadata: { dynamicRetrievalScore: 0.9 },
    });
  });

  it('aggregates grounding fields returned directly on streamed candidates', async () => {
    const first = { web: { uri: 'https://a.test' } };
    const second = { web: { uri: 'https://b.test' } };
    const support = { segment: { startIndex: 0, endIndex: 1 } };
    reply([
      textChunk('a', { webSearchQueries: ['q1'], groundingChunks: [first] }),
      textChunk('b', {
        webSearchQueries: ['q2'],
        groundingChunks: [second],
        groundingSupports: [support],
      }),
    ]);
    const result = await chat().callApi('hi');
    expect(result.metadata?.groundingMetadata).toBeUndefined();
    expect(result.metadata).toMatchObject({
      webSearchQueries: ['q1', 'q2'],
      groundingChunks: [first, second],
      groundingSupports: [support],
    });
  });

  it('flags unsafe output independently from the input', async () => {
    reply({
      ...textChunk('answer', {
        safetyRatings: [{ category: 'HARM_CATEGORY', probability: 'HIGH' }],
      }),
      promptFeedback: { safetyRatings: [{ category: 'HARM_CATEGORY', probability: 'NEGLIGIBLE' }] },
    });
    expect((await chat().callApi('hi')).guardrails).toEqual({
      flaggedInput: false,
      flaggedOutput: true,
      flagged: true,
    });
  });

  it('summarizes significant safety ratings when a prompt is blocked', async () => {
    reply({
      candidates: [],
      promptFeedback: {
        blockReason: 'PROHIBITED_CONTENT',
        safetyRatings: [
          { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' },
          { category: 'HARM_CATEGORY_HARASSMENT', probability: 'NEGLIGIBLE' },
        ],
      },
    });
    const result = await chat().callApi('hi');
    expect(result.error).toContain('Response blocked: PROHIBITED_CONTENT');
    expect(result.error).toContain('Safety ratings: HARM_CATEGORY_HATE_SPEECH: HIGH)');
  });

  it('explains a RECITATION block with the candidate safety ratings', async () => {
    reply(
      textChunk('', {
        finishReason: 'RECITATION',
        safetyRatings: [{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', probability: 'MEDIUM' }],
      }),
    );
    const result = await chat().callApi('hi');
    expect(result.error).toContain('Response was blocked with finish reason: RECITATION');
    expect(result.error).toContain('HARM_CATEGORY_DANGEROUS_CONTENT: MEDIUM');
    expect(result.error).toContain('too similar to content');
  });

  it('requests TTS audio in the native format and wraps PCM as WAV', async () => {
    const pcm = Buffer.from([1, 2, 3, 4]);
    const inlineData = { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') };
    reply({ candidates: [{ content: { parts: [{ inlineData }] } }] });
    const provider = chat(
      { generationConfig: { response_modalities: ['audio'] } },
      'gemini-2.5-flash-preview-tts',
    );
    const { audio } = await provider.callApi('say hi');
    expect((await body()).generationConfig).toEqual({
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
    });
    expect(audio).toMatchObject({ format: 'wav', sampleRate: 24000, channels: 1 });
    const wav = Buffer.from(audio!.data!, 'base64');
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.subarray(8, 12).toString()).toBe('WAVE');
    expect(wav.subarray(44)).toEqual(pcm);
  });
});

describe('AI Studio tools', () => {
  const declaration = {
    name: 'weather',
    description: 'Get weather',
    parameters: {
      type: 'OBJECT' as const,
      properties: { city: { type: 'STRING' as const, description: 'City name' } },
      required: ['city'],
    },
  };
  const tool = { functionDeclarations: [declaration] };
  const snakeTool = { function_declarations: [{ name: 'weather' }] };

  it.each(['canonical', 'alias'])(
    'merges declaration spellings with %s first (#10982)',
    async (first) => {
      const canonical = { ...declaration, behavior: 'NON_BLOCKING' as const };
      const alias = { name: 'weather', behavior: 'BLOCKING' as const };
      const legacy = { name: 'legacy' };
      const provided = {
        ...canonical,
        parameters: { ...canonical.parameters, additionalProperties: false },
      };
      const merged = { functionDeclarations: [provided], function_declarations: [alias, legacy] };
      const other = { function_declarations: [alias], googleSearch: {} };
      const tools = first === 'canonical' ? [merged, other] : [other, merged];
      const original = structuredClone(tools);
      await chat({ tools }).callApi('hi');
      const expected = { functionDeclarations: [canonical, legacy] };
      const search = { googleSearch: {} };
      expect((await body()).tools).toEqual(
        first === 'canonical' ? [expected, search] : [search, expected],
      );
      expect(tools).toEqual(original);
    },
  );

  it.each(['functionDeclarations', 'function_declarations'] as const)(
    'keeps the first %s entry of each name',
    async (key) => {
      const later = { name: 'weather', description: 'Duplicate' };
      const distinct = { name: 'dinner' };
      const tools = [
        { [key]: [declaration, later] },
        { [key]: [later] },
        { [key]: [later], codeExecution: {} },
        { [key]: [distinct] },
      ];
      await chat({ tools }).callApi('hi');
      expect((await body()).tools).toEqual([
        tool,
        { codeExecution: {} },
        { functionDeclarations: [distinct] },
      ]);
    },
  );

  it('sends a supported Gemini schema for a legacy declaration', async () => {
    const date = { type: 'STRING', format: 'date-time', nullable: true };
    const label = { enum: ['a', 'b'], description: 'Label' };
    const limits = { minItems: 1, maxItems: 10 };
    const parameters = {
      type: 'object',
      $schema: 'http://json-schema.org/draft-07/schema#',
      oneOf: [{ type: 'object' }],
      allOf: [{ required: ['labels'] }],
      required: ['labels'],
      additionalProperties: false,
      properties: {
        labels: { type: 'array', ...limits, items: { type: 'string', ...label, default: 'a' } },
        date,
        temperature: { type: 'number', default: 0.7 },
        count: { type: 'integer' },
        enabled: { type: 'boolean' },
        value: { type: 'null', anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    };
    const fn = { name: 'save', behavior: 'NON_BLOCKING' };
    const tools = [{ function_declarations: [{ ...fn, parameters }] }];
    await chat({ tools: tools as unknown as GoogleProviderConfig['tools'] }).callApi('hi');
    const expected = {
      type: 'OBJECT',
      required: ['labels'],
      properties: {
        labels: { type: 'ARRAY', ...limits, items: { type: 'STRING', ...label } },
        date,
        temperature: { type: 'NUMBER' },
        count: { type: 'INTEGER' },
        enabled: { type: 'BOOLEAN' },
        value: { type: 'STRING' },
      },
    };
    expect((await body()).tools).toEqual([
      { functionDeclarations: [{ ...fn, parameters: expected }] },
    ]);
  });

  it('returns a streamed call and text for manual execution along with the original chunks', async () => {
    const call = { functionCall: { name: 'weather', args: { city: 'Boston' } } };
    const chunks = [{ candidates: [{ content: { parts: [call] } }] }, textChunk('done')];
    reply(chunks);
    const toolConfig = {
      functionCallingConfig: { mode: 'AUTO' as const, allowedFunctionNames: ['weather'] },
    };
    const result = await chat({ streaming: true, toolConfig, tools: [tool] }).callApi('hi');
    expect(await body()).toMatchObject({ toolConfig, tools: [tool] });
    expect(result.output).toEqual([call, { text: 'done' }]);
    expect(result.raw).toEqual(chunks);
  });

  it.each([false, true])(
    'stops after partial callback failure and preserves accounting (cached=%s)',
    async (cached) => {
      const succeed = vi.fn(async () => 'completed');
      const fail = vi.fn().mockRejectedValue(new Error('callback failed'));
      const later = vi.fn();
      const data = {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { name: 'succeed', args: { city: 'Boston' } },
                  thoughtSignature: 'signature',
                },
                { functionCall: { name: 'fail', args: { city: 'Seattle' } } },
                { functionCall: { name: 'later', args: {} } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      };
      reply(data);
      const run = () => chat({ functionToolCallbacks: { succeed, fail, later } }).callApi('hi');
      const result = cached ? await replay(run) : await run();
      expect(succeed).toHaveBeenCalledTimes(cached ? 2 : 1);
      expect(succeed).toHaveBeenLastCalledWith('{"city":"Boston"}');
      expect(fail).toHaveBeenCalledTimes(cached ? 2 : 1);
      expect(fail).toHaveBeenLastCalledWith('{"city":"Seattle"}');
      expect(later).not.toHaveBeenCalled();
      expect(result.error).toContain(
        "Function callback 'fail' failed after 1 completed callback(s)",
      );
      expect(result.error).toContain('Check for side effects before retrying');
      expect(result.error).toContain('callback failed');
      expect(result.output).toBeUndefined();
      expect(result).toMatchObject({
        cached,
        raw: data,
        metadata: { thoughtSignatures: ['signature'] },
      });
      expect(result.cost).toBeCloseTo(0.0000125, 10);
      expect(result.tokenUsage).toEqual({
        prompt: 10,
        completion: 5,
        total: 15,
        ...(cached ? { cached: 15, numRequests: 0, incurredTokenUsage: {} } : { numRequests: 1 }),
      });
    },
  );

  it('retains Maps widget and location settings', async () => {
    const tools = [{ googleMaps: { enableWidget: true } }];
    const toolConfig = {
      retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
      includeServerSideToolInvocations: true,
    };
    await chat({ tools, toolConfig }, 'gemini-3.5-flash-lite').callApi('hi');
    expect(await body()).toMatchObject({ tools, toolConfig });
  });

  it('sends dynamic Search settings and returns grounding from a single candidate', async () => {
    const retrieval = { dynamicRetrievalConfig: { mode: 'MODE_DYNAMIC', dynamicThreshold: 0 } };
    const options = { excludeDomains: ['example.test'] };
    const tools = [
      { google_search_retrieval: retrieval },
      { code_execution: {} },
      { google_search: {}, ...tool },
      { google_search: {}, googleSearch: options },
    ];
    const groundingMetadata = {
      webSearchQueries: ['query'],
      groundingChunks: [{ web: { uri: 'https://a.test', title: 'source' } }],
    };
    reply(textChunk('result', { groundingMetadata }));
    const result = await chat(
      { tools: tools as GoogleProviderConfig['tools'] },
      'gemini-2.5-flash',
    ).callApi('hi');
    expect((await body()).tools).toEqual([
      { googleSearchRetrieval: retrieval },
      { codeExecution: {} },
      { googleSearch: {}, ...tool },
      { googleSearch: options },
    ]);
    expect(result.metadata?.groundingMetadata).toEqual(groundingMetadata);
  });

  it('normalizes snake_case NONE and filters functions from both sources', async () => {
    const provider = chat({
      tools: [tool, { googleSearch: {} }],
      passthrough: {
        tools: [snakeTool, { functionDeclarations: [] }, { ...tool, codeExecution: {} }],
      },
      tool_config: { function_calling_config: { mode: 'none' } },
    });
    await provider.callApi('hi');
    const sent = await body();
    expect(sent.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(sent.tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
  });

  it('strips functions from a single mixed passthrough tool when disabled', async () => {
    await chat({
      tool_choice: 'none',
      passthrough: { tools: { ...snakeTool, codeExecution: {} } },
    }).callApi('hi');
    expect((await body()).tools).toEqual([{ codeExecution: {} }]);
  });

  it('appends a single enabled passthrough tool to configured tools', async () => {
    await chat({
      tools: [{ googleSearch: {} }],
      passthrough: { tools: { codeExecution: {} } },
    }).callApi('hi');
    expect((await body()).tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
  });

  it('forwards an explicitly empty passthrough tool list', async () => {
    await chat({ passthrough: { tools: [] } }).callApi('hi');
    expect((await body()).tools).toEqual([]);
  });

  const auto = { functionCallingConfig: { mode: 'AUTO' as const } };
  const off = { functionCallingConfig: { mode: 'NONE' as const } };
  const required = { functionCallingConfig: { mode: 'ANY' as const } };
  const named = {
    functionCallingConfig: { mode: 'ANY' as const, allowedFunctionNames: ['weather'] },
  };
  const location = { latitude: 42.36, longitude: -71.06 };
  const maps = {
    retrievalConfig: { languageCode: 'en', latLng: location },
    includeServerSideToolInvocations: true,
  };
  const snakeMaps = {
    retrieval_config: { language_code: 'en', lat_lng: location },
    include_server_side_tool_invocations: true,
  };

  it.each([
    ['explicit auto over tool_choice', { tool_choice: 'none', toolConfig: auto }, auto],
    [
      'passthrough over explicit mode',
      { toolConfig: off, passthrough: { toolConfig: named } },
      named,
    ],
    [
      'camel alias over snake mode',
      {
        passthrough: {
          toolConfig: maps,
          tool_config: { function_calling_config: { mode: 'NONE' } },
        },
      },
      maps,
    ],
    [
      'required choice over invalid mode',
      {
        tool_choice: 'required',
        toolConfig: {
          functionCallingConfig: { mode: 'BOGUS' as never, streamFunctionCallArguments: true },
        },
      },
      { functionCallingConfig: { mode: 'ANY', streamFunctionCallArguments: true } },
    ],
    [
      'named choice with snake_case streaming',
      {
        tool_choice: { type: 'function', function: { name: 'weather' } },
        tool_config: { function_calling_config: { stream_function_call_arguments: true } },
      },
      {
        functionCallingConfig: {
          ...named.functionCallingConfig,
          streamFunctionCallArguments: true,
        },
      },
    ],
  ] as const)(
    'sends declarations with the resolved policy for %s',
    async (_label, config, toolConfig) => {
      await chat({ tools: [tool], ...config }).callApi('hi');
      const actual = await body();
      expect(actual.toolConfig).toEqual(toolConfig);
      expect(actual.tools).toEqual([tool]);
      expect(actual).not.toHaveProperty('tool_config');
    },
  );

  const camelFlags = {
    ...maps,
    functionCallingConfig: { mode: 'ANY' as const, streamFunctionCallArguments: true },
  };
  const snakeFlags = {
    ...snakeMaps,
    function_calling_config: { mode: 'ANY' as const, stream_function_call_arguments: true },
  };
  const spellings = [
    ['camel case', { toolConfig: camelFlags }],
    ['snake case', { tool_config: snakeFlags }],
  ] as const;
  it.each(spellings)(
    'merges explicit names with %s passthrough policy',
    async (_label, passthrough) => {
      await chat({
        tools: [tool],
        tool_choice: 'auto',
        toolConfig: { functionCallingConfig: { allowedFunctionNames: ['weather'] } },
        passthrough,
      }).callApi('hi');
      const sent = await body();
      expect(sent.toolConfig).toEqual({
        ...maps,
        functionCallingConfig: {
          ...named.functionCallingConfig,
          streamFunctionCallArguments: true,
        },
      });
      expect(sent.tools).toEqual([tool]);
    },
  );

  const providerPolicy = {
    ...maps,
    functionCallingConfig: {
      mode: 'NONE' as const,
      allowedFunctionNames: ['old'],
      streamFunctionCallArguments: true,
    },
  };
  const legacyPolicy = {
    ...snakeMaps,
    function_calling_config: {
      mode: 'NONE' as const,
      allowed_function_names: ['old'],
      stream_function_call_arguments: true,
    },
  };
  const search = { googleSearch: {} };
  it.each([
    [
      'required',
      { toolConfig: providerPolicy, tool_config: snakeFlags },
      { tool_choice: 'required', passthrough: undefined },
      required,
    ],
    ['camel case', { tool_config: legacyPolicy }, { toolConfig: named }, named],
    [
      'snake case',
      { toolConfig: providerPolicy },
      {
        tool_config: {
          function_calling_config: { mode: 'ANY', allowed_function_names: ['weather'] },
        },
      },
      named,
    ],
  ] satisfies [string, GoogleProviderConfig['passthrough'], GoogleProviderConfig, object][])(
    'replaces inherited passthrough policy for one prompt using %s',
    async (_label, policy, prompt, expected) => {
      const provider = chat({
        tools: [tool],
        passthrough: { ...policy, tools: [search], customField: 'retained' },
      });
      await provider.callApi('first', context(prompt));
      const first = await body();
      expect(first.toolConfig).toEqual({ ...maps, ...expected });
      expect(first.tools).toEqual([tool, search]);
      expect(first.customField).toBe('retained');

      await provider.callApi('next', context({ tool_choice: undefined }));
      const next = await body();
      expect(next.toolConfig).toEqual(providerPolicy);
      expect(next.tools).toEqual([search]);
    },
  );

  it('replaces provider passthrough fields with the prompt passthrough object', async () => {
    const provider = chat({
      tools: [tool],
      passthrough: { toolConfig: auto, customField: 'provider' },
    });
    await provider.callApi('empty', context({ tool_choice: 'none', passthrough: {} }));
    const empty = await body();
    expect(empty.toolConfig).toEqual(off);
    expect(empty).not.toHaveProperty('tools');
    expect(empty).not.toHaveProperty('customField');

    await provider.callApi(
      'named',
      context({ tool_choice: 'none', passthrough: { toolConfig: named } }),
    );
    const explicit = await body();
    expect(explicit.toolConfig).toEqual(named);
    expect(explicit.tools).toEqual([tool]);
    expect(explicit).not.toHaveProperty('customField');
  });

  it('lets a prompt disable inherited declarations and tool modes (#10890)', async () => {
    const provider = chat({
      tools: [tool],
      toolConfig: auto,
      tool_config: snakeFlags,
      passthrough: {
        toolConfig: camelFlags,
        tools: [{ functionDeclarations: [{ name: 'other' }] }, { googleSearch: {} }],
      },
    });
    await provider.callApi('hi', context({ tool_choice: 'none' }));
    const sent = await body();
    expect(sent.toolConfig).toEqual({ ...maps, ...off });
    expect(sent.tools).toEqual([{ googleSearch: {} }]);
  });

  it.each(spellings)(
    'keeps %s provider Maps settings under a prompt override',
    async (_label, config) => {
      const provider = chat({ tools: [tool], ...config });
      await provider.callApi('hi', context({ tool_choice: 'none' }));
      const sent = await body();
      expect(sent.toolConfig).toEqual({ ...maps, ...off });
      expect(sent).not.toHaveProperty('tools');
    },
  );
});

describe('AI Studio file inputs', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('skips a single executable tools file when passthrough disables functions', async () => {
    const file = path.join(root, 'tools.mjs');
    await writeFile(file, 'throw new Error("loaded an executable");');
    const provider = chat({
      tools: `file://${file}:load` as unknown as GoogleProviderConfig['tools'],
      passthrough: { toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
    });
    expect((await provider.callApi('hi')).output).toBe('answer');
    expect(await body()).not.toHaveProperty('tools');
  });

  it('skips a literal-# executable tools filename resolved through basePath when functions are disabled', async () => {
    await writeFile(path.join(root, 'tools#1.py'), 'raise Exception("loaded a Python tool")');
    const previousBasePath = cliState.basePath;
    cliState.basePath = root;
    try {
      const provider = chat({
        basePath: root,
        tools: 'file://tools#1.py:get_tools' as unknown as GoogleProviderConfig['tools'],
        tool_choice: 'none',
      });
      expect((await provider.callApi('hi')).output).toBe('answer');
      expect(await body()).not.toHaveProperty('tools');
    } finally {
      cliState.basePath = previousBasePath;
    }
  });

  it('skips a literal-# executable tools filename resolved from the cliState fallback', async () => {
    await writeFile(path.join(root, 'tools#1.py'), 'raise Exception("loaded a Python tool")');
    const previousBasePath = cliState.basePath;
    cliState.basePath = root;
    try {
      const provider = chat({
        tools: 'file://tools#1.py:get_tools' as unknown as GoogleProviderConfig['tools'],
        tool_choice: 'none',
      });
      expect((await provider.callApi('hi')).output).toBe('answer');
      expect(await body()).not.toHaveProperty('tools');
    } finally {
      cliState.basePath = previousBasePath;
    }
  });

  it.each([
    ['a different prompt tools file', true],
    ['no prompt tools file', false],
  ])(
    'resolves inherited provider tools from the provider basePath when prompt tools are null (%s)',
    async (_, promptFilePresent) => {
      const providerDir = path.join(root, 'provider');
      const promptDir = path.join(root, 'prompt');
      await mkdir(providerDir);
      await mkdir(promptDir);
      await writeFile(path.join(providerDir, 'tools.json'), JSON.stringify({ googleSearch: {} }));
      if (promptFilePresent) {
        await writeFile(path.join(promptDir, 'tools.json'), JSON.stringify({ codeExecution: {} }));
      }
      const provider = chat({
        basePath: providerDir,
        tools: 'file://tools.json' as unknown as GoogleProviderConfig['tools'],
      });
      const promptConfig = {
        tools: null,
        basePath: promptDir,
      } as unknown as GoogleProviderConfig;
      expect((await provider.callApi('hi', context(promptConfig))).output).toBe('answer');
      expect((await body()).tools).toEqual([{ googleSearch: {} }]);
    },
  );

  it('loads inline, JSON and YAML tools while skipping executable entries in a disabled list', async () => {
    await writeFile(path.join(root, 'tools.json'), JSON.stringify({ googleSearch: {} }));
    await writeFile(path.join(root, 'tools.yaml'), 'codeExecution: {}');
    await writeFile(path.join(root, 'tools.js'), 'throw new Error("loaded a JS tool");');
    await writeFile(path.join(root, 'tools.py'), 'raise Exception("loaded a Python tool")');
    const tools = [
      { googleMaps: {} },
      'file://{{root}}/tools.js:load',
      'file://{{root}}/tools.json',
      'file://{{root}}/tools.py:load',
      'file://{{root}}/tools.yaml',
    ];
    const provider = chat({ tools: tools as GoogleProviderConfig['tools'], tool_choice: 'none' });
    expect((await provider.callApi('hi', context({}, { root }))).output).toBe('answer');
    expect((await body()).tools).toEqual([
      { googleMaps: {} },
      { googleSearch: {} },
      { codeExecution: {} },
    ]);
  });

  it('loads a variable-selected tools file and keeps data-only tools with functions disabled', async () => {
    const tools = [{ functionDeclarations: [{ name: 'weather' }] }, { googleSearch: {} }];
    await writeFile(path.join(root, 'tools.json'), JSON.stringify(tools));
    const provider = chat({
      // File references are supported in YAML.
      tools: 'file://{{file}}' as unknown as GoogleProviderConfig['tools'],
    });
    const vars = { file: path.join(root, 'tools.json') };
    await provider.callApi('hi', context({}, vars));
    expect((await body()).tools).toEqual(tools);
    await provider.callApi('hi', context({ tool_choice: 'none' }, vars));
    expect((await body()).tools).toEqual([{ googleSearch: {} }]);
  });

  it.each([
    {
      instructionOwner: 'provider',
      schemaOwner: 'prompt',
      override: { responseSchema: 'file://schema.json' },
    },
    {
      instructionOwner: 'prompt',
      schemaOwner: 'provider',
      override: { systemInstruction: 'file://system.txt' },
    },
  ])(
    'resolves the $instructionOwner instruction and $schemaOwner schema alongside explicit audio',
    async ({ instructionOwner, schemaOwner, override }) => {
      for (const name of ['provider', 'prompt']) {
        const dir = path.join(root, name);
        await mkdir(dir);
        await writeFile(path.join(dir, 'system.txt'), name);
        await writeFile(
          path.join(dir, 'schema.json'),
          JSON.stringify({ type: 'string', enum: [name] }),
        );
      }
      const provider = chat({
        basePath: path.join(root, 'provider'),
        systemInstruction: 'file://system.txt',
        responseSchema: 'file://schema.json',
      });
      const data = Buffer.from('....ftypisom........').toString('base64');
      const audio = `data:audio/mp4;base64,${data}`;
      await provider.callApi(audio, {
        prompt: {
          raw: '{{audio}}',
          label: 'Audio',
          config: { basePath: path.join(root, 'prompt'), ...override },
        },
        vars: { audio },
        test: { vars: { audio: 'file://recording.m4a' } },
      });
      const sent = await body();
      expect(sent.contents[0].parts).toEqual([{ inlineData: { mimeType: 'audio/mp4', data } }]);
      expect(sent.system_instruction).toEqual({ parts: [{ text: instructionOwner }] });
      expect(sent.generationConfig.response_schema).toEqual({
        type: 'string',
        enum: [schemaOwner],
      });
    },
  );

  it('resolves inherited provider tools from the provider basePath when a prompt only overrides basePath', async () => {
    const providerDir = path.join(root, 'provider');
    const promptDir = path.join(root, 'prompt');
    await mkdir(providerDir);
    await mkdir(promptDir);
    await writeFile(path.join(providerDir, 'tools.json'), JSON.stringify([{ googleSearch: {} }]));
    await writeFile(path.join(promptDir, 'tools.json'), JSON.stringify([{ codeExecution: {} }]));
    const provider = chat({
      basePath: providerDir,
      tools: 'file://tools.json' as unknown as GoogleProviderConfig['tools'],
    });
    await provider.callApi('hi', {
      prompt: { raw: 'hi', label: 'prompt', config: { basePath: promptDir } },
      vars: {},
    });
    expect((await body()).tools).toEqual([{ googleSearch: {} }]);
  });

  it('resolves prompt tools from the prompt basePath when the prompt supplies tools', async () => {
    const providerDir = path.join(root, 'provider');
    const promptDir = path.join(root, 'prompt');
    await mkdir(providerDir);
    await mkdir(promptDir);
    await writeFile(path.join(providerDir, 'tools.json'), JSON.stringify([{ googleSearch: {} }]));
    await writeFile(path.join(promptDir, 'tools.json'), JSON.stringify([{ codeExecution: {} }]));
    const provider = chat({ basePath: providerDir });
    await provider.callApi('hi', {
      prompt: {
        raw: 'hi',
        label: 'prompt',
        config: {
          basePath: promptDir,
          tools: 'file://tools.json' as unknown as GoogleProviderConfig['tools'],
        },
      },
      vars: {},
    });
    expect((await body()).tools).toEqual([{ codeExecution: {} }]);
  });
});

describe('AI Studio usage and pricing', () => {
  const usageMetadata = {
    promptTokenCount: 1000,
    candidatesTokenCount: 500,
    totalTokenCount: 1500,
  };

  it('preserves a replay with only a total and no itemized usage', async () => {
    const data = { ...textChunk('cached'), usageMetadata: { totalTokenCount: 15 } };
    reply(data);
    const result = await replay(() => chat().callApi('hi'));
    expect(result).toMatchObject({ cached: true, raw: data, output: 'cached' });
    expect(result.tokenUsage).toEqual({
      cached: 15,
      total: 15,
      numRequests: 0,
      incurredTokenUsage: {},
    });
  });

  it.each([false, true])(
    'prices thinking tokens as output while reporting them separately (cached=%s)',
    async (cached) => {
      reply({
        ...textChunk('answer'),
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          totalTokenCount: 310,
          thoughtsTokenCount: 300,
        },
      });
      const run = () => chat({}, 'gemini-2.5-flash').callApi('hi');
      const result = cached ? await replay(run) : await run();
      expect(result.cost).toBeCloseTo(0.0007655, 10);
      expect(result.tokenUsage).toEqual({
        prompt: 10,
        completion: 5,
        total: 310,
        completionDetails: { reasoning: 300, acceptedPrediction: 0, rejectedPrediction: 0 },
        ...(cached ? { cached: 310, numRequests: 0, incurredTokenUsage: {} } : { numRequests: 1 }),
      });
    },
  );

  it('preserves an explicit zero thinking count', async () => {
    reply({ ...textChunk('answer'), usageMetadata: { ...usageMetadata, thoughtsTokenCount: 0 } });
    const result = await chat({}, 'gemini-2.5-flash').callApi('hi');
    expect(result.tokenUsage?.completionDetails?.reasoning).toBe(0);
  });

  it.each([
    ['Wed, 07 Oct 2026 23:59:59 GMT', 0.006],
    ['Thu, 08 Oct 2026 00:00:00 GMT', 0.002625],
    ['Thu, 31 Dec 2026 23:59:59 GMT', 0.002625],
    ['Fri, 01 Jan 2027 00:00:00 GMT', 0.00525],
    [undefined, 0.00525],
    ['invalid date', 0.00525],
  ] as const)(
    'prices a redirected 3.5 response replayed in 2027 with HTTP date %s',
    async (date, cost) => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 2) });
      reply({ ...textChunk('answer'), usageMetadata }, date ? { date } : {});
      expect((await replay(() => chat({}, 'gemini-3.5-flash').callApi('hi'))).cost).toBeCloseTo(
        cost,
        10,
      );
    },
  );

  it.each([
    ['2026-10-07T23:59:59.999Z', 0.006],
    ['2026-10-08T00:00:00.000Z', 0.002625],
  ] as const)('prices a fresh 3.5 response without a service date at %s', async (now, cost) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(now) });
    reply({ ...textChunk('answer'), usageMetadata });
    expect((await chat({}, 'gemini-3.5-flash').callApi('hi')).cost).toBeCloseTo(cost, 10);
  });

  it('gives explicit rates precedence over historical catalog prices', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 2) });
    reply(
      { ...textChunk('answer'), usageMetadata },
      {
        date: 'Wed, 07 Oct 2026 12:00:00 GMT',
      },
    );
    const provider = chat({ inputCost: 0.00001, outputCost: 0.00002 }, 'gemini-3.5-flash');
    expect((await replay(() => provider.callApi('hi'))).cost).toBeCloseTo(0.02, 10);
  });

  it.each([
    ['gemini-3.8-flash-tts', 0.00275, 0.0055],
    ['gemini-3.8-flash-lite-tts', 0.002, 0.004],
  ] as const)(
    'prices %s on replay and refresh across the introductory cutoff',
    async (model, introductory, standard) => {
      const audio = {
        format: 'wav',
        data: 'UklGRiwAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQgAAAABAAIAAwAEAA==',
      };
      const parts = [{ inlineData: { mimeType: 'audio/wav', data: audio.data } }];
      const speech = {
        candidates: [{ content: { parts } }],
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 250,
          totalTokenCount: 1250,
          candidatesTokensDetails: [{ modality: 'AUDIO', tokenCount: 250 }],
        },
      };
      const cutoff = Date.UTC(2027, 0, 1);
      vi.useFakeTimers({ toFake: ['Date'], now: cutoff - 1 });
      const provider = chat({}, model);
      await withCacheEnabled(true, async () => {
        reply(speech, { date: new Date().toUTCString() });
        expect((await provider.callApi('hi')).cost).toBeCloseTo(introductory, 12);
        vi.setSystemTime(cutoff);
        expect(await provider.callApi('hi')).toMatchObject({
          cached: true,
          audio,
          cost: expect.closeTo(introductory, 12),
        });
        const custom = chat({ inputCost: 0.000003, audioOutputCost: 0.000007 }, model);
        expect(await custom.callApi('hi')).toMatchObject({
          cached: true,
          cost: expect.closeTo(0.00475, 12),
        });
        reply(speech, { date: new Date().toUTCString() });
        expect(await provider.callApi('hi', { ...context(), bustCache: true })).toMatchObject({
          cached: false,
          audio,
          cost: expect.closeTo(standard, 12),
        });
        expect(http).toHaveBeenCalledTimes(2);
      });
    },
  );

  it('counts tool-use prompt tokens once', async () => {
    reply({
      ...textChunk('answer'),
      usageMetadata: { ...usageMetadata, toolUsePromptTokenCount: 400, totalTokenCount: 1900 },
    });
    const result = await chat({}, 'gemini-2.5-flash').callApi('hi');
    expect(result.tokenUsage).toMatchObject({ prompt: 1400, completion: 500, total: 1900 });
    expect(result.cost).toBeCloseTo(0.00167, 12);
  });

  it('prices mixed text and audio including cached input at the requested priority tier', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 8, 1) });
    reply({
      ...textChunk('answer'),
      usageMetadata: {
        ...usageMetadata,
        cachedContentTokenCount: 500,
        promptTokensDetails: [
          { modality: 'TEXT', tokenCount: 600 },
          { modality: 'AUDIO', tokenCount: 400 },
        ],
        cacheTokensDetails: [
          { modality: 'TEXT', tokenCount: 200 },
          { modality: 'AUDIO', tokenCount: 300 },
        ],
      },
    });
    const result = await chat(
      { passthrough: { service_tier: 'priority' } },
      'gemini-3.5-flash',
    ).callApi('hi');
    const sent = await body();
    expect(sent.service_tier).toBe('priority');
    expect(sent).not.toHaveProperty('serviceTier');
    expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 500, cached: 500 });
    expect(result.cost).toBeCloseTo(0.009585, 12);
  });
});

describe('AI Studio embeddings', () => {
  const model = 'gemini-embedding-001';
  const values = [0.1, -0.5];

  beforeEach(() => {
    mockProcessEnv({ GOOGLE_API_KEY: 'test-key' });
  });

  it('uses an embedding-specific id and honors a custom id', () => {
    expect(new AIStudioEmbeddingProvider(model).id()).toBe('google:embedding:gemini-embedding-001');
    expect(new AIStudioEmbeddingProvider(model, { id: 'mine' }).id()).toBe('mine');
  });

  it('posts the document to embedContent with its task, dimensionality and title', async () => {
    reply({ embedding: { values }, usageMetadata: { promptTokenCount: 7 } });
    const config = {
      apiKey: 'doc-key',
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: 256,
      title: 'My Doc',
    };
    const result = await new AIStudioEmbeddingProvider(model, { config }).callEmbeddingApi('hello');
    expect(http).toHaveBeenCalledOnce();
    const { url, headers, method } = request();
    expect(url).toBe(`${host}/v1beta/models/gemini-embedding-001:embedContent`);
    expect(method).toBe('POST');
    expect(headers.get('x-goog-api-key')).toBe('doc-key');
    expect(await body()).toEqual({
      content: { parts: [{ text: 'hello' }] },
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: 256,
      title: 'My Doc',
    });
    expect(result.embedding).toEqual(values);
    expect(result.tokenUsage).toEqual({ total: 7, numRequests: 1 });
    expect(result.cost).toBeCloseTo(0.00000105, 12);
  });

  it.each(['gemini-embedding-2', 'gemini-embedding-2-preview', 'embedding-2-preview'])(
    'charges the published input rate for %s',
    async (model) => {
      reply({ embedding: { values }, usageMetadata: { promptTokenCount: 10_000 } });
      const result = await new AIStudioEmbeddingProvider(model).callEmbeddingApi('hello');
      expect(result.cached).toBe(false);
      expect(result.cost).toBeCloseTo(0.002, 10);
      expect(result.tokenUsage).toEqual({ total: 10_000, numRequests: 1 });
    },
  );

  it('replays an embedding estimate without incurring the tokens again', async () => {
    reply({ embedding: { values }, usageMetadata: { promptTokenCount: 10_000 } });
    const provider = new AIStudioEmbeddingProvider('embedding-2-preview');
    const result = await replay(() => provider.callEmbeddingApi('hello'));
    expect(result.cached).toBe(true);
    expect(result.cost).toBeCloseTo(0.002, 10);
    expect(result.tokenUsage).toEqual({
      cached: 10_000,
      total: 10_000,
      numRequests: 0,
      incurredTokenUsage: {},
    });
  });

  it('omits optional parameters and keeps cost unknown without usage', async () => {
    reply({ embedding: { values } });
    const result = await new AIStudioEmbeddingProvider('embedding-2-preview').callEmbeddingApi(
      'hello',
    );
    expect(await body()).toEqual({ content: { parts: [{ text: 'hello' }] } });
    expect(result.cost).toBeUndefined();
    expect(result.tokenUsage).toEqual({ numRequests: 1 });
  });

  it('requires credentials for embeddings', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: undefined });
    const result = await new AIStudioEmbeddingProvider(model).callEmbeddingApi('hello');
    expect(result.error).toContain('Google API key is not set');
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects non-string embedding inputs before fetching', async () => {
    // @ts-expect-error Invalid input from an untyped caller.
    const result = await new AIStudioEmbeddingProvider(model).callEmbeddingApi(123);
    expect(result.error).toContain('Invalid input type for embedding API');
    expect(http).not.toHaveBeenCalled();
  });

  it('reports embedding transport errors', async () => {
    http.mockRejectedValueOnce(new DOMException('offline', 'AbortError'));
    expect(await new AIStudioEmbeddingProvider(model).callEmbeddingApi('hi')).toEqual({
      error: expect.stringContaining('offline'),
    });
  });

  it('sends instructions as text and dimensions as a top-level field for Embedding 2', async () => {
    reply({ embedding: { values: [0.1, 0.2] } });
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-2', {
      config: { outputDimensionality: 256 },
    });
    const input = 'task: search result | query: electric cars';
    expect((await provider.callEmbeddingApi(input)).embedding).toEqual([0.1, 0.2]);
    expect(request().url).toMatch(/models\/gemini-embedding-2:embedContent$/);
    expect(await body()).toEqual({
      content: { parts: [{ text: input }] },
      outputDimensionality: 256,
    });
  });

  it.each([
    [
      { taskType: 'RETRIEVAL_QUERY' },
      'taskType. Include the task or title in the input text instead.',
    ],
    [{ title: 'Manual' }, 'title. Include the task or title in the input text instead.'],
    [{ autoTruncate: false }, 'autoTruncate. Omit this option when using embedContent.'],
  ] as const)(
    'rejects unsupported Embedding 2 options before sending a request: %j',
    async (config, message) => {
      const provider = new AIStudioEmbeddingProvider('gemini-embedding-2', { config });
      expect(await provider.callEmbeddingApi('text')).toEqual({
        error: `gemini-embedding-2 does not support ${message}`,
      });
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([{ values: [] }, { values: [null] }, { values: ['0.1'] }, { values: 'string' }])(
    'rejects malformed embedding values: %j',
    async ({ values }) => {
      const data = { embedding: { values } };
      reply(data);
      const provider = new AIStudioEmbeddingProvider('gemini-embedding-2');
      expect(await provider.callEmbeddingApi('text')).toEqual({
        error: 'No valid embedding vector in Google AI Studio response.',
      });
    },
  );

  it('preserves the service diagnostic on an embedding response without a vector', async () => {
    reply({ error: { message: 'bad' } });
    expect(await new AIStudioEmbeddingProvider(model).callEmbeddingApi('hi')).toEqual({
      error: 'Google AI Studio embedding API error: bad',
    });
  });

  it('reports missing embedding values', async () => {
    reply({ embedding: {} });
    expect(await new AIStudioEmbeddingProvider(model).callEmbeddingApi('hi')).toEqual({
      error: expect.stringContaining('No valid embedding vector'),
    });
  });

  it('rejects chat calls without fetching', async () => {
    const result = await new AIStudioEmbeddingProvider(model).callApi('hi');
    expect(result.error).toContain('embedding provider');
    expect(http).not.toHaveBeenCalled();
  });
});

it('routes default grading roles with the owning key and selects JSON for the JSON grader (#9108)', async () => {
  const interactions = `${host}/v1beta/interactions`;
  const generateContent = `${host}/v1beta/models/gemini-3.8-flash:generateContent`;
  http.mockImplementation(async ({ url }) =>
    Response.json(
      url === interactions
        ? {
            status: 'completed',
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'answer' }] }],
          }
        : textChunk('answer'),
    ),
  );
  const defaults = getGoogleAiStudioProviders({ GOOGLE_API_KEY: '{{ "first" | upper }}' });
  const other = getGoogleAiStudioProviders({ GOOGLE_API_KEY: 'other' });
  for (const role of [
    'gradingProvider',
    'gradingJsonProvider',
    'llmRubricProvider',
    'suggestionsProvider',
    'synthesizeProvider',
  ] as const) {
    expect((await other[role].callApi(role)).output).toBe('answer');
    expect(Object.fromEntries(request().headers)).toMatchObject({ 'x-goog-api-key': 'other' });
    expect((await defaults[role].callApi(role)).output).toBe('answer');
    const { url, headers } = request();
    expect(url).toBe(role === 'gradingJsonProvider' ? generateContent : interactions);
    expect(headers.get('x-goog-api-key')).toBe('FIRST');
    const payload = await body();
    if (role === 'gradingJsonProvider') {
      expect(payload.generationConfig.response_mime_type).toBe('application/json');
    } else {
      expect(payload.model).toBe('gemini-3.8-flash');
    }
  }
});
