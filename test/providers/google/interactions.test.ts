import fs from 'node:fs';
import path from 'node:path';
import os from 'os';

import { GoogleAuth, JWT } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as blobs from '../../../src/blobs';
import { setBlobStorageProvider } from '../../../src/blobs';
import { FilesystemBlobStorageProvider } from '../../../src/blobs/filesystemProvider';
import * as cache from '../../../src/cache';
import { getCache, withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import { GoogleInteractionsProvider } from '../../../src/providers/google/interactions';
import { mockProcessEnv } from '../../util/utils';
import {
  bytes,
  claims,
  expectNoAssets,
  expectStoredVideo,
  mockGoogleMedia,
  serviceAccount,
  stall,
  useVideoStore,
} from './mediaFixtures';

import type { EnvOverrides } from '../../../src/contracts/env';
import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const { http, grant, file: credentialFile, body, request, reply } = mockGoogleMedia();
useVideoStore();
const robotics = 'gemini-robotics-er-2-preview';
const preview = 'gemini-omni-flash-preview';
const stable = 'gemini-omni-1.1-flash';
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
});

describe('GoogleInteractionsProvider', () => {
  let restoreGoogleEnv: () => void;
  const mockFetchWithCache = vi.fn<typeof cache.fetchWithCache>();
  const mockStoreBlob = vi.fn<typeof blobs.storeBlob>();

  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) so per-test persistent setters like
    // mockFetchWithCache.mockResolvedValue cannot leak across randomized test order.
    vi.resetAllMocks();
    vi.spyOn(cache, 'fetchWithCache').mockImplementation(mockFetchWithCache);
    vi.spyOn(blobs, 'storeBlob').mockImplementation(mockStoreBlob);
    // Each auth test supplies its own keys and project, independent of the developer shell.
    restoreGoogleEnv = mockProcessEnv({
      VERTEX_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_API_BASE_URL: undefined,
      GOOGLE_GENERATIVE_AI_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      PALM_API_KEY: undefined,
      VERTEX_PROJECT_ID: undefined,
      GOOGLE_PROJECT_ID: undefined,
      GOOGLE_CLOUD_PROJECT: undefined,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
      GOOGLE_LOCATION: undefined,
    });
    // Keep endpoint resolution hermetic: developers with gcloud configured often have
    // these set, which would silently redirect the Vertex endpoint assertions.
    vi.stubEnv('VERTEX_REGION', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    vi.stubEnv('VERTEX_API_HOST', '');
    vi.stubEnv('GOOGLE_API_HOST', '');
    vi.stubEnv('PALM_API_HOST', '');
    // Shell credentials must not override fixtures or satisfy missing-key checks.
    vi.stubEnv('GOOGLE_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('PALM_API_KEY', '');
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    mockStoreBlob.mockResolvedValue({
      ref: { uri: 'blob://video/omni', hash: 'omni', mimeType: 'video/mp4', sizeBytes: 5 },
      deduplicated: false,
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    restoreGoogleEnv();
    vi.useRealTimers();
  });

  it('transcribes an uploaded audio file and retains word annotations and paid-tier usage', async () => {
    const input = [
      { type: 'file', file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/sample' },
    ];
    const annotations = [
      { type: 'word_info', text: 'Hello', speaker: 'spk_1', start_offset: '0.1s' },
    ];
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'transcript-1',
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello', annotations }] }],
        usage: { total_input_tokens: 100, total_output_tokens: 10 },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-3.5-transcribe', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          generation_config: { transcription_config: { language_codes: ['en-US'] } },
        },
      },
    });
    const response = await provider.callApi(JSON.stringify(input));
    const [url, request] = mockFetchWithCache.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(JSON.parse(request?.body as string)).toEqual({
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
    expect(response.cost).toBeCloseTo((100 * 2 + 10 * 12) / 1e6, 10);
  });

  it.each([undefined, {}, { total_output_tokens: 10 }])(
    'preserves a REST model resource override and leaves incomplete pricing unknown: %j',
    async (usage) => {
      mockFetchWithCache.mockResolvedValue({
        data: {
          status: 'completed',
          usage,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello' }] }],
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-omni-1.1-flash', {
        config: { apiKey: 'test-key', passthrough: { model: 'models/gemini-3.5-transcribe' } },
      });
      const result = await provider.callApi('[{"type":"file","file_uri":"files/sample"}]');
      expect(result.output).toBe('Hello');
      expect(result.cost).toBeUndefined();
      const body = JSON.parse(mockFetchWithCache.mock.calls[0][1]?.body as string);
      expect(body.model).toBe('models/gemini-3.5-transcribe');
      expect(body).not.toHaveProperty('response_format');
    },
  );

  it.each([
    [
      { passthrough: { model: 'models/gemini-3.5-transcribe-live' } },
      'Model "gemini-3.5-transcribe-live" requires the Gemini Live API. Use google:live:gemini-3.5-transcribe-live.',
    ],
    [{ vertexai: true }, 'For file transcription on Vertex AI, use vertex:gemini-3.5-transcribe.'],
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
      expect(mockFetchWithCache).not.toHaveBeenCalled();
    },
  );

  it.each(['gemini-omni-flash-preview', 'gemini-omni-1.1-flash'])(
    'routes %s through the Interactions API and prices video output tokens',
    async (modelName) => {
      mockFetchWithCache.mockResolvedValue({
        data: {
          id: 'interaction-1',
          status: 'completed',
          steps: [
            {
              type: 'model_output',
              content: [{ type: 'video', mime_type: 'video/mp4', data: 'b2xk' }],
            },
            {
              type: 'model_output',
              content: [{ type: 'video', mime_type: 'video/webm', data: 'dmlkZW8=' }],
            },
          ],
          usage: {
            total_input_tokens: 100,
            total_output_tokens: 600,
            total_reasoning_tokens: 20,
            total_tokens: 720,
            output_tokens_by_modality: [
              { modality: 'text', tokens: 100 },
              { modality: 'video', tokens: 500 },
            ],
          },
        },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider(modelName, {
        config: {
          apiKey: 'test-key',
          aspectRatio: '9:16',
          previousInteractionId: 'interaction-0',
          store: true,
          safetySettings: [
            { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_LOW_AND_ABOVE' },
            { category: 'HARM_CATEGORY_HARASSMENT', probability: 'BLOCK_MEDIUM_AND_ABOVE' },
          ],
          systemInstruction: 'This instruction is unsupported by Omni.',
          service_tier: 'priority',
          maxOutputTokens: 2_048,
          generationConfig: {
            maxOutputTokens: 2_048,
            thinking_level: 'low',
            video_config: { task: 'text_to_video' },
            temperature: 0.2,
            topP: 0.8,
            top_p: 0.8,
            stopSequences: ['stop'],
            stop_sequences: ['stop'],
            negative_prompt: 'do not include text',
            system_instruction: 'unsupported',
          } as any,
          passthrough: {
            generation_config: {
              seed: 42,
              temperature: 0.4,
              negative_prompt: 'unsupported passthrough prompt',
            },
            generationConfig: { temperature: 0.6 },
            system_instruction: { parts: [{ text: 'unsupported passthrough instruction' }] },
            temperature: 0.8,
            service_tier: 'priority',
            serviceTier: 'priority',
          },
        },
      });

      const result = await provider.callApi('A city at dusk', { evaluationId: 'eval-1' } as any);

      expect(mockFetchWithCache).toHaveBeenCalledWith(
        'https://generativelanguage.googleapis.com/v1beta/interactions',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Api-Revision': '2026-05-20',
            'x-goog-api-key': 'test-key',
          }),
          body: JSON.stringify({
            model: modelName,
            input: 'A city at dusk',
            response_format: { type: 'video', aspect_ratio: '9:16' },
            previous_interaction_id: 'interaction-0',
            store: true,
            safety_settings: [
              { type: 'hate_speech', threshold: 'block_low_and_above' },
              { type: 'harassment', threshold: 'block_medium_and_above' },
            ],
            generation_config: {
              max_output_tokens: 2_048,
              thinking_level: 'low',
              video_config: { task: 'text_to_video' },
              seed: 42,
            },
            service_tier: 'priority',
            background: false,
            stream: false,
          }),
        }),
        expect.any(Number),
        'json',
        true,
      );
      expect(mockFetchWithCache.mock.calls[0]?.[1]).not.toHaveProperty('_authHash');
      expect(mockStoreBlob).toHaveBeenCalledWith(
        Buffer.from('video'),
        'video/webm',
        expect.objectContaining({ evalId: 'eval-1', kind: 'video' }),
      );
      expect(result.video).toMatchObject({
        id: 'interaction-1',
        url: 'blob://video/omni',
        format: 'webm',
        model: modelName,
        aspectRatio: '9:16',
      });
      expect(result.tokenUsage).toEqual({
        prompt: 100,
        completion: 600,
        total: 720,
        cached: 0,
        numRequests: 1,
        completionDetails: { reasoning: 20 },
      });
      expect(result.cost).toBeCloseTo((100 * 1.5 + 120 * 9 + 500 * 17.5) / 1e6, 12);
    },
  );

  it.each(
    [
      { name: 'top-level stopSequences', config: { stopSequences: ['STOP'] } },
      {
        name: 'generationConfig aliases',
        config: { generationConfig: { stopSequences: ['STOP'], stop_sequences: ['STOP'] } },
      },
      {
        name: 'passthrough.generationConfig aliases',
        config: {
          passthrough: { generationConfig: { stopSequences: ['STOP'], stop_sequences: ['STOP'] } },
        },
      },
      {
        name: 'passthrough.generation_config aliases',
        config: {
          passthrough: { generation_config: { stopSequences: ['STOP'], stop_sequences: ['STOP'] } },
        },
      },
      {
        name: 'top-level passthrough aliases',
        config: { passthrough: { stopSequences: ['STOP'], stop_sequences: ['STOP'] } },
      },
    ].flatMap((source) => ['provider', 'prompt'].map((scope) => ({ ...source, scope }))),
  )('omits Omni stop sequences from $scope $name', async ({ config, scope }) => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'video', data: 'dmlkZW8=' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-1.1-flash', {
      config: {
        apiKey: 'test-key',
        seed: 42,
        ...(scope === 'provider' ? config : {}),
      },
    });

    const result = await provider.callApi(
      'A city at dusk',
      scope === 'prompt' ? ({ prompt: { config } } as any) : undefined,
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(result.error).toBeUndefined();
    expect(body.generation_config).toEqual({ seed: 42 });
    expect(body).not.toHaveProperty('stop_sequences');
    expect(body).not.toHaveProperty('stopSequences');
  });

  it('applies layered response_format precedence for Omni video requests', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const providerDefault = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        aspectRatio: '9:16',
        passthrough: {
          response_format: { type: 'video', aspect_ratio: '16:9', resolution: '720p' },
        },
      },
    });
    const promptConfig = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        aspectRatio: '9:16',
        passthrough: {
          response_format: { type: 'video', aspect_ratio: '9:16', resolution: '720p' },
        },
      },
    });
    const promptPassthrough = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        aspectRatio: '9:16',
        passthrough: {
          response_format: { type: 'video', aspect_ratio: '9:16', resolution: '720p' },
        },
      },
    });

    await providerDefault.callApi('A city at dusk');
    await promptConfig.callApi('A city at dusk', {
      prompt: { config: { aspectRatio: '16:9' } },
    } as any);
    await promptPassthrough.callApi('A city at dusk', {
      prompt: {
        config: {
          aspectRatio: '16:9',
          passthrough: {
            response_format: { type: 'video', aspect_ratio: '9:16', resolution: '1080p' },
          },
        },
      },
    } as any);

    const responseFormats = mockFetchWithCache.mock.calls.map(
      ([, request]) => JSON.parse((request as RequestInit).body as string).response_format,
    );
    expect.soft(responseFormats[0]).toEqual({
      type: 'video',
      aspect_ratio: '16:9',
      resolution: '720p',
    });
    expect.soft(responseFormats[1]).toEqual({ type: 'video', aspect_ratio: '16:9' });
    expect.soft(responseFormats[2]).toEqual({
      type: 'video',
      aspect_ratio: '9:16',
      resolution: '1080p',
    });
  });

  it('returns text for Robotics ER 2 without requesting video output', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'interaction-robotics-1',
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: '[{"point":[376,508],"label":"banana"}]' }],
          },
        ],
        usage: {
          total_input_tokens: 1_000,
          total_output_tokens: 500,
          total_tokens: 1_500,
        },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { tools: [{ type: 'google_search' }] },
      },
    });

    const result = await provider.callApi('Find the banana.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string)).toEqual({
      model: 'gemini-robotics-er-2-preview',
      input: 'Find the banana.',
      tools: [{ type: 'google_search' }],
      background: false,
      stream: false,
    });
    expect(result).toMatchObject({
      output: '[{"point":[376,508],"label":"banana"}]',
      tokenUsage: { prompt: 1_000, completion: 500, total: 1_500 },
      cost: 0.007,
      metadata: { interactionId: 'interaction-robotics-1', status: 'completed' },
    });
    expect(result.video).toBeUndefined();
  });

  it('normalizes standard multimodal input_text parts for Robotics ER 2', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: { apiKey: 'test-key' },
    });

    await provider.callApi(
      JSON.stringify([
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Locate the object in this image.' },
            { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
          ],
        },
      ]),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).input).toEqual([
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'Locate the object in this image.' },
          { type: 'image', mime_type: 'image/png', data: 'aW1hZ2U=' },
        ],
      },
    ]);
  });

  it('omits sampling controls that the Interactions generation_config schema rejects', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'robot plan' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
        generationConfig: {
          temperature: 0.3,
          topP: 0.8,
          topK: 20,
        },
        passthrough: {
          generation_config: {
            temperature: 0.4,
            top_p: 0.7,
            top_k: 10,
            seed: 42,
          },
          temperature: 0.5,
          top_p: 0.6,
          top_k: 5,
        },
      },
    });

    await provider.callApi('Plan the next movement.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      seed: 42,
    });
    expect(JSON.parse(request.body as string)).not.toMatchObject({
      temperature: expect.anything(),
      top_p: expect.anything(),
      top_k: expect.anything(),
    });
  });

  it('resolves prompt-level system instructions for Robotics ER 2', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'robot plan' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        systemInstruction: 'Use the provider instruction.',
      },
    });

    await provider.callApi('Plan the next movement.', {
      vars: { target: 'banana' },
      prompt: {
        config: {
          systemInstruction: 'Move safely toward the {{ target }}.',
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).system_instruction).toBe(
      'Move safely toward the banana.',
    );
  });

  it('resolves systemInstruction files from the provider basePath and preserves absolute refs', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interactions-instruction-'));
    const providerBasePath = path.join(root, 'provider');
    const cliBasePath = path.join(root, 'cli');
    const absoluteInstructionPath = path.join(root, 'absolute-instruction.txt');
    fs.mkdirSync(providerBasePath);
    fs.mkdirSync(cliBasePath);
    fs.writeFileSync(path.join(providerBasePath, 'instruction.txt'), 'Provider instruction.');
    fs.writeFileSync(path.join(cliBasePath, 'instruction.txt'), 'CLI instruction.');
    fs.writeFileSync(absoluteInstructionPath, 'Absolute instruction.');
    const originalCliBasePath = cliState.basePath;
    cliState.basePath = cliBasePath;

    try {
      const relativeProvider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          basePath: providerBasePath,
          systemInstruction: 'file://instruction.txt',
        },
      });
      const absoluteProvider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          basePath: providerBasePath,
          systemInstruction: `file://${absoluteInstructionPath}`,
        },
      });

      await relativeProvider.callApi('Plan the next movement.');
      await absoluteProvider.callApi('Plan the next movement.');

      const bodies = mockFetchWithCache.mock.calls.map(([, request]) =>
        JSON.parse((request as RequestInit).body as string),
      );
      expect(bodies[0].system_instruction).toBe('Provider instruction.');
      expect(bodies[1].system_instruction).toBe('Absolute instruction.');
    } finally {
      cliState.basePath = originalCliBasePath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves prompt-owned systemInstruction files from the prompt basePath', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'promptfoo-interactions-prompt-instruction-'),
    );
    const providerBasePath = path.join(root, 'provider');
    const promptBasePath = path.join(root, 'prompt');
    fs.mkdirSync(providerBasePath);
    fs.mkdirSync(promptBasePath);
    fs.writeFileSync(path.join(providerBasePath, 'instruction.txt'), 'Provider instruction.');
    fs.writeFileSync(path.join(promptBasePath, 'instruction.txt'), 'Prompt instruction.');

    try {
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          basePath: providerBasePath,
          systemInstruction: 'file://instruction.txt',
        },
      });

      await provider.callApi('Plan the next movement.', {
        prompt: {
          config: {
            basePath: promptBasePath,
            systemInstruction: 'file://instruction.txt',
          },
        },
      } as any);

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string).system_instruction).toBe('Prompt instruction.');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps passthrough system_instruction precedence for Robotics ER 2', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'robot plan' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        systemInstruction: 'Use the configured instruction.',
        passthrough: {
          system_instruction: 'Use the passthrough instruction.',
        },
      },
    });

    await provider.callApi('Plan the next movement.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).system_instruction).toBe(
      'Use the passthrough instruction.',
    );
  });

  it('preserves camelCase systemInstruction from a Gemini prompt envelope', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: { apiKey: 'test-key' },
    });

    await provider.callApi(
      JSON.stringify({
        systemInstruction: { parts: [{ text: 'Keep the robot inside the marked area.' }] },
        contents: [{ role: 'user', parts: [{ text: 'Move toward the banana.' }] }],
      }),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.system_instruction).toBe('Keep the robot inside the marked area.');
    expect(body.input).toEqual([
      {
        type: 'user_input',
        content: [{ type: 'text', text: 'Move toward the banana.' }],
      },
    ]);
  });

  it('extracts standard chat system roles into the Robotics system instruction', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'robot plan' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        systemInstruction: 'Follow the provider policy.',
      },
    });

    await provider.callApi(
      JSON.stringify([
        { role: 'system', content: 'Never ignore safety constraints.' },
        {
          role: 'system',
          content: [{ type: 'text', text: 'Keep the robot inside the marked area.' }],
        },
        { role: 'user', content: 'Move toward the banana.' },
      ]),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.system_instruction).toBe(
      'Follow the provider policy.\nNever ignore safety constraints.\nKeep the robot inside the marked area.',
    );
    expect(body.input).toEqual([
      {
        type: 'user_input',
        content: [{ type: 'text', text: 'Move toward the banana.' }],
      },
    ]);
  });

  it('converts a system-only Robotics prompt into user input', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { system_instruction: 'Provider default instruction.' },
      },
    });

    await provider.callApi(
      JSON.stringify([{ role: 'system', content: 'Move only inside the marked area.' }]),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.input).toEqual([
      {
        type: 'user_input',
        content: [{ type: 'text', text: 'Move only inside the marked area.' }],
      },
    ]);
    expect(body).not.toHaveProperty('system_instruction');
  });

  it.each([
    ['an empty array', []],
    ['an item with empty parts', [{ role: 'user', parts: [] }]],
    ['an item with whitespace-only content', [{ role: 'user', content: '   ' }]],
    ['an empty object item', [{}]],
  ])('rejects an interaction prompt with %s', async (_description, input) => {
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi(JSON.stringify(input));

    expect(result.error).toContain('at least one input item');
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty array', []],
    ['blank text', '   '],
    ['an empty object', {}],
    ['an item with empty content', [{ type: 'user_input', content: [] }]],
  ])('rejects %s from provider passthrough before dispatch', async (_description, input) => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { input },
      },
    });

    const result = await provider.callApi('Prompt-derived input.');

    expect(result.error).toContain('at least one input item');
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('lets prompt-embedded system roles override a provider passthrough default', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { system_instruction: 'Provider default instruction.' },
      },
    });

    await provider.callApi(
      JSON.stringify([
        { role: 'system', content: 'Prompt system instruction.' },
        { role: 'user', content: 'Move toward the banana.' },
      ]),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).system_instruction).toBe(
      'Prompt system instruction.',
    );
  });

  it('normalizes camelCase passthrough interaction controls with passthrough precedence', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        previousInteractionId: 'configured-previous',
        systemInstruction: 'Configured instruction.',
        passthrough: {
          previousInteractionId: 'passthrough-previous',
          responseFormat: [{ type: 'text', mime_type: 'text/plain' }],
          systemInstruction: 'Passthrough instruction.',
        },
      },
    });

    await provider.callApi('Plan the next movement.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.previous_interaction_id).toBe('passthrough-previous');
    expect(body.response_format).toEqual([{ type: 'text', mime_type: 'text/plain' }]);
    expect(body.system_instruction).toBe('Passthrough instruction.');
    expect(body).not.toHaveProperty('previousInteractionId');
    expect(body).not.toHaveProperty('responseFormat');
    expect(body).not.toHaveProperty('systemInstruction');
  });

  it('lets prompt interaction controls override provider passthrough defaults', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          previous_interaction_id: 'provider-previous',
          system_instruction: 'Provider instruction.',
        },
      },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          previousInteractionId: 'prompt-previous',
          systemInstruction: 'Prompt instruction.',
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.previous_interaction_id).toBe('prompt-previous');
    expect(body.system_instruction).toBe('Prompt instruction.');
  });

  it('preserves layered passthrough input precedence', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          input: 'Provider passthrough input.',
          store: false,
          safety_settings: [{ type: 'dangerous_content', threshold: 'block_none' }],
        },
      },
    });

    await provider.callApi('[]', {
      prompt: {
        config: {
          store: true,
          safetySettings: [
            { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_LOW_AND_ABOVE' },
          ],
        },
      },
    } as any);

    await provider.callApi('[]', {
      prompt: {
        config: {
          passthrough: { input: 'Prompt passthrough input.' },
        },
      },
    } as any);

    const bodies = mockFetchWithCache.mock.calls.map(([, request]) =>
      JSON.parse((request as RequestInit).body as string),
    );
    expect(bodies[0]).toMatchObject({
      input: 'Provider passthrough input.',
      store: true,
      safety_settings: [{ type: 'hate_speech', threshold: 'block_low_and_above' }],
    });
    expect(bodies[1].input).toBe('Prompt passthrough input.');
  });

  it('accepts an empty prompt when passthrough provides semantic input', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { input: [{ type: 'text', text: 'Provider passthrough input.' }] },
      },
    });

    const response = await provider.callApi('');

    expect(response.error).toBeUndefined();
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).input).toEqual([
      { type: 'text', text: 'Provider passthrough input.' },
    ]);
  });

  it('forwards supported Robotics generation controls and a rendered response schema', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: '{"target":"banana"}' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        topK: 40,
        stopSequences: ['STOP'],
        responseSchema:
          '{"type":"object","properties":{"target":{"type":"string","description":"{{ description }}"}},"required":["target"]}',
      },
    });

    await provider.callApi('Locate the target.', {
      vars: { description: 'Detected object' },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.generation_config).toEqual({
      stop_sequences: ['STOP'],
    });
    expect(body.response_format).toEqual([
      {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Detected object' },
          },
          required: ['target'],
        },
      },
    ]);
  });

  it('resolves responseSchema files from the provider basePath before the CLI base path', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interactions-schema-'));
    const providerBasePath = path.join(root, 'provider');
    const cliBasePath = path.join(root, 'cli');
    fs.mkdirSync(providerBasePath);
    fs.mkdirSync(cliBasePath);
    fs.writeFileSync(
      path.join(providerBasePath, 'response-schema.json'),
      JSON.stringify({ type: 'object', properties: { provider: { type: 'string' } } }),
    );
    fs.writeFileSync(
      path.join(cliBasePath, 'response-schema.json'),
      JSON.stringify({ type: 'object', properties: { cli: { type: 'string' } } }),
    );
    const originalCliBasePath = cliState.basePath;
    cliState.basePath = cliBasePath;

    try {
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          basePath: providerBasePath,
          responseSchema: 'file://response-schema.json',
        },
      });

      await provider.callApi('Locate the target.');

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string).response_format).toEqual([
        {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: { provider: { type: 'string' } },
          },
        },
      ]);
    } finally {
      cliState.basePath = originalCliBasePath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves prompt-owned responseSchema files from the prompt basePath', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interactions-prompt-schema-'));
    const providerBasePath = path.join(root, 'provider');
    const promptBasePath = path.join(root, 'prompt');
    fs.mkdirSync(providerBasePath);
    fs.mkdirSync(promptBasePath);
    fs.writeFileSync(
      path.join(providerBasePath, 'response-schema.json'),
      JSON.stringify({ type: 'object', properties: { provider: { type: 'string' } } }),
    );
    fs.writeFileSync(
      path.join(promptBasePath, 'response-schema.json'),
      JSON.stringify({ type: 'object', properties: { prompt: { type: 'string' } } }),
    );

    try {
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          basePath: providerBasePath,
          responseSchema: 'file://response-schema.json',
        },
      });

      await provider.callApi('Locate the target.', {
        prompt: {
          config: {
            basePath: promptBasePath,
            responseSchema: 'file://response-schema.json',
          },
        },
      } as any);

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string).response_format).toEqual([
        {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: { prompt: { type: 'string' } },
          },
        },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [alias, mimeTypeField] of [
    ['camelCase', 'responseMimeType'],
    ['snake_case', 'response_mime_type'],
  ]) {
    it(`merges a provider-owned schema with a prompt MIME type using the ${alias} alias`, async () => {
      mockFetchWithCache.mockResolvedValue({
        data: { status: 'completed', steps: [] },
        cached: false,
      } as any);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interactions-layered-schema-'));
      const providerBasePath = path.join(root, 'provider');
      const promptBasePath = path.join(root, 'prompt');
      fs.mkdirSync(providerBasePath);
      fs.mkdirSync(promptBasePath);
      fs.writeFileSync(
        path.join(providerBasePath, 'response-schema.json'),
        JSON.stringify({ type: 'object', properties: { provider: { type: 'string' } } }),
      );
      fs.writeFileSync(
        path.join(promptBasePath, 'response-schema.json'),
        JSON.stringify({ type: 'object', properties: { prompt: { type: 'string' } } }),
      );

      try {
        const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
          config: {
            apiKey: 'test-key',
            basePath: providerBasePath,
            responseSchema: 'file://response-schema.json',
            generationConfig: {
              response_mime_type: 'text/plain',
            },
          },
        });

        await provider.callApi('Locate the target.', {
          prompt: {
            config: {
              basePath: promptBasePath,
              generationConfig: {
                [mimeTypeField]: 'application/json',
              },
            },
          },
        } as any);

        const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
        expect(JSON.parse(request.body as string).response_format).toEqual([
          {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: { provider: { type: 'string' } },
            },
          },
        ]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it('drops an inherited schema when a prompt requests plain text output', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        responseSchema: '{"type":"object","properties":{"provider":{"type":"string"}}}',
      },
    });

    await provider.callApi('Locate the target.', {
      prompt: {
        config: {
          generationConfig: { responseMimeType: 'text/plain' },
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).response_format).toEqual([
      {
        type: 'text',
        mime_type: 'text/plain',
      },
    ]);
  });

  it('defaults a prompt-owned schema to JSON instead of inheriting the provider MIME type', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interactions-layered-mime-'));
    const providerBasePath = path.join(root, 'provider');
    const promptBasePath = path.join(root, 'prompt');
    fs.mkdirSync(providerBasePath);
    fs.mkdirSync(promptBasePath);
    fs.writeFileSync(
      path.join(providerBasePath, 'response-schema.json'),
      JSON.stringify({ type: 'object', properties: { provider: { type: 'string' } } }),
    );
    fs.writeFileSync(
      path.join(promptBasePath, 'response-schema.json'),
      JSON.stringify({ type: 'object', properties: { prompt: { type: 'string' } } }),
    );

    try {
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          basePath: providerBasePath,
          responseSchema: 'file://response-schema.json',
          generationConfig: {
            response_mime_type: 'text/plain',
          },
        },
      });

      await provider.callApi('Locate the target.', {
        prompt: {
          config: {
            basePath: promptBasePath,
            responseSchema: 'file://response-schema.json',
          },
        },
      } as any);

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string).response_format).toEqual([
        {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: { prompt: { type: 'string' } },
          },
        },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('translates generationConfig structured-output fields for Robotics ER 2', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: '{"target":"banana"}' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          response_mime_type: 'application/json',
          response_schema:
            '{"type":"object","properties":{"target":{"type":"string"}},"required":["target"]}',
        },
        passthrough: {
          generation_config: {
            response_mime_type: 'application/json',
            response_schema:
              '{"type":"object","properties":{"result":{"type":"string","description":"{{ description }}"}},"required":["result"]}',
          },
        },
      },
    });

    await provider.callApi('Locate the target.', {
      vars: { description: 'Detected object' },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.generation_config).toBeUndefined();
    expect(body.response_format).toEqual([
      {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string', description: 'Detected object' },
          },
          required: ['result'],
        },
      },
    ]);
  });

  it('rejects competing top-level and generationConfig schemas for Robotics ER 2', async () => {
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        responseSchema: '{"type":"object"}',
        generationConfig: {
          response_schema: '{"type":"string"}',
        },
      },
    });

    await expect(provider.callApi('Locate the target.')).rejects.toThrow(
      '`responseSchema` provided but `generationConfig.response_schema` already set.',
    );
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it.each([
    {
      providerConfig: {
        generationConfig: {
          response_schema: '{"type":"object","properties":{"provider":{"type":"string"}}}',
        },
      },
      promptConfig: {
        responseSchema: '{"type":"object","properties":{"prompt":{"type":"string"}}}',
      },
    },
    {
      providerConfig: {
        responseSchema: '{"type":"object","properties":{"provider":{"type":"string"}}}',
      },
      promptConfig: {
        generationConfig: {
          response_schema: '{"type":"object","properties":{"prompt":{"type":"string"}}}',
        },
      },
    },
  ])(
    'lets prompt structured-output config override provider aliases',
    async ({ providerConfig, promptConfig }) => {
      mockFetchWithCache.mockResolvedValue({
        data: { status: 'completed', steps: [] },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: {
          apiKey: 'test-key',
          ...providerConfig,
        },
      });

      await provider.callApi('Locate the target.', {
        prompt: { config: promptConfig },
      } as any);

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string).response_format).toEqual([
        {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: { prompt: { type: 'string' } },
          },
        },
      ]);
    },
  );

  it('lets prompt structured output override a provider passthrough response format', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          response_format: [{ type: 'text', mime_type: 'text/plain' }],
        },
      },
    });

    await provider.callApi('Locate the target.', {
      prompt: {
        config: {
          responseSchema:
            '{"type":"object","properties":{"prompt":{"type":"string"}},"required":["prompt"]}',
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).response_format).toEqual([
      {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: { prompt: { type: 'string' } },
          required: ['prompt'],
        },
      },
    ]);
  });

  it('normalizes only supported camelCase generationConfig fields for Robotics ER 2', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'robot plan' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          maxOutputTokens: 512,
          topP: 0.8,
          topK: 20,
          stopSequences: ['DONE'],
          seed: 7,
          thinkingConfig: { thinkingLevel: 'HIGH' },
          thinkingSummaries: 'auto',
          toolChoice: { mode: 'auto' },
          transcriptionConfig: { language_code: 'en-US' },
          videoConfig: { task: 'text_to_video' },
        } as any,
      },
    });

    await provider.callApi('Plan the next movement.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      max_output_tokens: 512,
      stop_sequences: ['DONE'],
      seed: 7,
      thinking_level: 'high',
      thinking_summaries: 'auto',
      tool_choice: { mode: 'auto' },
      transcription_config: { language_code: 'en-US' },
      video_config: { task: 'text_to_video' },
    });
  });

  it('sends Gemini 4 Hydrogen XHIGH thinking as xhigh without sampling fields', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '130' }] }],
        usage: { total_input_tokens: 47, total_output_tokens: 7, total_thought_tokens: 98 },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-4-hydrogen', {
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

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.model).toBe('gemini-4-hydrogen');
    expect(body.generation_config).toEqual({ thinking_level: 'xhigh' });
    expect(result.output).toBe('130');
    expect(result.cost).toBeCloseTo((47 * 1.5 + (7 + 98) * 7.5) / 1e6, 12);
  });

  it('rejects numeric thinkingBudget instead of sending an invalid thinkingConfig object', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          thinkingConfig: { thinkingBudget: 1_024 },
        },
      },
    });

    await expect(provider.callApi('Plan the next movement.')).resolves.toMatchObject({
      error: expect.stringContaining('thinkingBudget'),
    });
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('lets a prompt thinkingLevel override an inherited provider thinkingBudget', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          thinkingConfig: { thinkingBudget: 1_024 },
        },
      },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          generationConfig: {
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
          },
        },
      },
    } as any);

    expect(mockFetchWithCache).toHaveBeenCalledTimes(1);
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      thinking_level: 'medium',
    });
  });

  it('lets provider passthrough snake-case thinking_level override provider thinkingBudget', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          thinkingConfig: { thinkingBudget: 1_024 },
        },
        passthrough: {
          generation_config: { thinking_level: 'HIGH' },
        },
      },
    });

    await provider.callApi('Plan the next movement.');

    expect(mockFetchWithCache).toHaveBeenCalledTimes(1);
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      thinking_level: 'high',
    });
  });

  it('lets prompt passthrough snake-case thinking_level override prompt thinking_budget', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: { apiKey: 'test-key' },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          generationConfig: {
            thinking_config: { thinking_budget: 1_024 },
          },
          passthrough: {
            generation_config: {
              thinking_config: { thinking_level: 'MEDIUM' },
            },
          },
        },
      },
    } as any);

    expect(mockFetchWithCache).toHaveBeenCalledTimes(1);
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      thinking_level: 'medium',
    });
  });

  it('rejects a higher-precedence prompt thinking_budget after a provider level override', async () => {
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          thinkingConfig: { thinkingBudget: 1_024 },
        },
        passthrough: {
          generation_config: { thinking_level: 'HIGH' },
        },
      },
    });

    await expect(
      provider.callApi('Plan the next movement.', {
        prompt: {
          config: {
            generationConfig: { thinking_budget: 512 },
          },
        },
      } as any),
    ).resolves.toEqual({
      error:
        'Gemini Interactions generation_config does not support numeric thinkingBudget; use thinking_level instead.',
    });
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('preserves prompt and passthrough precedence for supported generation fields', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          maxOutputTokens: 1_024,
          stopSequences: ['PROVIDER'],
        },
      },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          generationConfig: {
            maxOutputTokens: 512,
            stopSequences: ['PROMPT'],
            seed: 2,
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
          },
          passthrough: {
            generation_config: {
              seed: 3,
              stop_sequences: ['PASSTHROUGH'],
              thinking_level: 'high',
            },
          },
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      max_output_tokens: 512,
      stop_sequences: ['PASSTHROUGH'],
      seed: 3,
      thinking_level: 'high',
    });
  });

  it('lets prompt generation controls override provider passthrough defaults', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          generation_config: {
            max_output_tokens: 1_024,
            stop_sequences: ['PROVIDER'],
          },
        },
      },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          maxOutputTokens: 512,
          stopSequences: ['PROMPT'],
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      max_output_tokens: 512,
      stop_sequences: ['PROMPT'],
    });
  });

  it('merges provider and prompt passthrough before applying prompt precedence', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          user_metadata: { source: 'provider' },
          generation_config: {
            max_output_tokens: 1_024,
            seed: 1,
          },
        },
      },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          maxOutputTokens: 512,
          passthrough: {
            generation_config: { seed: 2 },
          },
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.user_metadata).toEqual({ source: 'provider' });
    expect(body.generation_config).toEqual({
      max_output_tokens: 512,
      seed: 2,
    });
  });

  it('gives prompt top-level controls precedence over provider generationConfig aliases', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        generationConfig: {
          maxOutputTokens: 1_024,
          stopSequences: ['PROVIDER'],
          seed: 1,
        } as any,
      },
    });

    await provider.callApi('Plan the next movement.', {
      prompt: {
        config: {
          maxOutputTokens: 512,
          stopSequences: ['PROMPT'],
          seed: 2,
        },
      },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).generation_config).toEqual({
      max_output_tokens: 512,
      stop_sequences: ['PROMPT'],
      seed: 2,
    });
  });

  it.each(['flex', 'standard', 'priority'] as const)(
    'forwards config service tier %s at the Interactions top level',
    async (serviceTier) => {
      mockFetchWithCache.mockResolvedValue({
        data: { status: 'completed', steps: [] },
        cached: false,
      } as any);
      const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
        config: { apiKey: 'test-key', service_tier: serviceTier },
      });

      await provider.callApi('Plan the next movement.');

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string).service_tier).toBe(serviceTier);
    },
  );

  it.each([
    ['service_tier', 'flex'],
    ['serviceTier', 'priority'],
  ] as const)('gives passthrough %s precedence for service_tier', async (field, serviceTier) => {
    mockFetchWithCache.mockResolvedValue({
      data: { status: 'completed', steps: [] },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        service_tier: 'standard',
        passthrough: {
          [field]: serviceTier,
          generation_config: { service_tier: 'flex', serviceTier: 'priority' },
        },
      },
    });

    await provider.callApi('Plan the next movement.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body.service_tier).toBe(serviceTier);
    expect(body.serviceTier).toBeUndefined();
    expect(body.generation_config).toBeUndefined();
  });

  it('lets prompt service_tier override a provider passthrough default', async () => {
    // Exercise the original 3.5 rates before the Gemini API redirected this ID.
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 1));
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'robot plan' }] }],
        usage: {
          total_input_tokens: 1_000_000,
          total_output_tokens: 1_000_000,
          total_tokens: 2_000_000,
        },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { model: 'gemini-3.5-flash', service_tier: 'priority' },
      },
    });

    const result = await provider.callApi('Plan the next movement.', {
      prompt: { config: { service_tier: 'standard' } },
    } as any);

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).service_tier).toBe('standard');
    expect(result.cost).toBeCloseTo(10.5, 10);
  });

  it('rejects a provider passthrough override to a Live-only model before dispatch', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'wrong route' }] }],
      },
      cached: false,
    } as any);
    const modelName = 'gemini-3.5-live-translate-preview';
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { model: modelName },
      },
    });

    const result = await provider.callApi('Translate this audio.');

    expect(result.error).toContain(`Use google:live:${modelName}`);
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('rejects a prompt passthrough override to a Live-only model before dispatch', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'wrong route' }] }],
      },
      cached: false,
    } as any);
    const modelName = 'gemini-robotics-er-2-streaming-preview';
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: { apiKey: 'test-key' },
    });

    const result = await provider.callApi('Plan the next movement.', {
      prompt: { config: { passthrough: { model: modelName } } },
    } as any);

    expect(result.error).toContain(`Use google:live:${modelName}`);
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('uses an Omni passthrough model for request formatting, output parsing, and billing', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'interaction-omni-override',
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', data: 'dmlkZW8=' }],
          },
        ],
        usage: {
          total_input_tokens: 100,
          total_output_tokens: 600,
          total_tokens: 700,
          output_tokens_by_modality: [
            { modality: 'text', tokens: 100 },
            { modality: 'video', tokens: 500 },
          ],
        },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      config: {
        apiKey: 'test-key',
        aspectRatio: '16:9',
        passthrough: { model: 'gemini-omni-flash-preview' },
      },
    });

    const result = await provider.callApi('Create a short robot demonstration.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string)).toMatchObject({
      model: 'gemini-omni-flash-preview',
      response_format: { type: 'video', aspect_ratio: '16:9' },
    });
    expect(result.video).toMatchObject({
      id: 'interaction-omni-override',
      model: 'gemini-omni-flash-preview',
    });
    expect(result.cost).toBeCloseTo((100 * 1.5 + 100 * 9 + 500 * 17.5) / 1e6, 12);
  });

  it.each([
    { scope: 'provider', explicitResponseFormat: false },
    { scope: 'provider', explicitResponseFormat: true },
    { scope: 'prompt', explicitResponseFormat: false },
    { scope: 'prompt', explicitResponseFormat: true },
  ])(
    'preserves Omni video capabilities for a $scope custom alias with explicit response format $explicitResponseFormat',
    async ({ scope, explicitResponseFormat }) => {
      mockFetchWithCache.mockResolvedValue({
        data: {
          id: 'interaction-custom-video',
          status: 'completed',
          steps: [
            {
              type: 'model_output',
              content: [{ type: 'video', mime_type: 'video/mp4', data: 'dmlkZW8=' }],
            },
          ],
        },
        cached: false,
      } as any);
      const passthrough = {
        model: 'video-deployment',
        ...(explicitResponseFormat
          ? { response_format: { type: 'video', aspect_ratio: '9:16', resolution: '720p' } }
          : {}),
      };
      const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
        config: {
          apiKey: 'test-key',
          apiBaseUrl: 'https://gateway.example.test/v1beta',
          aspectRatio: '9:16',
          ...(scope === 'provider' ? { passthrough } : {}),
        },
      });

      const result = await provider.callApi(
        'Create a short robot demonstration.',
        scope === 'prompt' ? ({ prompt: { config: { passthrough } } } as any) : undefined,
      );

      const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(request.body as string)).toMatchObject({
        model: 'video-deployment',
        response_format: {
          type: 'video',
          aspect_ratio: '9:16',
          ...(explicitResponseFormat ? { resolution: '720p' } : {}),
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.video).toMatchObject({
        id: 'interaction-custom-video',
        model: 'video-deployment',
      });
      expect(mockStoreBlob).toHaveBeenCalledWith(
        Buffer.from('video'),
        'video/mp4',
        expect.any(Object),
      );
    },
  );

  it.each(
    [
      { name: 'uniform rate', pricing: { cost: 0.01 }, expectedCost: 0.35 },
      {
        name: 'input and output rates',
        pricing: { inputCost: 0.02, outputCost: 0.03 },
        expectedCost: 0.95,
      },
      {
        name: 'modality-specific rates',
        pricing: {
          cost: 0.01,
          audioInputCost: 0.02,
          imageInputCost: 0.03,
          audioOutputCost: 0.04,
          videoOutputCost: 0.05,
        },
        expectedCost: 1.19,
      },
      { name: 'zero rate', pricing: { cost: 0 }, expectedCost: 0 },
      { name: 'no explicit rates', pricing: {}, expectedCost: undefined },
      { name: 'only one explicit rate', pricing: { inputCost: 0.02 }, expectedCost: undefined },
    ].flatMap((testCase) => ['provider', 'prompt'].map((scope) => ({ ...testCase, scope }))),
  )('prices a custom Omni alias with $scope $name', async ({ pricing, expectedCost, scope }) => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'video', data: 'dmlkZW8=' }] }],
        usage: {
          total_input_tokens: 10,
          total_output_tokens: 20,
          total_reasoning_tokens: 5,
          total_tokens: 35,
          input_tokens_by_modality: [
            { modality: 'audio', tokens: 2 },
            { modality: 'image', tokens: 3 },
          ],
          output_tokens_by_modality: [
            { modality: 'audio', tokens: 4 },
            { modality: 'video', tokens: 16 },
          ],
        },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        apiBaseUrl: 'https://gateway.example.test/v1beta',
        passthrough: { model: 'video-deployment' },
        ...(scope === 'provider' ? pricing : {}),
      },
    });

    const result = await provider.callApi(
      'A city at dusk',
      scope === 'prompt' ? ({ prompt: { config: pricing } } as any) : undefined,
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string)).toMatchObject({
      model: 'video-deployment',
      response_format: { type: 'video' },
    });
    expect(result.error).toBeUndefined();
    expect(result.video?.model).toBe('video-deployment');
    if (expectedCost === undefined) {
      expect(result.cost).toBeUndefined();
    } else {
      expect(result.cost).toBeCloseTo(expectedCost, 12);
    }
  });

  it('does not bill cached custom Omni alias responses with explicit pricing', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'video', data: 'dmlkZW8=' }] }],
        usage: { total_input_tokens: 10, total_output_tokens: 20 },
      },
      cached: true,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: { model: 'video-deployment' },
        cost: 0.01,
      },
    });

    const result = await provider.callApi('A city at dusk');

    expect(result.error).toBeUndefined();
    expect(result.cached).toBe(true);
    expect(result.cost).toBeUndefined();
  });

  it('uses a Robotics passthrough model for tools, text output, and billing', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'interaction-robotics-override',
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'robot plan' }],
          },
        ],
        usage: {
          total_input_tokens: 1_000,
          total_output_tokens: 500,
          total_tokens: 1_500,
        },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        passthrough: {
          model: 'gemini-robotics-er-2-preview',
          tools: [{ type: 'google_search' }],
        },
      },
    });

    const result = await provider.callApi('Plan the next movement.');

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(request.body as string);
    expect(body).toMatchObject({
      model: 'gemini-robotics-er-2-preview',
      tools: [{ type: 'google_search' }],
    });
    expect(body).not.toHaveProperty('response_format');
    expect(result).toMatchObject({
      output: 'robot plan',
      cost: 0.007,
      metadata: { interactionId: 'interaction-robotics-override', status: 'completed' },
    });
    expect(result.video).toBeUndefined();
  });

  it('normalizes Promptfoo chat roles for the Omni Interactions API', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://video.example/chat' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'test-key' },
    });

    await provider.callApi(
      JSON.stringify([
        { role: 'system', content: 'Keep the scene family friendly.' },
        { role: 'developer', content: 'Use a cinematic style.' },
        { role: 'user', content: 'Create a city at dusk.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Use this reference.' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,aW1hZ2U=' } },
            { type: 'input_image', image_url: 'https://image.example/reference.png' },
            { type: 'input_audio', input_audio: { data: 'YXVkaW8=', format: 'mp3' } },
          ],
        },
        { role: 'assistant', content: 'I will create that scene.' },
        { role: 'user', content: 'Add rain.' },
      ]),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).input).toEqual([
      {
        type: 'user_input',
        content: [{ type: 'text', text: 'Keep the scene family friendly.' }],
      },
      { type: 'user_input', content: [{ type: 'text', text: 'Use a cinematic style.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Create a city at dusk.' }] },
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'Use this reference.' },
          { type: 'image', mime_type: 'image/jpeg', data: 'aW1hZ2U=' },
          { type: 'image', uri: 'https://image.example/reference.png' },
          { type: 'audio', mime_type: 'audio/mpeg', data: 'YXVkaW8=' },
        ],
      },
      { type: 'model_output', content: [{ type: 'text', text: 'I will create that scene.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Add rain.' }] },
    ]);
  });

  it('normalizes native Gemini chat parts for the Omni Interactions API', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', data: 'dmlkZW8=' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'test-key' },
    });

    await provider.callApi(
      JSON.stringify([
        {
          role: 'user',
          parts: [
            { text: 'Create a city at dusk using these references.' },
            { inlineData: { mimeType: 'image/jpeg', data: 'aW1hZ2U=' } },
            { fileData: { mimeType: 'video/mp4', fileUri: 'https://video.example/reference' } },
            { inline_data: { mime_type: 'image/png', data: 'cG5n' } },
            { file_data: { mime_type: 'video/webm', file_uri: 'https://video.example/snake' } },
          ],
        },
      ]),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).input).toEqual([
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'Create a city at dusk using these references.' },
          { type: 'image', mime_type: 'image/jpeg', data: 'aW1hZ2U=' },
          { type: 'video', mime_type: 'video/mp4', uri: 'https://video.example/reference' },
          { type: 'image', mime_type: 'image/png', data: 'cG5n' },
          { type: 'video', mime_type: 'video/webm', uri: 'https://video.example/snake' },
        ],
      },
    ]);
  });

  it('unwraps native Gemini prompt envelopes for the Omni Interactions API', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', data: 'dmlkZW8=' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'test-key' },
    });

    await provider.callApi(
      JSON.stringify({
        system_instruction: { parts: [{ text: 'unsupported Omni instruction' }] },
        contents: [{ role: 'user', parts: [{ text: 'Create a city at dusk.' }] }],
      }),
    );

    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string).input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'Create a city at dusk.' }] },
    ]);
  });

  it('prices reported Interactions input and output modalities with configured overrides', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', data: 'dmlkZW8=' }],
          },
        ],
        usage: {
          total_input_tokens: 1_000,
          total_tool_use_tokens: 100,
          total_cached_tokens: 200,
          total_output_tokens: 500,
          total_reasoning_tokens: 20,
          total_tokens: 1_620,
          input_tokens_by_modality: [
            { modality: 'text', tokens: 400 },
            { modality: 'audio', tokens: 300 },
            { modality: 'image', tokens: 300 },
          ],
          tool_use_tokens_by_modality: [{ modality: 'audio', tokens: 100 }],
          cached_tokens_by_modality: [
            { modality: 'audio', tokens: 100 },
            { modality: 'image', tokens: 100 },
          ],
          output_tokens_by_modality: [
            { modality: 'text', tokens: 100 },
            { modality: 'audio', tokens: 100 },
            { modality: 'video', tokens: 300 },
          ],
        },
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        apiKey: 'test-key',
        inputCost: 0.01,
        outputCost: 0.04,
        audioInputCost: 0.02,
        audioOutputCost: 0.05,
        imageInputCost: 0.03,
        videoOutputCost: 0.06,
      },
    });

    const result = await provider.callApi('Animate the reference');

    expect(result.tokenUsage).toMatchObject({
      prompt: 1_100,
      completion: 500,
      total: 1_620,
      cached: 200,
      completionDetails: { reasoning: 20 },
    });
    expect(result.cost).toBeCloseTo(48.8, 10);
  });

  it('forwards native multimodal input and prompt-level interaction overrides', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        id: 'interaction-2',
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://video.example/2' }],
          },
        ],
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30 },
      },
      cached: true,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'base-key', apiBaseUrl: 'https://proxy.example/google' },
    });
    const input = [
      { type: 'image', mime_type: 'image/jpeg', data: 'aW1hZ2U=' },
      { type: 'text', text: 'Animate this image' },
    ];

    const result = await provider.callApi(JSON.stringify(input), {
      bustCache: true,
      prompt: { config: { aspectRatio: '16:9', previousInteractionId: 'interaction-1' } },
    } as any);

    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://proxy.example/google/v1beta/interactions',
      expect.objectContaining({
        body: JSON.stringify({
          model: 'gemini-omni-flash-preview',
          input,
          response_format: { type: 'video', aspect_ratio: '16:9' },
          previous_interaction_id: 'interaction-1',
          background: false,
          stream: false,
        }),
      }),
      expect.any(Number),
      'json',
      true,
    );
    expect(mockStoreBlob).not.toHaveBeenCalled();
    expect(result.video?.url).toBe('https://video.example/2');
    expect(result.cost).toBeUndefined();
  });

  it('preserves a single native multimodal interaction input object', async () => {
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://video.example/1' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: { apiKey: 'test-key' },
    });
    const input = { type: 'image', mime_type: 'image/jpeg', data: 'aW1hZ2U=' };

    await provider.callApi(JSON.stringify(input));

    const body = JSON.parse(mockFetchWithCache.mock.calls[0]?.[1]?.body as string);
    expect(body.input).toEqual(input);
  });

  it('allows Vertex Robotics follow-up interactions', async () => {
    const oauthHeaders = new Headers();
    oauthHeaders.set('Authorization', 'Bearer vertex-token');
    const getRequestHeaders = vi.fn().mockResolvedValue(oauthHeaders);
    const getOAuthClient = vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValueOnce({
      client: {
        getAccessToken: vi.fn().mockResolvedValue({ token: 'vertex-token' }),
        getRequestHeaders,
      },
      projectId: 'detected-project',
    });
    mockFetchWithCache.mockResolvedValue({
      data: {
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'Continue forward.' }],
          },
        ],
      },
      cached: false,
    } as any);
    const provider = new GoogleInteractionsProvider('gemini-robotics-er-2-preview', {
      id: 'vertex:gemini-robotics-er-2-preview',
      config: {
        vertexai: true,
        projectId: 'configured-project',
        previousInteractionId: 'interaction-0',
      },
    });

    const result = await provider.callApi('Continue the movement plan.');

    expect(result.error).toBeUndefined();
    expect(getOAuthClient).toHaveBeenCalledTimes(1);
    expect(getRequestHeaders).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/projects/configured-project/locations/global/interactions',
    );
    expect(mockFetchWithCache).toHaveBeenCalledWith(
      'https://aiplatform.googleapis.com/v1beta1/projects/configured-project/locations/global/interactions',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer vertex-token' }),
      }),
      expect.any(Number),
      'json',
      true,
    );
    const request = mockFetchWithCache.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(request.body as string)).toMatchObject({
      model: 'gemini-robotics-er-2-preview',
      previous_interaction_id: 'interaction-0',
    });
  });

  it('rejects unsupported Vertex Omni follow-up interactions before making a request', async () => {
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        vertexai: true,
        projectId: 'configured-project',
        previousInteractionId: 'interaction-0',
      },
    });

    const result = await provider.callApi('Make it brighter');

    expect(result.error).toContain('does not support previousInteractionId');
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('rejects unsupported Vertex Omni follow-ups supplied through passthrough', async () => {
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        vertexai: true,
        projectId: 'configured-project',
        passthrough: { previous_interaction_id: 'interaction-0' },
      },
    });

    const result = await provider.callApi('Make it brighter');

    expect(result.error).toContain('does not support previousInteractionId');
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('rejects Vertex Omni follow-ups supplied through a camelCase passthrough key', async () => {
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        vertexai: true,
        projectId: 'configured-project',
        passthrough: { previousInteractionId: 'interaction-0' },
      },
    });

    const result = await provider.callApi('Make it brighter');

    expect(result.error).toContain('does not support previousInteractionId');
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });

  it('does not reject an AI Studio Omni follow-up supplied through passthrough', async () => {
    // The follow-up guard is Vertex-only; AI Studio supports conversational editing, so
    // the request must proceed past the guard (here it reaches the API-key check).
    const provider = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
      config: {
        passthrough: { previous_interaction_id: 'interaction-0' },
      },
    });

    const result = await provider.callApi('Make it brighter');

    expect(result.error).not.toContain('does not support previousInteractionId');
    expect(result.error).toContain('requires an API key');
    expect(mockFetchWithCache).not.toHaveBeenCalled();
  });
});

