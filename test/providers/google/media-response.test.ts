import { describe, expect, it } from 'vitest';
import { handleGuardrails } from '../../../src/assertions/guardrails';
import { withCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { mockGoogleMedia } from './mediaFixtures';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';
import type { AssertionParams } from '../../../src/types/index';

const { http, reply, request } = mockGoogleMedia();
const model = 'gemini-3.1-flash-image';
const banana = 'gemini-nano-banana-2.1';
const banana3 = 'gemini-nano-banana-3';
function load(config: GoogleProviderConfig = {}, name = banana) {
  return loadApiProvider('google:' + name, { options: { config: { apiKey: 'key', ...config } } });
}
async function draw(name = model, config: GoogleProviderConfig = {}) {
  return (await load(config, name)).callApi('Draw');
}
const context = { prompt: { raw: 'Draw', label: 'Draw' }, vars: {} };
const first = { inlineData: { mimeType: 'image/png', data: 'YQ==' } };
const second = { inlineData: { mimeType: 'image/jpeg', data: 'Yg==' } };
const candidates = [{ content: { parts: [first] }, finishReason: 'STOP' }];

describe('Gemini image accounting', () => {
  it.each([
    ['gemini-3-pro-image', 0.14212],
    [banana, 0.038925],
    [banana3, 0.038925],
  ] as const)(
    'bills input, thinking and text separately from image output on %s',
    async (name, cost) => {
      reply({
        candidates,
        usageMetadata: {
          promptTokenCount: 1000,
          thoughtsTokenCount: 500,
          candidatesTokenCount: 1130,
          totalTokenCount: 2630,
          candidatesTokensDetails: [
            { modality: 'TEXT', tokenCount: 10 },
            { modality: 'IMAGE', tokenCount: 1120 },
          ],
        },
      });
      const result = await draw(name);
      expect(result.cost).toBeCloseTo(cost, 10);
      expect(result.tokenUsage).toMatchObject({
        prompt: 1000,
        completion: 1130,
        total: 2630,
        numRequests: 1,
        completionDetails: { reasoning: 500 },
      });
    },
  );

  it.each([
    ['UPSCALE', [first], 1680],
    ['SVG_LAYERING', [{ inlineData: { mimeType: 'image/svg+xml', data: 'Yw==' } }, first], 0],
    ['SVG_LAYERING', [{ inlineData: { mimeType: 'image/svg+xml', data: 'Yw==' } }, first], 3360],
  ] as const)(
    'bills reported image tokens for %s without charging for previews',
    async (task, parts, tokenCount) => {
      reply({
        candidates: [{ content: { parts }, finishReason: 'STOP' }],
        usageMetadata: {
          candidatesTokensDetails: [
            { modality: 'TEXT', tokenCount: 20 },
            { modality: 'IMAGE', tokenCount },
          ],
        },
      });
      const result = await draw(banana3, {
        generationConfig: { imageConfig: { imageSize: '4K', task } },
      });
      expect(result.images).toHaveLength(parts.length);
      expect(result.cost).toBeCloseTo((20 * 7.5 + tokenCount * 30) / 1e6, 12);
    },
  );

  it.each([
    [false, 0.0351],
    [true, 0.03402],
  ] as const)('prices implicit cache reads for vertexai=%s', async (vertexai, cost) => {
    reply({
      candidates,
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 800,
        candidatesTokenCount: 1120,
        totalTokenCount: 2120,
      },
    });
    const result = await draw(banana, { vertexai });
    expect(result.cached).toBe(false);
    expect(result.tokenUsage).toMatchObject({ prompt: 1000, cached: 800 });
    expect(result.cost).toBeCloseTo(cost, 12);
  });
});

