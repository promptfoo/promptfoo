import fs from 'node:fs';
import path from 'node:path';

import { GoogleAuth, JWT } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { setBlobStorageProvider } from '../../../src/blobs';
import { FilesystemBlobStorageProvider } from '../../../src/blobs/filesystemProvider';
import { getCache, withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import { GoogleInteractionsProvider } from '../../../src/providers/google/interactions';
import { wrapProviderWithRateLimiting } from '../../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../../src/scheduler/rateLimitRegistry';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { createTempDir, removeTempDir } from '../../util/utils';
import {
  bytes,
  claims,
  expectNoAssets,
  expectOwnedVideo,
  expectStoredVideo,
  mockGoogleMedia,
  serviceAccount,
  stall,
  useVideoStore,
  videoOwner,
} from './mediaFixtures';

import type { EnvOverrides } from '../../../src/contracts/env';
import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const { http, grant, file: credentialFile, body, request, reply } = mockGoogleMedia();
useVideoStore();
const robotics = 'gemini-robotics-er-2-preview';
const preview = 'gemini-omni-flash-preview';
const stable = 'gemini-omni-1.1-flash';
const omni12 = 'gemini-omni-1.2-flash';
const studio = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const express = 'https://aiplatform.googleapis.com/v1beta1/interactions';
const revision = '2026-05-20';
const key = 'studio-key';
const video = { type: 'video', mime_type: 'video/webm', data: 'AP9BgA==' };
const search = [{ type: 'google_search' }];
const text = (value: string) => ({ type: 'text', text: value });
const output = (...content: object[]) => ({ type: 'model_output', content });
const user = (...content: object[]) => ({ type: 'user_input', content });
const complete = (...steps: object[]) => ({ id: 'turn-2', status: 'completed', steps });
const pending = { id: 'pending/2', status: 'in_progress' };

// Interactions also accepts native generation fields outside the generateContent schema.
type Config = GoogleProviderConfig & { generationConfig?: Record<string, unknown> };
const provider = (model: string, config: Config = {}) =>
  new GoogleInteractionsProvider(model, { config: { apiKey: key, ...config } });
const robot = (config: Config = {}) => provider(robotics, config);
const omni = (config: Config = {}) => provider(preview, config);
const vertex = (config: Config = {}, env?: EnvOverrides) =>
  new GoogleInteractionsProvider(robotics, { config: { vertexai: true, ...config }, env });
const context = (config: Config, vars: Record<string, string> = {}) => ({
  prompt: { raw: 'Move', label: 'Move', config },
  vars,
});

const oauthHeaders = {
  authorization: 'Bearer detected@fixture.invalid',
  'x-goog-user-project': 'quota-project',
};

beforeEach(() => {
  http.mockImplementation(async () => Response.json(complete(output(text('ready')))));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('model selection and pricing', () => {
  it.each([
    [preview, undefined],
    [stable, undefined],
    [omni12, undefined],
    [robotics, preview],
  ] as const)(
    'sends the native video request and prices the latest %s result',
    async (selector, override) => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 15));
      const model = override ?? selector;
      const target = await loadApiProvider('google:' + selector, {
        options: {
          config: {
            apiKey: key,
            vertexai: model === stable,
            aspectRatio: '9:16',
            store: true,
            safetySettings: [
              { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_LOW_AND_ABOVE' },
              { category: 'HARM_CATEGORY_HARASSMENT', probability: 'BLOCK_MEDIUM_AND_ABOVE' },
            ],
            systemInstruction: 'Unsupported',
            stopSequences: ['STOP'],
            generationConfig: {
              temperature: 0.2,
              topP: 0.5,
              negative_prompt: 'no text',
              thinking_level: 'low',
            },
            maxOutputTokens: 2048,
            seed: 42,
            service_tier: 'standard',
            passthrough: {
              model: override,
              serviceTier: 'priority',
              previous_interaction_id: 'turn-1',
              system_instruction: 'Unsupported',
              generation_config: {
                video_config: { task: 'text_to_video' },
                stop_sequences: ['STOP'],
              },
              temperature: 0.8,
              stopSequences: ['STOP'],
              stream: true,
              background: true,
            },
          },
        },
      });
      reply({
        ...complete(output({ type: 'video', data: 'b2xk' }), output(video)),
        usage: {
          total_input_tokens: 100,
          total_output_tokens: 600,
          total_reasoning_tokens: 20,
          output_tokens_by_modality: [
            { modality: 'text', tokens: 100 },
            { modality: 'video', tokens: 500 },
          ],
        },
      });
      const result = await target.callApi('City at dusk', {
        ...context({
          passthrough: { stop_sequences: ['STOP'], generationConfig: { stopSequences: ['END'] } },
        }),
        ...videoOwner,
      });
      expectApiKey(studio, key);
      expect(await body()).toEqual({
        model,
        input: 'City at dusk',
        response_format: { type: 'video', aspect_ratio: '9:16' },
        previous_interaction_id: 'turn-1',
        store: true,
        service_tier: 'priority',
        safety_settings: [
          { type: 'hate_speech', threshold: 'block_low_and_above' },
          { type: 'harassment', threshold: 'block_medium_and_above' },
        ],
        generation_config: {
          seed: 42,
          max_output_tokens: 2048,
          thinking_level: 'low',
          video_config: { task: 'text_to_video' },
        },
        background: false,
        stream: false,
      });
      await expectOwnedVideo(result, 'video/webm');
      expect(result.video).toMatchObject({
        id: 'turn-2',
        format: 'webm',
        model,
        aspectRatio: '9:16',
      });
      expect(result.tokenUsage).toMatchObject({
        prompt: 100,
        completion: 600,
        total: 720,
        cached: 0,
        numRequests: 1,
        completionDetails: { reasoning: 20 },
      });
      expect(result.cost).toBeCloseTo(model === omni12 ? 0.00723 : 0.00998, 12);
    },
  );

  it.each(['google:', 'vertex:', 'vertex:interactions:'])(
    'keeps %s Omni 1.2 stateless by default',
    async (prefix) => {
      const vertex = prefix.startsWith('vertex');
      const format = { type: 'video', duration: '3s', resolution: '360p' };
      const target = await loadApiProvider(prefix + omni12, {
        options: {
          config: { apiKey: key, passthrough: { response_format: vertex ? [format] : format } },
        },
      });
      reply({
        ...complete(output(video)),
        usage: {
          total_input_tokens: 18,
          total_output_tokens: 5793,
          total_thought_tokens: 427,
          output_tokens_by_modality: [{ modality: 'video', tokens: 5793 }],
        },
      });
      const result = await target.callApi('Generate a three-second clip');
      expectApiKey(vertex ? express : studio, key);
      expect(await body()).toMatchObject({
        model: omni12,
        store: false,
        response_format: vertex ? [format] : format,
      });
      expect(result.cost).toBeCloseTo(0.073386, 12);
    },
  );

  it('returns Omni video inline for --no-write without creating a blob or referencing an unsaved eval', async () => {
    reply(complete(output(video)));
    const result = await provider(omni12).callApi('Draw', {
      ...context({}),
      evaluationId: 'not-in-the-database',
      evaluationPersisted: false,
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[Video: Draw]');
    expect(result.video?.url).toBe('data:video/webm;base64,AP9BgA==');
    expect(result.video?.blobRef).toBeUndefined();
    await expectNoAssets();
  });

  it('sends a stateful Vertex Omni 1.2 upscale using the preceding interaction', async () => {
    const response_format = [{ type: 'video', resolution: '1080p' }];
    const generation_config = { video_config: { task: 'upscale' } };
    const target = await loadApiProvider('vertex:' + omni12, {
      options: { config: { projectId: 'owner', store: true } },
    });
    reply(complete(output(video)));
    const result = await target.callApi(
      'Upsample video.',
      context({
        previousInteractionId: 'turn-1',
        passthrough: { response_format, generation_config },
      }),
    );
    expectOAuth(
      'https://aiplatform.googleapis.com/v1beta1/projects/owner/locations/global/interactions',
    );
    expect(await body()).toMatchObject({
      model: omni12,
      store: true,
      previous_interaction_id: 'turn-1',
      response_format,
      generation_config,
    });
    expect(result.metadata?.interactionId).toBe('turn-2');
  });

  const sampling = { temperature: 0, topP: 0.7 };
  const vertexModel = 'gemini-omni-1.1-flash-preview';
  it.each([
    ['vertex:' + vertexModel, vertexModel, sampling, {}],
    [
      'google:' + preview,
      preview,
      { generationConfig: { ...sampling, temperature: 0.5 } },
      { passthrough: { generation_config: { temperature: 0 } } },
    ],
    [
      'palm:' + preview,
      preview,
      {},
      { passthrough: { generation_config: { temperature: 0, top_p: 0.7 } } },
    ],
  ] as const)(
    'sends the Vertex video format and sampling controls for %s',
    async (selector, model, settings, overrides) => {
      const target = await loadApiProvider(selector, {
        options: {
          config: { vertexai: true, projectId: 'owner', aspectRatio: '16:9', ...settings },
        },
      });
      reply({
        ...complete(output(video)),
        usage: { total_input_tokens: 100, total_output_tokens: 600 },
      });
      const result = await target.callApi('City at dusk', context(overrides));
      expectOAuth(
        'https://aiplatform.googleapis.com/v1beta1/projects/owner/locations/global/interactions',
      );
      expect(await body()).toEqual({
        model,
        input: [text('City at dusk')],
        response_format: [{ type: 'video', aspect_ratio: '16:9' }],
        generation_config: { temperature: 0, top_p: 0.7 },
        background: false,
        stream: false,
      });
      expect(result.video?.model).toBe(model);
      expect(result.cost).toBeCloseTo(0.00555, 12);
    },
  );

  it('routes Transcribe 1 audio and transcription options through native Interactions', async () => {
    const input = [
      {
        type: 'audio',
        uri: 'https://generativelanguage.googleapis.com/v1beta/files/sample',
        mime_type: 'audio/mp3',
      },
    ];
    const annotations = [{ type: 'word_info', text: 'Hello', start_offset: '0.1s' }];
    const generation_config = {
      transcription_config: { mode: { type: 'verbatim', timestamp_granularities: ['word'] } },
    };
    reply({
      ...complete(output({ ...text('Hello'), annotations })),
      usage: { total_input_tokens: 100, total_output_tokens: 10 },
    });
    const transcribe = await loadApiProvider('google:gemini-transcribe-1', {
      options: { config: { apiKey: key, store: false, passthrough: { generation_config } } },
    });
    const result = await transcribe.callApi(JSON.stringify(input));
    expect(request().url).toBe(studio);
    expect(await body()).toEqual({
      model: 'gemini-transcribe-1',
      input,
      generation_config,
      store: false,
      stream: false,
      background: false,
    });
    expect(result).toMatchObject({
      output: 'Hello',
      metadata: { annotations },
      cost: expect.closeTo((1.25 * 100 + 7.5 * 10) / 1e6, 10),
    });
  });

  it('transcribes an uploaded audio file and retains word annotations and paid-tier usage', async () => {
    const input = [
      { type: 'file', file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/sample' },
    ];
    const annotations = [
      { type: 'word_info', text: 'Hello', speaker: 'spk_1', start_offset: '0.1s' },
    ];
    reply({
      id: 'transcript-1',
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello', annotations }] }],
      usage: { total_input_tokens: 100, total_output_tokens: 10 },
    });
    const provider = new GoogleInteractionsProvider('gemini-3.5-transcribe', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          generation_config: { transcription_config: { language_codes: ['en-US'] } },
        },
      },
    });
    const response = await provider.callApi(JSON.stringify(input));
    const { url } = request();
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(await body()).toEqual({
      model: 'models/gemini-3.5-transcribe',
      input,
      generation_config: { transcription_config: { language_codes: ['en-US'] } },
      background: false,
      stream: false,
    });
    expect(response).toMatchObject({
      output: 'Hello',
      tokenUsage: { prompt: 100, completion: 10, total: 110, numRequests: 1 },
      metadata: { interactionId: 'transcript-1', status: 'completed', annotations },
    });
    expect(response.cost).toBeCloseTo(0.00032, 10);
  });

  it.each([undefined, {}, { total_output_tokens: 10 }])(
    'preserves a REST model resource override and leaves incomplete pricing unknown: %j',
    async (usage) => {
      reply({
        status: 'completed',
        usage,
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello' }] }],
      });
      const provider = new GoogleInteractionsProvider('gemini-omni-1.1-flash', {
        config: { apiKey: 'test-key', passthrough: { model: 'models/gemini-3.5-transcribe' } },
      });
      const result = await provider.callApi('[{"type":"file","file_uri":"files/sample"}]');
      expect(result.output).toBe('Hello');
      expect(result.cost).toBeUndefined();
      const sent = await body();
      expect(sent.model).toBe('models/gemini-3.5-transcribe');
      expect(sent).not.toHaveProperty('response_format');
    },
  );

  it.each([
    [
      { passthrough: { model: 'models/gemini-3.5-transcribe-live' } },
      'Model "gemini-3.5-transcribe-live" requires google:live:gemini-3.5-transcribe-live or vertex:live:gemini-3.5-transcribe-live.',
    ],
    [{ vertexai: true }, 'For file transcription on Vertex AI, use vertex:gemini-3.5-transcribe.'],
    [
      { vertexai: true, passthrough: { model: 'gemini-transcribe-1' } },
      'For file transcription on Vertex AI, use vertex:gemini-transcribe-1.',
    ],
    [
      { passthrough: { model: 'models/gemini-transcribe-live-1' } },
      'Model "gemini-transcribe-live-1" requires google:live:gemini-transcribe-live-1 or vertex:live:gemini-transcribe-live-1.',
    ],
    [
      { passthrough: { tools: [{ type: 'google_search' }] } },
      'Gemini Transcribe does not support tools.',
    ],
    [
      { service_tier: 'flex' as const },
      'Gemini Transcribe supports only the Standard service tier.',
    ],
  ] as const)(
    'rejects unsupported Transcribe options before transport: %j',
    async (config, error) => {
      const provider = new GoogleInteractionsProvider('gemini-3.5-transcribe', {
        config: { apiKey: 'test-key', ...config },
      });
      await expect(
        provider.callApi('[{"type":"file","file_uri":"files/sample"}]'),
      ).resolves.toEqual({ error });
      expect(http).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['gemini-4-carbon', 'XHIGH'],
    ['gemini-4-argon', 'XHIGH'],
    ['gemini-4-carbon', 'MINIMAL'],
    ['gemini-4-neon', 'MINIMAL'],
  ] as const)('rejects %s thinking level %s before dispatch', async (model, level) => {
    const result = await provider(model, {
      generationConfig: { thinkingConfig: { thinkingLevel: level } },
    }).callApi('Hello');
    expect(result.error).toContain(`${model} does not support ${level}`);
    expect(http).not.toHaveBeenCalled();
  });

  it('validates the effective model and the final native thinking override', async () => {
    const result = await provider('gemini-4-neon', {
      generationConfig: { thinkingLevel: 'low' },
    }).callApi(
      'Hello',
      context({
        passthrough: {
          model: 'models/gemini-4-carbon',
          generation_config: { thinking_level: 'xhigh' },
        },
      }),
    );
    expect(result.error).toContain('gemini-4-carbon does not support XHIGH');
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['gemini-4-hydrogen', 0.000858],
    ['gemini-4-neon', 0.001716],
  ] as const)('sends %s XHIGH thinking as xhigh without sampling fields', async (model, cost) => {
    reply({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: '130' }] }],
      usage: { total_input_tokens: 47, total_output_tokens: 7, total_thought_tokens: 98 },
    });
    const provider = new GoogleInteractionsProvider(model, {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          temperature: 0.2,
          topK: 10,
          presencePenalty: 0.5,
          candidateCount: 2,
          thinkingConfig: { thinkingLevel: 'XHIGH' },
        } as any,
      },
    });

    const result = await provider.callApi('What is 13 * 10?');

    const sent = await body();
    expect(sent.model).toBe(model);
    expect(sent.generation_config).toEqual({ thinking_level: 'xhigh' });
    expect(result.output).toBe('130');
    expect(result.cost).toBeCloseTo(cost, 12);
  });

  it('uses Robotics capabilities and pricing when the prompt overrides an Omni deployment', async () => {
    reply({
      ...complete(output(text('move'))),
      usage: { total_input_tokens: 1000, total_output_tokens: 500, total_tokens: 1500 },
    });
    const result = await omni({ passthrough: { model: 'movie-deployment' } }).callApi(
      'Plan',
      context({ passthrough: { model: robotics, tools: search } }),
    );
    expect(await body()).toEqual({
      model: robotics,
      input: 'Plan',
      tools: search,
      background: false,
      stream: false,
    });
    expect(result).toMatchObject({
      output: 'move',
      cost: 0.007,
      tokenUsage: { prompt: 1000, completion: 500, total: 1500 },
      metadata: { interactionId: 'turn-2', status: 'completed' },
    });
    expect(result.video).toBeUndefined();
  });

  it.each([
    [{ cost: 0.01 }, {}, 0.35],
    [{ inputCost: 0.02, outputCost: 1 }, { outputCost: 0.03 }, 0.95],
    [
      { cost: 0.01, audioOutputCost: 1 },
      {
        audioInputCost: 0.02,
        imageInputCost: 0.03,
        audioOutputCost: 0.04,
        videoOutputCost: 0.05,
      },
      1.19,
    ],
    [{ cost: 1 }, { cost: 0 }, 0],
    [{}, {}, undefined],
    [{ inputCost: 0.02 }, {}, undefined],
  ] as const)(
    'prices an opaque Omni alias with provider %j and prompt %j',
    async (rates, prompt, expected) => {
      reply({
        ...complete(output(video)),
        usage: {
          total_input_tokens: 10,
          total_output_tokens: 20,
          total_reasoning_tokens: 5,
          input_tokens_by_modality: [
            { modality: 'audio', tokens: 2 },
            { modality: 'image', tokens: 3 },
          ],
          output_tokens_by_modality: [
            { modality: 'audio', tokens: 4 },
            { modality: 'video', tokens: 16 },
          ],
        },
      });
      const result = await omni({ passthrough: { model: 'movie-deployment' }, ...rates }).callApi(
        'City',
        context(prompt),
      );
      expect(await body()).toMatchObject({
        model: 'movie-deployment',
        response_format: { type: 'video' },
      });
      expect(result.video?.model).toBe('movie-deployment');
      if (expected === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(expected, 12);
      }
    },
  );

  it('meters media input, tools, cached tokens, output and reasoning at separate rates', async () => {
    reply({
      ...complete(output(video)),
      usage: {
        total_input_tokens: 1000,
        total_tool_use_tokens: 100,
        total_cached_tokens: 200,
        total_output_tokens: 500,
        total_thought_tokens: 20,
        total_tokens: 1620,
        input_tokens_by_modality: [
          { modality: 'audio', tokens: 300 },
          { modality: 'image', tokens: 100 },
          { modality: 'VIDEO', tokens: 200 },
        ],
        tool_use_tokens_by_modality: [{ modality: 'audio', tokens: 100 }],
        cached_tokens_by_modality: [
          { modality: 'audio', tokens: 100 },
          { modality: 'image', tokens: 100 },
        ],
        output_tokens_by_modality: [
          { modality: 'audio', tokens: 100 },
          { modality: 'video', tokens: 300 },
        ],
      },
    });
    const result = await omni({ cost: 1 }).callApi(
      'City',
      context({
        inputCost: 0.01,
        outputCost: 0.04,
        audioInputCost: 0.02,
        audioOutputCost: 0.05,
        imageInputCost: 0.03,
        videoOutputCost: 0.06,
      }),
    );
    expect(result.tokenUsage).toMatchObject({
      prompt: 1100,
      completion: 500,
      total: 1620,
      cached: 200,
      completionDetails: { reasoning: 20 },
    });
    expect(result.cost).toBeCloseTo(48.8, 10);
  });

  it('bills the requested service tier at the rates before the 3.5 redirect', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 1));
    reply({
      ...complete(output(text('plan'))),
      usage: { total_input_tokens: 1_000_000, total_output_tokens: 1_000_000 },
    });
    const result = await robot({
      passthrough: { model: 'gemini-3.5-flash', service_tier: 'priority' },
    }).callApi('Plan', context({ service_tier: 'standard' }));
    expect((await body()).service_tier).toBe('standard');
    expect(result.cost).toBeCloseTo(10.5, 10);
  });

  it.each([
    ['gemini-4-live', 'provider'],
    ['gemini-4-live-translate', 'prompt'],
    ['gemini-3.5-live-translate-preview', 'provider'],
    ['gemini-robotics-er-2-streaming-preview', 'prompt'],
  ])('rejects a %s override on the %s before dispatch', async (model, scope) => {
    const override = { passthrough: { model } };
    const result = await robot(scope === 'provider' ? override : {}).callApi(
      'Move',
      context(scope === 'prompt' ? override : {}),
    );
    expect(result.error).toContain('google:live:' + model);
    expect(http).not.toHaveBeenCalled();
  });
});

