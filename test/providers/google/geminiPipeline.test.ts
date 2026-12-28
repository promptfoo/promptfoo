import { describe, expect, it, vi } from 'vitest';
import * as esm from '../../../src/esm';
import { AIStudioChatProvider } from '../../../src/providers/google/ai.studio';
import {
  getGeminiTokenUsage,
  parseGeminiContent,
  prepareGeminiRequest,
} from '../../../src/providers/google/gemini';
import { VertexChatProvider } from '../../../src/providers/google/vertex';
import { withResponseCacheMetadata } from '../../../src/providers/shared';
import { createDeferred } from '../../util/utils';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';
import type { GeminiApiResponse } from '../../../src/providers/google/util';

const facades = ['ai-studio', 'vertex'] as const;

it.each([
  ['AI Studio', AIStudioChatProvider],
  ['Vertex', VertexChatProvider],
] as const)('%s cancels while a tool file is loading', async (_name, Provider) => {
  const provider = new Provider('gemini-2.5-flash', {
    config: { apiKey: 'fixture' },
  });
  const controller = new AbortController();
  const { promise: started, resolve: markStarted } = createDeferred<void>();
  const { promise: tools, reject: stopLoading } = createDeferred<never>();
  void tools.catch(() => undefined);
  const load = vi.spyOn(esm, 'importModule').mockResolvedValue({
    getTools: () => {
      markStarted();
      return tools;
    },
  });
  const call = provider.callApi(
    'hello',
    {
      prompt: { raw: 'hello', label: 'fixture', config: { tools: 'file://fixture.js:getTools' } },
      vars: {},
    },
    { abortSignal: controller.signal },
  );
  try {
    await Promise.race([started, call]);
    controller.abort();
    await expect(
      Promise.race([
        call,
        new Promise((resolve) => setImmediate(() => resolve('tool loading still pending'))),
      ]),
    ).rejects.toBe(controller.signal.reason);
  } finally {
    stopLoading(new Error('release tool fixture'));
    await call.catch(() => undefined);
    load.mockRestore();
  }
});

it.each([
  { data: [] },
  { data: [{ usageMetadata: { totalTokenCount: 3 } }] },
  { data: [{ promptFeedback: { safetyRatings: [{ probability: 'NEGLIGIBLE' }] } }] },
])('preserves the Vertex error for candidate-free stream %j', ({ data }) => {
  expect(parseGeminiContent(data as GeminiApiResponse, 'vertex')).toEqual({
    kind: 'response',
    response: { error: 'No output found in response' },
  });
});