describe('Gemini image responses', () => {
  it('reports a safety block without a finish message', async () => {
    reply({ candidates: [{ finishReason: 'SAFETY' }] });
    expect((await draw()).error).toBe('Response was blocked with finish reason: SAFETY');
  });

  it.each([
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'IMAGE_RECITATION',
    'NO_IMAGE',
    'IMAGE_OTHER',
  ])('preserves the %s refusal and its message', async (finishReason) => {
    reply({
      candidates: [
        {
          content: ['NO_IMAGE', 'IMAGE_OTHER'].includes(finishReason)
            ? { parts: [{ text: 'Unable to draw' }] }
            : {},
          finishReason,
          finishMessage: 'Try another prompt.',
        },
      ],
    });
    const result = await draw(banana);
    expect(result.error).toContain(`${finishReason}: Try another prompt.`);
    expect(result.output).toBeUndefined();
  });

  it('reports a prompt-level block without candidates', async () => {
    reply({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } });
    expect((await draw()).error).toContain('Response blocked: PROHIBITED_CONTENT');
  });

  it('surfaces API errors', async () => {
    reply({ error: { message: 'Invalid request' } }, { status: 400 });
    expect((await draw()).error).toBe('Invalid request');
  });

  it.each([
    { text: [], output: 'data:image/png;base64,YQ==' },
    { text: [{ text: 'Description' }], output: 'Description' },
  ])('returns and charges for the final images with output=$output', async ({ text, output }) => {
    reply({
      usageMetadata: { totalTokenCount: 1200 },
      candidates: [
        {
          content: {
            parts: [
              { thought: true, inlineData: { mimeType: 'image/png', data: 'Yw==' } },
              ...text,
              first,
              second,
            ],
          },
        },
      ],
    });
    const result = await draw();
    expect(result.output).toBe(output);
    expect(result.images).toEqual([
      { data: 'data:image/png;base64,YQ==', mimeType: 'image/png' },
      { data: 'data:image/jpeg;base64,Yg==', mimeType: 'image/jpeg' },
    ]);
    expect(result.cost).toBe(0.1344);
  });
});