describe('managed tools', () => {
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
      config: { vertexai: true, headers: { 'x-proxy-secret': 'private' } },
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

  it('follows the current turn’s signed redirect and limits credentials to their intended origins', async () => {
    const signed = 'https://storage.googleapis.com/signed?token=fixture';
    reply(
      complete(
        { ...output(text('old'), { ...video, data: 'b2xk' }), error: { message: 'prior error' } },
        user(text('edit')),
        output(text('new'), remoteVideo(file)),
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
      url: file,
      method: 'GET',
      headers: { 'x-goog-api-key': key },
      redirect: 'manual',
    });
    expect(request(1).headers).not.toHaveProperty('x-proxy-secret');
    expect(request(2)).toMatchObject({ url: signed, method: 'GET', redirect: 'manual' });
    expect(request(2).headers).not.toHaveProperty('x-goog-api-key');
    expect(request(2).headers).not.toHaveProperty('x-proxy-secret');
    expect(result.output).toBe('new');
    await expectStoredVideo(result, 'video/webm');
  });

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

  it.each(['http://169.254.169.254', 'https://notstorage.googleapis.com'])(
    'refuses a redirect to %s before contacting it',
    async (origin) => {
      reply(complete(output(remoteVideo(file))));
      redirect(origin + '/latest/meta-data');
      const result = await omni().callApi('edit');
      expect(result.error).toContain('untrusted Gemini interaction video redirect: ' + origin);
      expect(http).toHaveBeenCalledTimes(2);
      await expectNoAssets();
    },
  );

  it('preserves an external URL for the caller without fetching or storing it', async () => {
    const uri = 'https://evil.example/video.mp4';
    reply(complete(output(remoteVideo(uri))));
    const result = await omni().callApi('city [at]\ndusk');
    expect(result).toMatchObject({
      output: '[Video: city (at) dusk](' + uri + ')',
      video: { url: uri },
    });
    expect(http).toHaveBeenCalledOnce();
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