describe('interaction inputs', () => {
  it('converts chat roles and media without extracting system messages from Omni input', async () => {
    const url = 'https://image.example/reference.png';
    reply(complete(output(video)));
    await omni().callApi(
      JSON.stringify([
        { role: 'system', content: 'policy' },
        { role: 'developer', content: 'style' },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'animate' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YQ==' } },
            { type: 'input_image', image_url: url },
            { type: 'input_audio', input_audio: { data: 'Yg==', format: 'mp3' } },
          ],
        },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'edit' },
      ]),
    );
    expect((await body()).input).toEqual([
      user(text('policy')),
      user(text('style')),
      user(
        text('animate'),
        { type: 'image', mime_type: 'image/jpeg', data: 'YQ==' },
        { type: 'image', uri: url },
        { type: 'audio', mime_type: 'audio/mpeg', data: 'Yg==' },
      ),
      output(text('done')),
      user(text('edit')),
    ]);
  });

  it('unwraps a Gemini envelope and converts native parts in both spellings', async () => {
    reply(complete(output(video)));
    await omni().callApi(
      JSON.stringify({
        system_instruction: { parts: [{ text: 'unsupported' }] },
        contents: [
          { role: 'model', parts: [{ text: 'done' }] },
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/jpeg', data: 'YQ==' } },
              { fileData: { mimeType: 'video/mp4', fileUri: 'gs://bucket/movie' } },
              { inline_data: { mime_type: 'audio/wav', data: 'Yg==' } },
              { file_data: { mime_type: 'video/webm', file_uri: 'gs://bucket/other' } },
            ],
          },
        ],
      }),
    );
    expect((await body()).input).toEqual([
      output(text('done')),
      user(
        { type: 'image', mime_type: 'image/jpeg', data: 'YQ==' },
        { type: 'video', mime_type: 'video/mp4', uri: 'gs://bucket/movie' },
        { type: 'audio', mime_type: 'audio/wav', data: 'Yg==' },
        { type: 'video', mime_type: 'video/webm', uri: 'gs://bucket/other' },
      ),
    ]);
    expect(await body()).not.toHaveProperty('system_instruction');
  });

  const image = { type: 'image', mime_type: 'image/png', data: 'YQ==' };
  it.each([{ input: image }, { input: [image, text('animate')] }])(
    'preserves native input $input',
    async ({ input }) => {
      reply(complete(output(video)));
      await omni().callApi(JSON.stringify(input));
      expect((await body()).input).toEqual(input);
    },
  );

  it('joins configured, envelope and chat instructions while keeping user media in the Robotics input', async () => {
    await robot({
      systemInstruction: 'configured',
      passthrough: { system_instruction: 'default' },
    }).callApi(
      JSON.stringify({
        systemInstruction: { parts: [{ text: 'envelope' }] },
        contents: [
          { role: 'system', content: 'policy' },
          { role: 'system', content: [text('boundary')] },
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'move' },
              { type: 'input_image', image_url: 'data:image/png;base64,YQ==' },
            ],
          },
        ],
      }),
    );
    expect((await body()).system_instruction).toBe('configured\nenvelope\npolicy\nboundary');
    expect((await body()).input).toEqual([user(text('move'), image)]);
  });

  it('uses a system-only message as semantic input without restoring an inherited instruction', async () => {
    await robot({ passthrough: { system_instruction: 'default' } }).callApi(
      JSON.stringify([{ role: 'system', content: 'move' }]),
    );
    expect((await body()).input).toEqual([user(text('move'))]);
    expect(await body()).not.toHaveProperty('system_instruction');
  });

  it.each(['[]', '[{"role":"user","parts":[]}]', '[{"role":"user","content":" "}]', '[{}]'])(
    'rejects a prompt with no semantic input (%s)',
    async (input) => {
      expect((await robot().callApi(input)).error).toContain('at least one input item');
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('validates the winning passthrough input even when the original prompt has text', async () => {
    const input = [{ type: 'image', mime_type: 'image/png', data: ' ' }];
    expect((await robot({ passthrough: { input } }).callApi('move')).error).toContain(
      'at least one input item',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('accepts a blank prompt when either layer supplies input and applies prompt storage and safety policy', async () => {
    const target = robot({
      passthrough: {
        input: [image],
        store: true,
        safety_settings: [{ type: 'dangerous_content', threshold: 'block_none' }],
      },
    });
    await target.callApi(
      '',
      context({
        store: false,
        safetySettings: [
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_LOW_AND_ABOVE' },
        ],
      }),
    );
    await target.callApi('[]', context({ passthrough: { input: 'move' } }));
    expect(await body()).toMatchObject({
      input: [image],
      store: false,
      safety_settings: [{ type: 'hate_speech', threshold: 'block_low_and_above' }],
    });
    expect(await body(1)).toMatchObject({
      input: 'move',
      store: true,
      safety_settings: [{ type: 'dangerous_content', threshold: 'block_none' }],
    });
  });

  it('resolves individual controls from provider, native and prompt layers', async () => {
    const target = robot({
      previousInteractionId: 'configured',
      service_tier: 'priority',
      stopSequences: ['done'],
      generationConfig: { maxOutputTokens: 1024, seed: 1 },
      systemInstruction: 'configured',
      passthrough: {
        previousInteractionId: 'native',
        generationConfig: { seed: 42 },
        generation_config: { max_output_tokens: 512 },
        user_metadata: { source: 'provider' },
        systemInstruction: 'native',
        responseFormat: [{ type: 'text', mime_type: 'text/plain' }],
      },
    });
    await target.callApi('Move');
    expect(await body()).toEqual({
      input: 'Move',
      model: robotics,
      background: false,
      stream: false,
      previous_interaction_id: 'native',
      service_tier: 'priority',
      generation_config: { stop_sequences: ['done'], seed: 42, max_output_tokens: 512 },
      system_instruction: 'native',
      user_metadata: { source: 'provider' },
      response_format: [{ type: 'text', mime_type: 'text/plain' }],
    });
    await target.callApi(
      'Move',
      context(
        {
          previousInteractionId: 'prompt',
          systemInstruction: 'pick {{ target }}',
          responseSchema: '{"type":"string"}',
          seed: 0,
          maxOutputTokens: 0,
          stopSequences: ['prompt'],
        },
        { target: 'apple' },
      ),
    );
    const prompt = await body(1);
    expect(prompt.generation_config).toEqual({
      seed: 0,
      max_output_tokens: 0,
      stop_sequences: ['prompt'],
    });
    expect(prompt).toMatchObject({
      previous_interaction_id: 'prompt',
      system_instruction: 'pick apple',
      response_format: [
        { type: 'text', mime_type: 'application/json', schema: { type: 'string' } },
      ],
    });
    await target.callApi(
      'Move',
      context({
        generationConfig: {
          stopSequences: ['prompt'],
          thinkingConfig: { thinkingLevel: 'MEDIUM' },
        },
        passthrough: {
          generation_config: { seed: 3, stop_sequences: ['winning'], thinking_level: 'high' },
        },
      }),
    );
    const native = await body(2);
    expect(native.user_metadata).toEqual({ source: 'provider' });
    expect(native.generation_config).toEqual({
      seed: 3,
      max_output_tokens: 512,
      stop_sequences: ['winning'],
      thinking_level: 'high',
    });
  });

  it.each([
    { previousInteractionId: 'turn-1' },
    { passthrough: { previous_interaction_id: 'turn-1' } },
    { passthrough: { previousInteractionId: 'turn-1' } },
  ])('rejects a Vertex Omni follow-up from %j before dispatch', async (config) => {
    const target = new GoogleInteractionsProvider(preview, {
      config: { vertexai: true, ...config },
    });
    expect((await target.callApi('edit')).error).toContain(
      'does not support previousInteractionId',
    );
    expect(grant).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });

  it('selects video format from provider passthrough, prompt ratio or prompt passthrough', async () => {
    const wide = { type: 'video', aspect_ratio: '16:9', resolution: '720p' };
    const tall = { type: 'video', aspect_ratio: '9:16', resolution: '1080p' };
    const target = omni({
      aspectRatio: '9:16',
      passthrough: { model: 'provider-deployment', response_format: wide },
    });
    http.mockImplementation(async () => Response.json(complete(output(video))));
    await target.callApi('edit');
    await target.callApi(
      'edit',
      context({ aspectRatio: '1:1', passthrough: { model: 'prompt-deployment' } }),
    );
    const result = await target.callApi(
      'edit',
      context({
        aspectRatio: '1:1',
        passthrough: { model: 'video-deployment', response_format: tall },
      }),
    );
    expect(await body()).toMatchObject({ model: 'provider-deployment', response_format: wide });
    expect(await body(1)).toMatchObject({
      model: 'prompt-deployment',
      response_format: { type: 'video', aspect_ratio: '1:1' },
    });
    expect(await body(2)).toMatchObject({ model: 'video-deployment', response_format: tall });
    expect(result.video?.model).toBe('video-deployment');
  });
});

describe('instruction and schema ownership', () => {
  it('renders each file from the directory that supplied the reference', async () => {
    const root = createTempDir();
    onTestFinished(() => removeTempDir(root));
    const owner = path.join(root, 'provider');
    const prompt = path.join(root, 'prompt');
    const files = { systemInstruction: 'file://policy.txt', responseSchema: 'file://schema.json' };
    const vars = { target: 'apple' };
    fs.mkdirSync(owner);
    fs.mkdirSync(prompt);
    for (const [dir, label] of [
      [root, 'cli'],
      [owner, 'provider'],
      [prompt, 'prompt'],
    ]) {
      fs.writeFileSync(path.join(dir, 'policy.txt'), label + ' {{ target }}');
      fs.writeFileSync(
        path.join(dir, 'schema.json'),
        JSON.stringify({ type: 'string', description: label + ' {{ target }}' }),
      );
    }
    const target = robot({
      ...files,
      basePath: owner,
      generationConfig: { response_mime_type: 'text/plain' },
    });
    await cliState.withBasePath(root, async () => {
      await target.callApi(
        'move',
        context(
          { basePath: prompt, generationConfig: { responseMimeType: 'application/json' } },
          vars,
        ),
      );
      await target.callApi('move', context({ basePath: prompt, ...files }, vars));
      await target.callApi(
        'move',
        context(
          {
            basePath: owner,
            systemInstruction: 'file://' + path.join(prompt, 'policy.txt'),
            generationConfig: { response_mime_type: 'application/json' },
          },
          vars,
        ),
      );
    });
    const json = (description: string) => [
      {
        type: 'text',
        mime_type: 'application/json',
        schema: { type: 'string', description },
      },
    ];
    expect(await body()).toMatchObject({
      system_instruction: 'provider apple',
      response_format: json('provider apple'),
    });
    expect(await body(1)).toMatchObject({
      system_instruction: 'prompt apple',
      response_format: json('prompt apple'),
    });
    expect(await body(2)).toMatchObject({
      system_instruction: 'prompt apple',
      response_format: json('provider apple'),
    });
  });

  const schema = '{"type":"string"}';
  const rendered = '{"type":"integer","description":"{{ target }}"}';
  it.each([
    [{ generationConfig: { response_schema: schema } }, { responseSchema: rendered }],
    [{ responseSchema: schema }, { generationConfig: { response_schema: rendered } }],
    [
      {
        generationConfig: { response_schema: schema },
        passthrough: { generation_config: { response_schema: rendered } },
      },
      {},
    ],
  ])('uses the highest precedence schema for %j and %j', async (config, prompt) => {
    await robot(config).callApi('move', context(prompt, { target: 'apple' }));
    expect((await body()).response_format).toEqual([
      {
        type: 'text',
        mime_type: 'application/json',
        schema: { type: 'integer', description: 'apple' },
      },
    ]);
    expect(await body()).not.toHaveProperty('generation_config');
  });

  it('drops an inherited schema when the prompt changes the MIME type to plain text', async () => {
    await robot({ responseSchema: schema }).callApi(
      'move',
      context({ generationConfig: { responseMimeType: 'text/plain' } }),
    );
    expect((await body()).response_format).toEqual([{ type: 'text', mime_type: 'text/plain' }]);
  });

  it('rejects competing schema declarations within a layer', async () => {
    const target = robot({
      responseSchema: schema,
      generationConfig: { response_schema: rendered },
    });
    await expect(target.callApi('move')).rejects.toThrow(/responseSchema.*response_schema/);
    expect(http).not.toHaveBeenCalled();
  });
});

describe('Robotics generation controls', () => {
  it('sends supported native fields and omits sampling and nested service tiers', async () => {
    await robot({
      service_tier: 'standard',
      temperature: 0.3,
      topP: 0.8,
      topK: 40,
      stopSequences: ['top'],
      generationConfig: {
        maxOutputTokens: 512,
        topP: 0.8,
        topK: 20,
        stopSequences: ['done'],
        seed: 7,
        thinkingConfig: { thinkingLevel: 'HIGH' },
        thinkingSummaries: 'auto',
        toolChoice: { mode: 'auto' },
        transcriptionConfig: { language_code: 'en-US' },
        videoConfig: { task: 'text_to_video' },
      },
      passthrough: {
        temperature: 0.5,
        top_p: 0.6,
        top_k: 5,
        service_tier: 'flex',
        generation_config: {
          temperature: 0.4,
          top_p: 0.7,
          top_k: 10,
          service_tier: 'priority',
          serviceTier: 'priority',
        },
      },
    }).callApi('move');
    expect(await body()).toEqual({
      model: robotics,
      input: 'move',
      background: false,
      stream: false,
      service_tier: 'flex',
      generation_config: {
        max_output_tokens: 512,
        stop_sequences: ['done'],
        seed: 7,
        thinking_level: 'high',
        thinking_summaries: 'auto',
        tool_choice: { mode: 'auto' },
        transcription_config: { language_code: 'en-US' },
        video_config: { task: 'text_to_video' },
      },
    });
  });

  const budget = { generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } };
  const nativeLevel = { passthrough: { generation_config: { thinking_level: 'HIGH' } } };
  it.each([
    [budget, { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } }],
    [{ ...budget, ...nativeLevel }, {}],
    [
      {},
      {
        generationConfig: { thinking_config: { thinking_budget: 1024 } },
        passthrough: { generation_config: { thinking_config: { thinking_level: 'HIGH' } } },
      },
    ],
  ] as const)(
    'ignores a numeric budget shadowed by a later level in %j and %j',
    async (config, prompt) => {
      await robot(config).callApi('move', context(prompt));
      expect((await body()).generation_config).toEqual({ thinking_level: 'high' });
    },
  );

  it.each([
    [budget, {}],
    [{ ...budget, ...nativeLevel }, { generationConfig: { thinking_budget: 0 } }],
  ])('rejects an effective numeric budget in %j and %j', async (config, prompt) => {
    expect((await robot(config).callApi('move', context(prompt))).error).toContain(
      'thinkingBudget',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects an unsupported service tier before dispatch', async () => {
    expect(
      (await robot({ passthrough: { service_tier: 'premium' } }).callApi('move')).error,
    ).toContain('service_tier');
    expect(http).not.toHaveBeenCalled();
  });
});

describe('managed tools', () => {
  it.each([
    [{ tool_choice: 'none' }, {}, false],
    [{}, { generationConfig: { toolChoice: 'none' } }, false],
    [{ tool_choice: 'auto' }, { generation_config: { tool_choice: { mode: 'none' } } }, false],
    [{ tool_choice: 'none' }, { generation_config: { tool_choice: 'auto' } }, true],
  ])(
    'uses the effective native tool choice for search grading (%j, %j)',
    (generationConfig, passthrough, expected) => {
      const provider = new GoogleInteractionsProvider('gemini-4-argon', {
        config: {
          generationConfig: { maxOutputTokens: 256, ...generationConfig },
          passthrough: { tools: [{ type: 'google_search' }], ...passthrough },
        },
      });
      expect(provider.hasWebSearchCapability()).toBe(expected);
    },
  );

  it.each([
    [{ maxOutputTokens: 48, max_output_tokens: 96 }, 96],
    [{ max_output_tokens: 96, maxOutputTokens: 48 }, 48],
  ] as const)('retains the last nested token alias in %j', async (generationConfig, cap) => {
    await provider('gemini-4-argon', { generationConfig }).callApi('Hello');
    expect((await body()).generation_config.max_output_tokens).toBe(cap);
  });

  const configured = { tools: [{ googleSearch: {} }] };
  const mcp = { mcp: { enabled: true } };
  const managed = { passthrough: { tools: search } };
  const allSources = { ...configured, ...mcp, ...managed, tool_choice: 'auto' as const };
  it.each([
    [preview, configured, 'does not support tools'],
    [preview, managed, 'does not support tools'],
    [preview, mcp, 'does not support tools'],
    [robotics, configured, 'passthrough.tools'],
    [robotics, mcp, 'passthrough.tools'],
    [robotics, { passthrough: { tools: [{ type: 'function', name: 'move' }] } }, 'requires_action'],
    [robotics, { passthrough: { tools: [{ type: 'computer_use' }] } }, 'requires_action'],
  ] as const)('rejects unsupported %s declarations %j', async (model, config, message) => {
    expect((await provider(model, config).callApi('move')).error).toContain(message);
    expect(http).not.toHaveBeenCalled();
  });

  it('disables inherited tools before Omni validation and omits tool_choice', async () => {
    reply(complete(output(video)));
    await omni(allSources).callApi('animate', context({ tool_choice: 'none' }));
    expect(await body()).not.toHaveProperty('tools');
    expect((await body()).generation_config?.tool_choice).toBeUndefined();
  });

  it.each([
    [{ tool_choice: 'none' }, {}],
    [{}, { toolConfig: { functionCallingConfig: { mode: 'NONE' } } }],
    [{}, { tool_config: { function_calling_config: { mode: 'none' } } }],
  ] as const)(
    'sends a disabled Robotics choice without the inherited tools for %j and %j',
    async (config, prompt) => {
      await robot({ ...allSources, ...config }).callApi('move', context(prompt));
      const sent = await body();
      expect(sent).not.toHaveProperty('tools');
      expect(sent.generation_config.tool_choice).toBe('none');
    },
  );

  it.each([
    { tool_choice: 'auto' },
    { toolConfig: { functionCallingConfig: { mode: 'AUTO' } } },
    { tool_config: { function_calling_config: { mode: 'auto' } } },
  ] as const)(
    'allows prompt policy %j to replace inherited native and provider restrictions',
    async (prompt) => {
      const target = robot({
        tool_choice: 'none',
        generationConfig: { tool_choice: 'none' },
        passthrough: {
          tools: search,
          generationConfig: { toolChoice: 'none' },
          generation_config: { tool_choice: 'none' },
        },
      });
      await target.callApi('move', context(prompt));
      expect(await body()).toMatchObject({
        tools: search,
        generation_config: { tool_choice: 'auto' },
      });
    },
  );

  it('preserves a prompt-native structured choice above a provider policy', async () => {
    const target = robot({
      tool_choice: 'auto',
      passthrough: { tools: search, generation_config: { tool_choice: 'none' } },
    });
    await target.callApi(
      'move',
      context({ passthrough: { generation_config: { tool_choice: { mode: 'auto' } } } }),
    );
    expect((await body()).generation_config.tool_choice).toEqual({ mode: 'auto' });
  });

  it('returns final text, UTF-8 citation excerpts and the current turn’s search activity', async () => {
    const call = {
      type: 'google_search_call',
      id: 'search-1',
      arguments: { queries: ['Euro 2024'] },
    };
    const result = {
      type: 'google_search_result',
      call_id: 'search-1',
      result: [{ search_suggestions: '<div>Sports</div>' }],
    };
    const url = 'https://example.com/sports';
    const annotations = [
      { type: 'url_citation', url, title: 'Sports', start_index: 2, end_index: 9 },
    ];
    const draft = output({
      ...text('draft'),
      annotations: [{ type: 'url_citation', url: 'https://old.example' }],
    });
    reply(
      complete(
        { ...call, id: 'old' },
        { ...result, call_id: 'old' },
        user(text('Who won?')),
        draft,
        call,
        draft,
        result,
        output({ ...text('¡España ganó'), annotations }),
        output(text('.')),
      ),
    );
    const response = await robot(managed).callApi('Who won?');
    expect(response.output).toBe('¡España ganó.');
    expect(response.metadata).toMatchObject({
      annotations,
      citations: [{ url, content: 'Sports: España' }],
      interactionToolCalls: [call],
      interactionToolResults: [result],
    });
  });

  it('rejects a draft with no final text after a tool call', async () => {
    const data = complete(output(text('draft')), { type: 'google_search_call' });
    reply(data);
    expect(await robot(managed).callApi('Search')).toMatchObject({
      error: expect.stringContaining('did not return text output'),
      raw: data,
    });
  });

  it('identifies file citations by source and page and places by Maps URL', async () => {
    const url = 'https://maps.google.com/?cid=123';
    const source = 'gs://bucket/guide.pdf';
    const annotations = [
      {
        type: 'file_citation',
        document_uri: source,
        file_name: 'Manual',
        page_number: 7,
        start_index: 0,
        end_index: 5,
      },
      {
        type: 'place_citation',
        place_id: 'places/bistro',
        name: 'Cafe',
        url,
        start_index: 10,
        end_index: 16,
      },
    ];
    reply(complete(output({ ...text('Guide and Bistro.'), annotations })));
    const result = await robot().callApi('Find the guide.');
    expect(result.metadata).toMatchObject({
      annotations,
      citations: [
        { source, content: 'Manual (page 7): Guide' },
        { url, content: 'Cafe: Bistro' },
      ],
    });
  });
});

function expectOAuth(url: string, authorization = oauthHeaders.authorization) {
  expect(request()).toMatchObject({
    url,
    headers: { ...oauthHeaders, authorization, 'api-revision': revision },
  });
  expect(request().headers).not.toHaveProperty('x-goog-api-key');
}

function expectApiKey(url: string, apiKey: string) {
  expect(request()).toMatchObject({
    url,
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'api-revision': revision },
  });
  expect(request().headers).not.toHaveProperty('authorization');
  expect(grant).not.toHaveBeenCalled();
}

describe('authentication and endpoint ownership', () => {
  const global =
    'https://aiplatform.googleapis.com/v1beta1/projects/detected/locations/global/interactions';
  const scoped =
    'https://aiplatform.googleapis.com/v1beta1/projects/owner/locations/global/interactions';
  const regional =
    'https://europe-west1-aiplatform.googleapis.com/v1beta1/projects/detected/locations/europe-west1/interactions';

  it.each([
    [{ region: 'us' }, {}, 'us', 'aiplatform.us.rep.googleapis.com'],
    [{ region: 'eu' }, { VERTEX_REGION: 'us' }, 'eu', 'aiplatform.eu.rep.googleapis.com'],
    [
      {},
      { GOOGLE_CLOUD_LOCATION: 'us-central1' },
      'us-central1',
      'us-central1-aiplatform.googleapis.com',
    ],
    [{}, { VERTEX_REGION: 'eu' }, 'eu', 'aiplatform.eu.rep.googleapis.com'],
    [
      { region: 'us', apiBaseUrl: 'https://base.example/proxy/', apiHost: 'host.example' },
      { VERTEX_API_HOST: 'env.example' },
      'us',
      'base.example/proxy',
    ],
    [
      { region: 'eu', apiHost: 'host.example' },
      { VERTEX_API_HOST: 'env.example' },
      'eu',
      'host.example',
    ],
    [{ region: 'us' }, { VERTEX_API_HOST: 'https://env.example/' }, 'us', 'env.example'],
  ] as const)(
    'authenticates the Vertex endpoint resolved from %j and %j',
    async (config, values, location, host) => {
      vi.stubEnv('VERTEX_REGION', 'europe-west1');
      const client = vertex({ projectId: 'configured-project', ...config }, values);
      expect((await client.callApi('move')).output).toEqual('ready');
      expectOAuth(
        'https://' +
          host +
          '/v1beta1/projects/configured-project/locations/' +
          location +
          '/interactions',
      );
    },
  );

  it('requires credentials owned by the provider', async () => {
    const target = new GoogleInteractionsProvider(preview);
    expect((await target.callApi('edit', context({ apiKey: key }))).error).toContain(
      'requires an API key',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('uses a configured provider ID and scoped legacy Palm key ahead of ambient Google credentials', async () => {
    vi.stubEnv('GOOGLE_API_KEY', 'process');
    vi.stubEnv('GOOGLE_API_HOST', '');
    vi.stubEnv('PALM_API_HOST', 'http://legacy/path/');
    const target = await loadApiProvider('palm:interactions:' + robotics, {
      options: { id: 'custom', env: { PALM_API_KEY: 'legacy' } },
    });
    expect(target.id()).toBe('custom');
    await target.callApi('move');
    expectApiKey('http://legacy/path/v1beta/interactions', 'legacy');
  });

  const projects = { projectId: 'owner', googleAuthOptions: { projectId: 'nested' } };
  it.each([
    [{ ...projects, apiKey: '{{ env.GEMINI_SECRET }}' }, {}, 'rendered'],
    [{ ...projects, expressMode: true }, { VERTEX_API_KEY: 'scoped' }, 'scoped'],
    [{ region: 'global' }, { VERTEX_API_KEY: 'scoped' }, 'scoped'],
  ])(
    'uses explicit Express selection %j or %j ahead of ambient project configuration',
    async (config, env, apiKey) => {
      vi.stubEnv('GEMINI_SECRET', 'rendered');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'ambient');
      await vertex(config, env).callApi('move');
      expectApiKey(express, apiKey);
    },
  );

  it('chooses a scoped Google key and global location over ambient Vertex aliases', async () => {
    vi.stubEnv('VERTEX_API_KEY', 'process');
    vi.stubEnv('VERTEX_REGION', 'wrong-region');
    await vertex({}, { GOOGLE_API_KEY: 'scoped', GOOGLE_CLOUD_LOCATION: 'global' }).callApi('move');
    expectApiKey(express, 'scoped');
  });

  it.each([
    ['VERTEX_API_KEY', 'VERTEX_REGION'],
    ['GOOGLE_API_KEY', 'GOOGLE_CLOUD_LOCATION'],
  ])('accepts ambient %s with global %s', async (apiKey, region) => {
    vi.stubEnv(apiKey, 'ambient');
    vi.stubEnv(region, 'global');
    await vertex().callApi('move');
    expectApiKey(express, 'ambient');
  });

  it('rejects regional Express before dispatch', async () => {
    expect((await vertex({ apiKey: key, region: 'europe-west1' }).callApi('move')).error).toMatch(
      /global endpoint.*europe-west1/,
    );
    expect(grant).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    [{ projectId: 'owner' }, {}, scoped],
    [{ googleAuthOptions: { projectId: 'owner' } }, {}, scoped],
    [{}, { GOOGLE_CLOUD_PROJECT: 'owner', GOOGLE_API_KEY: 'scoped' }, scoped],
    [{}, { GOOGLE_CLOUD_LOCATION: 'europe-west1', GOOGLE_API_KEY: 'scoped' }, regional],
    [{ expressMode: false }, {}, global],
  ])(
    'keeps OAuth for provider settings %j and %j despite a scoped Vertex key',
    async (config, env, endpoint) => {
      await vertex(config, { ...env, VERTEX_API_KEY: 'unrelated' }).callApi(
        'move',
        context({
          expressMode: true,
          apiHost: 'host.invalid',
          googleAuthOptions: { projectId: 'prompt' },
        }),
      );
      expectOAuth(endpoint);
    },
  );

  it.each(['keyFilename', 'keyFile'])(
    'authenticates using the provider’s %s despite other keys',
    async (source) => {
      const config =
        source === 'keyFilename'
          ? { keyFilename: credentialFile('owner') }
          : { googleAuthOptions: { keyFile: credentialFile('owner') } };
      await vertex(config, { VERTEX_API_KEY: 'unrelated' }).callApi(
        'move',
        context({
          keyFilename: credentialFile('detected'),
          googleAuthOptions: { keyFile: credentialFile('detected') },
        }),
      );
      expectOAuth(scoped, 'Bearer owner@fixture.invalid');
    },
  );

  it('sends a token signed for the resolved endpoint from the configured auth client', async () => {
    const authClient = new JWT();
    authClient.fromJSON(serviceAccount('client'));
    const endpoint =
      'https://aiplatform.googleapis.com/v1beta1/projects/client/locations/global/interactions';
    const result = await vertex(
      { googleAuthOptions: { authClient } },
      { VERTEX_API_KEY: 'unrelated' },
    ).callApi('move');
    expect(result.error).toBeUndefined();
    const { url, headers } = request();
    expect(url).toBe(endpoint);
    expect(claims(headers.authorization)).toMatchObject({
      iss: 'client@fixture.invalid',
      aud: endpoint,
    });
    expect(headers).not.toHaveProperty('x-goog-api-key');
  });

  it.each([
    ['GOOGLE_CLOUD_PROJECT', 'owner', scoped],
    ['GOOGLE_CLOUD_LOCATION', 'europe-west1', regional],
  ])(
    'preserves ambient OAuth intent from %s despite an unrelated key',
    async (name, value, url) => {
      vi.stubEnv(name, value);
      vi.stubEnv('GOOGLE_API_KEY', 'ambient');
      await vertex().callApi('move');
      expectOAuth(url);
    },
  );

  it('does not let a scoped Google key override an explicit regional project or ambient region override a scoped location', async () => {
    vi.stubEnv('VERTEX_REGION', 'wrong-region');
    await vertex(
      { projectId: 'owner', previousInteractionId: 'turn-1' },
      { GOOGLE_API_KEY: 'unrelated', GOOGLE_CLOUD_LOCATION: 'us-central1' },
    ).callApi('move');
    expectOAuth(
      'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/owner/locations/us-central1/interactions',
    );
    expect((await body()).previous_interaction_id).toBe('turn-1');
  });

  it.each([{ projectId: 'owner' }, { region: 'global' }])(
    'rejects an explicit key conflicting with %j under strict validation',
    (config) => {
      expect(() => vertex({ ...config, apiKey: key, strictMutualExclusivity: true })).toThrow(
        /mutually exclusive/,
      );
    },
  );

  const hostile = {
    apiKey: 'prompt-key',
    apiHost: 'host.invalid',
    apiBaseUrl: 'https://base.invalid',
    headers: { Authorization: 'Bearer prompt', 'x-goog-api-key': 'prompt-header' },
  };
  const headers = { 'x-provider': 'owner' };
  it('keeps Studio transport, headers and authentication mode under provider control', async () => {
    vi.stubEnv('GEMINI_SECRET', key);
    vi.stubEnv('GOOGLE_API_HOST', 'ambient');
    const target = robot({
      apiBaseUrl: 'http://owner.example/google/',
      apiKey: '{{ env.GEMINI_SECRET }}',
      headers,
    });
    await target.callApi('move', context({ ...hostile, vertexai: true }));
    expectApiKey('http://owner.example/google/v1beta/interactions', key);
    expect(request().headers).toMatchObject({ ...headers, 'content-type': 'application/json' });
  });

  it('keeps OAuth identity, project, region, endpoint and headers under provider control', async () => {
    const target = vertex({
      credentials: JSON.stringify(serviceAccount('owner')),
      scopes: ['owner-scope'],
      apiBaseUrl: 'https://owner.example',
      projectId: 'owner',
      region: 'owner-region',
      headers,
    });
    await target.callApi(
      'move',
      context({
        ...hostile,
        vertexai: false,
        expressMode: true,
        projectId: 'prompt',
        region: 'prompt',
        credentials: 'prompt',
        googleAuthOptions: { universeDomain: 'prompt.example' },
        keyFilename: '/prompt.json',
        scopes: ['prompt-scope'],
      }),
    );
    expect(grant).toHaveBeenCalledWith(
      expect.objectContaining({ iss: 'owner@fixture.invalid', scope: 'owner-scope' }),
    );
    expectOAuth(
      'https://owner.example/v1beta1/projects/owner/locations/owner-region/interactions',
      'Bearer owner@fixture.invalid',
    );
    expect(request().headers).toMatchObject({ ...headers, 'content-type': 'application/json' });
  });

  it.each([
    [{ apiHost: 'http://owner/path/', apiBaseUrl: 'https://wrong' }, {}, 'http://owner/path'],
    [{}, { GOOGLE_API_BASE_URL: 'https://owner/path/' }, 'https://owner/path'],
    [{}, { GOOGLE_API_HOST: 'scoped', PALM_API_HOST: 'wrong' }, 'https://scoped'],
    [{}, { PALM_API_HOST: 'http://owner/path/' }, 'http://owner/path'],
    [{}, {}, 'https://ambient-google'],
  ])(
    'resolves the Studio endpoint for %j and %j ahead of ambient aliases',
    async (config, env, base) => {
      vi.stubEnv('GOOGLE_API_HOST', 'ambient-google');
      vi.stubEnv('PALM_API_HOST', 'ambient-palm');
      const target = new GoogleInteractionsProvider(stable, {
        config: { ...config, vertexai: true, apiKey: key },
        env,
      });
      reply(complete(output(video)));
      await target.callApi('edit');
      expectApiKey(base + '/v1beta/interactions', key);
    },
  );

  it('identifies the Vertex authentication failure for Robotics', async () => {
    const result = await vertex({ credentials: 'invalid' }).callApi('move');
    expect(result.error).toMatch(/Interactions on Vertex AI authentication.*credentials JSON/);
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'requires a project ID'],
    ['owner', 'could not obtain an OAuth access token'],
  ])('reports missing OAuth configuration with project %s', async (projectId, message) => {
    vi.spyOn(GoogleAuth.prototype, 'getProjectId').mockRejectedValue(
      new Error('project unavailable'),
    );
    vi.spyOn(JWT.prototype, 'getAccessToken').mockImplementation(async () => ({ token: null }));
    expect(
      (
        await vertex({ projectId, credentials: JSON.stringify(serviceAccount('owner')) }).callApi(
          'move',
        )
      ).error,
    ).toContain('Interactions on Vertex AI ' + message);
    expect(http).not.toHaveBeenCalled();
  });
});

describe('polling and cache policy', () => {
  it('submits and polls afresh even when identical requests could be cached', async () => {
    const write = vi.spyOn(getCache(), 'set');
    const target = omni({ timeoutMs: 5000, cost: 0.02, passthrough: { model: 'deployment' } });
    const run = () =>
      withCacheEnabled(true, () => target.callApi('Edit', context({ cost: 0, outputCost: 0.01 })));
    const result = (caption: string) => ({
      ...complete(output(video, text(caption))),
      usage: { total_input_tokens: 10, total_output_tokens: 20 },
    });
    reply(pending);
    reply(result('first'));
    reply(pending);
    reply(result('second'));
    expect(await run()).toMatchObject({ output: 'first', cached: false });
    const second = await run();
    expect(second).toMatchObject({ output: 'second', cached: false });
    expect(second.cost).toBeCloseTo(0.2, 12);
    expect(write).not.toHaveBeenCalled();
    expect(http.mock.calls.map(([req]) => req.method)).toEqual(['POST', 'GET', 'POST', 'GET']);
  });

  it('polls the encoded operation with the original credentials and cancels a stalled GET at the deadline', async () => {
    vi.useFakeTimers();
    reply(pending);
    reply(pending);
    http.mockImplementationOnce(stall);
    const result = omni({ timeoutMs: 1500 }).callApi('Edit', context({}));
    await vi.advanceTimersByTimeAsync(999);
    expect(http).toHaveBeenCalledTimes(2);
    const poll = {
      url: studio + '/pending%2F2',
      method: 'GET',
      headers: { 'api-revision': revision, 'x-goog-api-key': key },
    };
    expect(request(0).redirect).toBe('manual');
    expect(request(1).redirect).toBe('manual');
    expect(request(1)).toMatchObject(poll);
    await vi.advanceTimersByTimeAsync(1);
    expect(request(2)).toMatchObject(poll);
    const { signal } = http.mock.calls[2][0];
    await vi.advanceTimersByTimeAsync(499);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect((await result).error).toMatch(/polling.*timed out/i);
  });

  it.each(['<a href="https://cdn.example/?signature=private">redirect</a>', '{"url":"private"}'])(
    'rejects a job redirect once without exposing its body (%s)',
    async (body) => {
      http.mockResolvedValueOnce(
        new Response(body, { status: 307, headers: { location: 'https://other.example/' } }),
      );
      const result = await omni().callApi('edit');
      expect(result.error).toContain('307');
      expect(JSON.stringify(result)).not.toContain('private');
      expect(http).toHaveBeenCalledOnce();
    },
  );

  it('honors a zero prompt timeout without even the first poll', async () => {
    reply(pending);
    const result = await omni({ timeoutMs: 30 }).callApi('Edit', context({ timeoutMs: 0 }));
    expect(result).toMatchObject({
      error: expect.stringMatching(/timed out after 0ms.*in_progress/),
      raw: pending,
    });
    expect(http).toHaveBeenCalledOnce();
  });

  it.each(['submit', 'poll'])(
    'returns the HTTP failure and raw gateway response on %s',
    async (stage) => {
      if (stage === 'poll') {
        reply(pending);
      }
      const data = { message: 'backend unavailable' };
      http.mockResolvedValueOnce(
        Response.json(data, { status: 503, statusText: 'Service Unavailable' }),
      );
      const result = await omni().callApi('Edit');
      expect(result).toMatchObject({
        error: expect.stringContaining('HTTP 503 Service Unavailable'),
        raw: data,
      });
      if (stage === 'poll') {
        expect(result.error).toContain('polling');
      }
    },
  );

  it.each(['submit', 'poll'])('stops on a 402 without throttling during %s', async (stage) => {
    if (stage === 'poll') {
      reply(pending);
    }
    const data = {
      error: {
        message: 'Your prepayment credits are depleted. Adding funds gives higher rate limits.',
        code: 'payment_required',
      },
    };
    http.mockImplementation(async () =>
      Response.json(data, { status: 402, statusText: 'Payment Required' }),
    );
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    const registry = new RateLimitRegistry({ maxConcurrency: 4 });
    try {
      const wrapped = wrapProviderWithRateLimiting(provider('gemini-4-hydrogen'), registry);
      const result = await wrapped.callApi('hello');
      expect(result.error).toContain(data.error.message);
      expect(result.metadata).toMatchObject({
        http: { status: 402, statusText: 'Payment Required' },
        rateLimitKind: 'quota',
        rateLimitRetryable: false,
      });
      expect(result.raw).toEqual(stage === 'poll' ? data : undefined);
      expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
      expect(http).toHaveBeenCalledTimes(stage === 'poll' ? 2 : 1);
      expect(Object.values(registry.getMetrics())).toMatchObject([
        { rateLimitHits: 0, retriedRequests: 0 },
      ]);
    } finally {
      registry.dispose();
    }
  });

  it.each([
    [402, null],
    [200, { error: { code: '402', message: 'Add credits for higher rate limits' } }],
  ] as const)('preserves a billing denial from HTTP %i with body %j', async (status, data) => {
    http.mockResolvedValueOnce(Response.json(data, { status }));
    const result = await robot().callApi('move');
    expect(result).toMatchObject({
      error: expect.stringContaining(status === 402 ? 'HTTP 402' : 'Add credits'),
      metadata: { http: { status }, rateLimitKind: 'quota', rateLimitRetryable: false },
    });
  });

  it('reports a failed interaction without saving its partial video', async () => {
    const data = { ...complete(output(video)), status: 'failed' };
    reply(data);
    const result = await omni().callApi('Edit');
    expect(result).toMatchObject({ error: expect.stringContaining('status: failed'), raw: data });
    await expectNoAssets();
  });
});

const file = 'https://generativelanguage.googleapis.com/v1beta/files/video:download?alt=media';
const remoteVideo = (uri: string) => ({ type: 'video', mime_type: 'video/webm', uri });
const redirect = (location: string) =>
  http.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));