describe('image results and cache replay', () => {
  const parts = [
    { text: 'A circle', thoughtSignature: 'text-signature' },
    {
      inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
      thoughtSignature: 'image-signature',
    },
  ];
  const groundingMetadata = {
    groundingChunks: [{ web: { uri: 'https://example.com/source', title: 'Source' } }],
  };
  const candidate = { content: { role: 'model', parts }, finishReason: 'STOP', groundingMetadata };
  const data = {
    candidates: [candidate],
    usageMetadata: {
      promptTokenCount: 100,
      toolUsePromptTokenCount: 5000,
      candidatesTokenCount: 1120,
      thoughtsTokenCount: 7,
      totalTokenCount: 6227,
    },
  };

  it.each([
    ['prompt', 'Prompt failed safety checks'],
    ['candidate', 'Output failed safety checks'],
  ])('attributes a %s flag in the guardrails assertion', async (scope, reason) => {
    const safetyRatings = [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'HIGH' }];
    reply(
      scope === 'prompt'
        ? { candidates: [candidate], promptFeedback: { safetyRatings } }
        : { candidates: [{ ...candidate, safetyRatings }] },
    );
    const provider = await load();
    const providerResponse = await provider.callApi('Draw');
    expect(providerResponse.error).toBeUndefined();
    const grade = await handleGuardrails({
      assertion: { type: 'guardrails' },
      providerResponse,
      inverse: false,
    } as AssertionParams);
    expect(grade).toMatchObject({ pass: false, reason });
  });

  it('keeps signed Nano Banana 3 images for follow-up edits', async () => {
    reply(data);
    const result = await draw(banana3);
    expect(result.conversationOutput).toEqual(parts);
    expect(result.metadata?.thoughtSignatures).toEqual(['text-signature', 'image-signature']);
  });

  it('replays signed parts, grounding, usage and the estimate without billing Search as input', async () => {
    reply(data);
    const provider = await load({ tools: [{ googleSearch: {} }] });
    const draw = () => withCacheEnabled(true, () => provider.callApi('Draw'));
    const fresh = await draw();
    const replay = await draw();
    expect(http).toHaveBeenCalledOnce();
    for (const result of [fresh, replay]) {
      expect(result.output).toBe('A circle');
      expect(result.images).toEqual([
        { mimeType: 'image/png', data: 'data:image/png;base64,aW1hZ2U=' },
      ]);
      expect(result.conversationOutput).toEqual(parts);
      expect(result.metadata?.thoughtSignatures).toEqual(['text-signature', 'image-signature']);
      expect(result.metadata?.groundingMetadata).toEqual(groundingMetadata);
      expect(result.tokenUsage).toMatchObject({
        prompt: 5100,
        completion: 1120,
        total: 6227,
        completionDetails: { reasoning: 7 },
      });
      expect(result.cost).toBeCloseTo(0.0338025, 12);
      expect(result.raw).toEqual(data);
    }
    expect(fresh).toMatchObject({ cached: false, tokenUsage: { numRequests: 1 } });
    expect(replay).toMatchObject({ cached: true, tokenUsage: { numRequests: 0, cached: 6227 } });
    expect(replay.tokenUsage?.incurredTokenUsage).toEqual({});
  });

  it.each([false, true])(
    'reports Search context without charging for it on Flash Image (Vertex: %s)',
    async (vertexai) => {
      http.mockImplementation(async () => Response.json(data));
      const provider = await load({ vertexai, tools: [{ googleSearch: {} }] }, model);
      const draw = () => withCacheEnabled(true, () => provider.callApi('Draw'));
      const fresh = await draw();
      const second = await draw();
      expect(http).toHaveBeenCalledTimes(vertexai ? 2 : 1);
      for (const result of [fresh, second]) {
        expect(result.tokenUsage?.prompt).toBe(5100);
        expect(result.cost).toBeCloseTo(0.067271, 12);
      }
      expect(fresh.tokenUsage?.numRequests).toBe(1);
      expect(second.tokenUsage?.numRequests).toBe(vertexai ? 1 : 0);
      expect(second.cached).toBe(!vertexai);
    },
  );

  it('separates responses by API key and honors explicit cache policy over debug', async () => {
    let call = 0;
    http.mockImplementation(async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: 'Response ' + ++call }] } }],
      }),
    );
    const first = await load({ apiKey: 'first' });
    const second = await load({ apiKey: 'second' });
    await withCacheEnabled(true, async () => {
      expect((await first.callApi('Draw')).output).toBe('Response 1');
      expect((await second.callApi('Draw')).output).toBe('Response 2');
      expect(
        (await first.callApi('Draw', { ...context, bustCache: true, debug: false })).output,
      ).toBe('Response 3');
      expect((await first.callApi('Draw', { ...context, debug: true })).output).toBe('Response 4');
      const replay = await first.callApi('Draw', { ...context, bustCache: false, debug: true });
      expect(replay.output).toBe('Response 1');
      expect(replay.images).toBeUndefined();
      expect(replay.tokenUsage?.prompt).toBeUndefined();
      expect(replay.tokenUsage?.completion).toBeUndefined();
      expect(replay.tokenUsage?.total).toBeUndefined();
      expect(replay.tokenUsage?.numRequests).toBe(0);
    });
  });
});