it.each(facades)('reports a %s API error even after partial content', (facade) => {
  const data = [
    { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
    { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
    null,
    { usageMetadata: {} },
  ];
  expect(parseGeminiContent(data as GeminiApiResponse, facade)).toEqual({
    kind: 'response',
    response: { error: 'Error 429: Quota exceeded' },
  });
});

it('rejects malformed Vertex candidates but preserves finish-only frames', () => {
  const data = [
    { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
    { candidates: [{}] },
  ] as GeminiApiResponse;
  expect(parseGeminiContent(data, 'vertex')).toMatchObject({
    kind: 'response',
    response: { error: 'No output found in response' },
  });
  expect(
    parseGeminiContent(
      [data[0], { candidates: [{ finishReason: 'MAX_TOKENS' }] }] as GeminiApiResponse,
      'vertex',
    ),
  ).toMatchObject({ kind: 'content', output: 'partial' });
});

it('retains terminal AI Studio safety ratings without dropping streamed output', () => {
  const parsed = parseGeminiContent(
    [
      { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
      {
        candidates: [
          {
            finishReason: 'MAX_TOKENS',
            safetyRatings: [
              { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', probability: 'HIGH', blocked: false },
            ],
          },
        ],
      },
    ] as GeminiApiResponse,
    'ai-studio',
  );
  expect(parsed).toMatchObject({
    kind: 'content',
    output: 'partial',
    safetyRatings: [{ probability: 'HIGH' }],
  });
});

describe.each(facades)('%s shared Gemini pipeline', (facade) => {
  it('retains content when streaming ends with an empty STOP and usage-only frame', () => {
    const data = [
      {
        candidates: [
          {
            content: { parts: [{ text: 'Hello ' }] },
            safetyRatings: [
              { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', probability: 'HIGH', blocked: false },
            ],
          },
        ],
      },
      { candidates: [{ content: { parts: [{ text: 'world' }] } }] },
      ...Array.from({ length: 200 }, (_, i) => ({
        candidates: [{ finishReason: 'STOP', [`extra${i}`]: i }],
      })),
      { usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } },
      { candidates: [{ finishReason: 'STOP' }] },
    ] as GeminiApiResponse;
    expect(parseGeminiContent(data, facade)).toEqual({
      kind: 'content',
      output: 'Hello world',
      safetyRatings: [
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', probability: 'HIGH', blocked: false },
      ],
      data,
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
    });
  });
});

it('preserves unknown usage and vendor prompt-cache accounting', () => {
  expect(getGeminiTokenUsage(undefined, 'ai-studio')).toMatchObject({
    total: undefined,
    prompt: undefined,
    completion: undefined,
  });
  expect(getGeminiTokenUsage(undefined, 'vertex')).toMatchObject({
    total: 0,
    prompt: 0,
    completion: 0,
  });
  expect(
    getGeminiTokenUsage(
      {
        promptTokenCount: 5,
        totalTokenCount: 7,
        cachedContentTokenCount: 3,
        thoughtsTokenCount: 1,
      },
      'ai-studio',
    ),
  ).toMatchObject({ total: 7, cached: 3, completionDetails: { reasoning: 1 } });
  const vendorUsage = getGeminiTokenUsage(
    { promptTokenCount: 5, totalTokenCount: 7, cachedContentTokenCount: 3 },
    'ai-studio',
  );
  const localHit = withResponseCacheMetadata({ tokenUsage: vendorUsage }, true);
  expect(localHit.tokenUsage).toMatchObject({
    total: 7,
    cached: 7,
    numRequests: 0,
    completionDetails: { cacheReadInputTokens: 3 },
  });
});

it('merges prompt overrides and built-in tools without mutating defaults', async () => {
  const config = Object.freeze({
    temperature: 0.5,
    generationConfig: Object.freeze({ topK: 2 }),
    passthrough: Object.freeze({ tools: { googleSearch: {} }, service_tier: 'priority' }),
  }) as GoogleProviderConfig;
  const getTools = vi.fn().mockResolvedValue([{ functionDeclarations: [{ name: 'fixture' }] }]);
  const prepared = await prepareGeminiRequest(
    config,
    'Hello',
    {
      prompt: { raw: 'Hello', label: 'fixture', config: { temperature: 0 } },
      vars: {},
    },
    getTools,
  );
  expect(prepared.config.temperature).toBe(0);
  expect(prepared.config.generationConfig?.topK).toBe(2);
  expect(prepared.serviceTier).toBe('priority');
  expect(prepared.mergedTools).toHaveLength(2);
  expect(config.temperature).toBe(0.5);
});

it('disables executable tools consistently while retaining built-in tools', async () => {
  const getTools = vi
    .fn()
    .mockResolvedValue([{ functionDeclarations: [{ name: 'fixture' }] }, { googleSearch: {} }]);
  const { mergedTools, toolConfig, toolsDisabled } = await prepareGeminiRequest(
    {
      toolConfig: {
        functionCallingConfig: { mode: 'AUTO' },
        retrievalConfig: { languageCode: 'en' },
      },
      passthrough: { tool_config: { include_server_side_tool_invocations: true } },
    },
    'Hello',
    { prompt: { raw: 'Hello', label: 'fixture', config: { tool_choice: 'none' } }, vars: {} },
    getTools,
  );
  expect(toolConfig).toEqual({
    functionCallingConfig: { mode: 'NONE' },
    retrievalConfig: { languageCode: 'en' },
    includeServerSideToolInvocations: true,
  });
  expect(toolsDisabled).toBe(true);
  expect(getTools).toHaveBeenCalledWith({ skipExecutableToolFiles: true });
  expect(mergedTools).toEqual([{ googleSearch: {} }]);
});