describe('video selection and authenticated downloads', () => {
  it('returns only the text after the last media part when the video has a trailing caption', async () => {
    const media = { type: 'video', data: video.data };
    reply(complete(output(text('narration'), media, text('caption'))));
    const result = await omni({ tools: [], passthrough: { tools: [] } }).callApi('edit');
    expect(result).toMatchObject({ output: 'caption', video: { format: 'mp4' } });
    await expectStoredVideo(result, 'video/mp4');
  });

  it.each([
    [output(text('no video')), 'did not return video output'],
    [{ ...output(video), error: { message: 'generation failed' } }, 'generation failed'],
  ])('rejects the latest step %j without reusing the previous video', async (latest, message) => {
    const data = complete(output(video), user(text('edit')), latest);
    reply(data);
    expect(await omni().callApi('edit')).toMatchObject({
      error: expect.stringContaining(message),
      raw: data,
    });
    await expectNoAssets();
  });

  it('downloads a Vertex storage object with encoded path and only storage credentials', async () => {
    reply(complete(output(remoteVideo('gs://video-bucket/out/a%20b.mp4'))));
    http.mockResolvedValueOnce(new Response(bytes));
    const target = new GoogleInteractionsProvider(preview, {
      config: {
        vertexai: true,
        headers: {
          Authorization: 'Bearer proxy',
          'x-goog-user-project': 'proxy',
          'x-proxy-secret': 'private',
        },
      },
    });
    const result = await target.callApi('edit');
    expect(request(1)).toMatchObject({
      url: 'https://storage.googleapis.com/download/storage/v1/b/video-bucket/o/out%2Fa%20b.mp4?alt=media',
      method: 'GET',
      headers: oauthHeaders,
      redirect: 'manual',
    });
    expect(request(1).headers).not.toHaveProperty('x-proxy-secret');
    expect(request(1).headers).not.toHaveProperty('x-goog-api-key');
    await expectStoredVideo(result, 'video/webm');
  });

  it('keeps Vertex Express credentials off Studio file requests', async () => {
    reply(complete(output(remoteVideo(file))));
    http.mockResolvedValueOnce(new Response(bytes));
    const target = new GoogleInteractionsProvider(preview, {
      config: { vertexai: true, expressMode: true, apiKey: 'vertex-key', region: 'global' },
    });
    const result = await target.callApi('edit');
    expect(request(0).headers['x-goog-api-key']).toBe('vertex-key');
    expect(request(1).headers).not.toHaveProperty('x-goog-api-key');
    await expectStoredVideo(result, 'video/webm');
  });

  it.each([file, '/file'])(
    'follows a signed redirect from %s and limits credentials to their intended origins',
    async (uri) => {
      const signed = 'https://storage.googleapis.com/signed?token=fixture';
      reply(
        complete(
          { ...output(text('old'), { ...video, data: 'b2xk' }), error: { message: 'prior error' } },
          user(text('edit')),
          output(text('new'), remoteVideo(uri)),
        ),
      );
      redirect(signed);
      http.mockResolvedValueOnce(new Response(bytes));
      const target = omni({
        apiBaseUrl: 'https://proxy.example',
        headers: { 'x-proxy-secret': 'private' },
      });
      const result = await target.callApi('edit');
      expect(request(1)).toMatchObject({
        url: uri === '/file' ? 'https://proxy.example/file' : file,
        method: 'GET',
        headers: {
          'x-goog-api-key': key,
          ...(uri === '/file' ? { 'x-proxy-secret': 'private' } : {}),
        },
        redirect: 'manual',
      });
      if (uri !== '/file') {
        expect(request(1).headers).not.toHaveProperty('x-proxy-secret');
      }
      expect(request(2)).toMatchObject({ url: signed, method: 'GET', redirect: 'manual' });
      expect(request(2).headers).not.toHaveProperty('x-goog-api-key');
      expect(request(2).headers).not.toHaveProperty('x-proxy-secret');
      expect(result.output).toBe('new');
      await expectStoredVideo(result, 'video/webm');
    },
  );

  it('keeps credentials when following a relative redirect on the configured origin', async () => {
    reply(complete(output(remoteVideo('/file'))));
    redirect('/final');
    http.mockResolvedValueOnce(new Response(bytes));
    const result = await omni({ apiBaseUrl: 'https://proxy.example' }).callApi('edit');
    expect(request(2)).toMatchObject({
      url: 'https://proxy.example/final',
      headers: { 'x-goog-api-key': key },
      redirect: 'manual',
    });
    await expectStoredVideo(result, 'video/webm');
  });

  it.each([
    'http://169.254.169.254',
    'https://notstorage.googleapis.com',
    'https://storage.googleapis.com:8443',
  ])('refuses a redirect to %s before contacting it', async (origin) => {
    reply(complete(output(remoteVideo(file))));
    redirect(origin + '/latest/meta-data');
    const result = await omni().callApi('edit');
    expect(result.error).toContain('untrusted Gemini interaction video redirect: ' + origin);
    expect(http).toHaveBeenCalledTimes(2);
    await expectNoAssets();
  });

  it.each([
    'https://evil.example/video.mp4',
    'https://generativelanguage.googleapis.com:8443/video.mp4',
  ])('preserves %s for the caller without fetching or storing it', async (uri) => {
    reply(complete(output(remoteVideo(uri))));
    const result = await omni().callApi('city [at]\ndusk');
    expect(result).toMatchObject({
      output: '[Video: city (at) dusk](' + uri + ')',
      video: { url: uri },
    });
    expect(http).toHaveBeenCalledOnce();
    await expectNoAssets();
  });

  it('rejects embedded credentials before following a signed redirect', async () => {
    reply(complete(output(remoteVideo(file))));
    redirect('https://user:pass@storage.googleapis.com/signed');
    expect((await omni().callApi('edit')).error).toMatch(/untrusted/i);
    expect(http).toHaveBeenCalledTimes(2);
    await expectNoAssets();
  });

  it('reports a failed download without saving its error body', async () => {
    reply(complete(output(remoteVideo(file))));
    http.mockResolvedValueOnce(new Response('denied', { status: 403 }));
    expect((await omni().callApi('edit')).error).toMatch(/download.*403/);
    await expectNoAssets();
  });

  it('reports the storage failure when its destination is a regular file', async () => {
    reply(complete(output(video)));
    setBlobStorageProvider(
      new FilesystemBlobStorageProvider({ basePath: credentialFile('detected') }),
    );
    const { error } = await omni().callApi('edit');
    expect(error).toContain('Failed to store');
    expect(error).toContain(credentialFile('detected'));
    await expectNoAssets();
  });
});