describe('terminal stream chunks', () => {
  const studio = 'google:gemini-2.5-flash';
  const vertex = 'vertex:gemini-3.8-flash';
  const tts = 'vertex:gemini-3.8-flash-tts';
  const pcm = Buffer.from([1, 0, 2, 0]);
  const usage = { prompt: 10, completion: 2, total: 12 };
  const ratings = [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'HIGH' }];
  const text = { parts: [{ text: 'Partial output' }] };
  const chunk = (candidate: object) => ({ candidates: [candidate] });
  const audio = [0, 2].map((start) =>
    chunk({
      content: {
        parts: [
          {
            inlineData: {
              mimeType: 'audio/l16;rate=24000',
              data: pcm.subarray(start, start + 2).toString('base64'),
            },
          },
        ],
      },
    }),
  );
  const usageMetadata = {
    promptTokenCount: 10,
    candidatesTokenCount: 2,
    totalTokenCount: 12,
    trafficType: 'ON_DEMAND',
  };
  async function stream(route: string, chunks: object[]) {
    const auth = route.startsWith('vertex:')
      ? { projectId: 'fixture-project', region: 'global', expressMode: false }
      : { apiKey: 'key' };
    const provider = await loadApiProvider(route, {
      options: { config: { ...auth, streaming: true } },
    });
    reply(chunks);
    const result = await provider.callApi('Speak');
    expect(request().url).toContain('/' + route.split(':')[1] + ':streamGenerateContent');
    return result;
  }

  it.each([
    [studio, 'STOP'],
    [studio, 'MAX_TOKENS'],
    [vertex, 'STOP'],
  ])(
    'retains %s text and accounts for trailing usage after a contentless %s',
    async (route, finishReason) => {
      const result = await stream(route, [
        chunk({ content: text }),
        chunk({ finishReason, safetyRatings: ratings }),
        { usageMetadata },
      ]);
      expect(result.output).toBe('Partial output');
      if (route === studio) {
        expect(result.guardrails).toMatchObject({ flaggedOutput: true, flagged: true });
      }
      expect(result.tokenUsage).toMatchObject(usage);
      expect(result.cost).toBeGreaterThan(0);
    },
  );

  it('retains earlier Studio safety ratings when the terminal chunk omits them', async () => {
    const result = await stream(studio, [
      chunk({ content: text, safetyRatings: ratings }),
      chunk({ finishReason: 'STOP' }),
    ]);
    expect(result.guardrails?.flaggedOutput).toBe(true);
  });

  it.each([
    ['google:gemini-3.8-flash-tts', 'MAX_TOKENS'],
    [tts, 'STOP'],
    ['vertex:gemini-3.8-flash-lite-tts', 'MAX_TOKENS'],
  ])(
    'returns both %s audio chunks and charges for usage on a contentless %s',
    async (route, finishReason) => {
      const result = await stream(route, [...audio, { ...chunk({ finishReason }), usageMetadata }]);
      expect(result.audio?.format).toBe('wav');
      expect(Buffer.from(result.audio?.data ?? '', 'base64').subarray(44)).toEqual(pcm);
      expect(result.tokenUsage).toMatchObject(usage);
      expect(result.cost).toBeGreaterThan(0);
      if (route.startsWith('vertex:')) {
        expect(result.metadata?.trafficType).toBe('ON_DEMAND');
      }
    },
  );

  it.each(['STOP', 'MAX_TOKENS'])(
    'rejects a Vertex stream containing only %s',
    async (finishReason) => {
      const result = await stream(tts, [{ ...chunk({ finishReason }), usageMetadata }]);
      expect(result.error).toContain('No output found');
      expect(result.output).toBeUndefined();
      expect(result.audio).toBeUndefined();
    },
  );

  it.each([
    [studio, 'SAFETY'],
    [studio, 'RECITATION'],
    [tts, 'SAFETY'],
    [tts, 'RECITATION'],
  ])('discards the partial %s output after a %s refusal', async (route, finishReason) => {
    const partial = route === studio ? [chunk({ content: text })] : audio;
    const refusal = route === studio ? { finishReason, safetyRatings: ratings } : { finishReason };
    const result = await stream(route, [...partial, { ...chunk(refusal), usageMetadata }]);
    expect(result.error).toContain(finishReason);
    expect(result.output).toBeUndefined();
    expect(result.audio).toBeUndefined();
    if (route === tts) {
      expect(result.guardrails).toMatchObject({ flagged: true, flaggedOutput: true });
    }
  });

  it('rejects Vertex audio ending in a nonterminal chunk without content', async () => {
    const result = await stream(tts, [...audio, { ...chunk({}), usageMetadata }]);
    expect(result.error).toContain('No output found');
    expect(result.audio).toBeUndefined();
  });
});
