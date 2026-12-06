import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import {
  AzureTranscriptionProvider,
  buildTranscribeDefinition,
  buildTranscribeMultipartBody,
  calculateMaiTranscribeCost,
  formatSpeechApiError,
} from '../../../src/providers/azure/transcription';
import { mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));

vi.mock('@azure/identity', () => {
  class FakeCredential {
    async getToken() {
      return { token: 'entra-token', expiresOnTimestamp: Date.now() + 3_600_000 };
    }
  }
  return {
    ClientSecretCredential: vi.fn(function () {
      return new FakeCredential();
    }),
    AzureCliCredential: vi.fn(function () {
      return new FakeCredential();
    }),
  };
});

const HOST = 'res.cognitiveservices.azure.com';
const BEFORE_PROMO_END = Date.UTC(2026, 11, 31, 23, 59, 59);
const AFTER_PROMO_END = Date.UTC(2027, 0, 1);

let tempDir: string;
let wavPath: string;
let emptyPath: string;
const wavBytes = Buffer.from('RIFF....WAVEfmt fake audio bytes');

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-azure-transcribe-'));
  wavPath = path.join(tempDir, 'clip.wav');
  emptyPath = path.join(tempDir, 'empty.wav');
  fs.writeFileSync(wavPath, wavBytes);
  fs.writeFileSync(emptyPath, '');
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeProvider(config: Record<string, unknown> = {}, model = 'MAI-Transcribe-2.5') {
  return new AzureTranscriptionProvider(model, {
    config: { apiHost: HOST, apiKey: 'speech-key', ...config },
  });
}

function mockResponse({
  data,
  status = 200,
  statusText = 'OK',
  cached = false,
  headers = { 'ms-azure-ai-mai-model': 'mai-transcribe-2.5' },
  deleteFromCache,
}: {
  data: unknown;
  status?: number;
  statusText?: string;
  cached?: boolean;
  headers?: Record<string, string>;
  deleteFromCache?: () => Promise<void>;
}) {
  vi.mocked(fetchWithCache).mockResolvedValueOnce({
    data: typeof data === 'string' ? data : JSON.stringify(data),
    status,
    statusText,
    cached,
    headers,
    latencyMs: 42,
    deleteFromCache,
  });
}

const SIMPLE_RESPONSE = {
  durationMilliseconds: 8520,
  combinedPhrases: [{ text: 'Hello from promptfoo.' }],
  phrases: [
    {
      offsetMilliseconds: 0,
      durationMilliseconds: 8520,
      text: 'Hello from promptfoo.',
      locale: 'en',
      confidence: 0,
    },
  ],
};

const DIARIZED_RESPONSE = {
  durationMilliseconds: 13040,
  combinedPhrases: [{ text: 'Hello there.\nThanks, Samantha.' }],
  phrases: [
    { speaker: 0, offsetMilliseconds: 40, durationMilliseconds: 8440, text: 'Hello there.' },
    { speaker: 1, offsetMilliseconds: 9600, durationMilliseconds: 3440, text: 'Thanks, Samantha.' },
  ],
};

async function parseRequestBody() {
  const [url, options] = vi.mocked(fetchWithCache).mock.calls[0];
  const headers = options?.headers as Record<string, string>;
  const form = await new Response(options?.body as Buffer, {
    headers: { 'content-type': headers['Content-Type'] },
  }).formData();
  return {
    url: String(url),
    headers,
    form,
    definition: JSON.parse(String(form.get('definition'))),
  };
}

describe('calculateMaiTranscribeCost', () => {
  it('bills the promotional rate per started second until the promotion ends', () => {
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', 8520, BEFORE_PROMO_END)).toBeCloseTo(
      (9 * 0.1) / 3600,
      12,
    );
    expect(calculateMaiTranscribeCost('mai-transcribe-2', 3_600_000, BEFORE_PROMO_END)).toBe(0.1);
  });

  it('bills the list rate after the promotion ends', () => {
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', 3_600_000, AFTER_PROMO_END)).toBe(
      0.54,
    );
  });

  it('returns undefined for unpriced models and missing durations', () => {
    expect(calculateMaiTranscribeCost('MAI-Transcribe-1.5', 1000)).toBeUndefined();
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', undefined)).toBeUndefined();
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', Number.NaN)).toBeUndefined();
  });
});

describe('buildTranscribeDefinition', () => {
  it('always enables enhanced mode with the provider model', () => {
    expect(buildTranscribeDefinition('MAI-Transcribe-2.5', {})).toEqual({
      enhancedMode: { enabled: true, model: 'MAI-Transcribe-2.5' },
    });
  });

  it('maps options onto the documented definition fields', () => {
    expect(
      buildTranscribeDefinition('MAI-Transcribe-2.5', {
        locales: ['en'],
        phraseList: ['promptfoo', 'Kubernetes'],
        diarization: true,
        timestamps: 'word',
        transcribeStyle: 'clean',
      }),
    ).toEqual({
      locales: ['en'],
      phraseList: { phrases: ['promptfoo', 'Kubernetes'] },
      diarization: { enabled: true },
      enhancedMode: {
        enabled: true,
        model: 'MAI-Transcribe-2.5',
        modelOptions: { timestamps: 'word', transcribeStyle: 'clean' },
      },
    });
  });

  it('enables diarization objects unless they opt out, and omits false', () => {
    expect(
      buildTranscribeDefinition('m', { diarization: { maxSpeakers: 3 } }).diarization,
    ).toEqual({ enabled: true, maxSpeakers: 3 });
    expect(
      buildTranscribeDefinition('m', { diarization: { enabled: false } }).diarization,
    ).toEqual({ enabled: false });
    expect(buildTranscribeDefinition('m', { diarization: false })).not.toHaveProperty(
      'diarization',
    );
  });

  it('merges passthrough fields without letting them replace the model selection', () => {
    expect(
      buildTranscribeDefinition('MAI-Transcribe-2.5', {
        timestamps: 'segment',
        passthrough: {
          profanityFilterMode: 'Masked',
          locales: ['fr'],
          enhancedMode: {
            enabled: false,
            model: 'other',
            modelOptions: { timestamps: 'word', futureOption: 1 },
          },
        },
        locales: ['en'],
      }),
    ).toEqual({
      profanityFilterMode: 'Masked',
      locales: ['en'],
      enhancedMode: {
        enabled: true,
        model: 'MAI-Transcribe-2.5',
        modelOptions: { timestamps: 'segment', futureOption: 1 },
      },
    });
  });
});

describe('buildTranscribeMultipartBody', () => {
  it('produces a deterministic body that parses as multipart form data', async () => {
    const first = buildTranscribeMultipartBody(wavBytes, 'clip.wav', '{"a":1}');
    const second = buildTranscribeMultipartBody(wavBytes, 'clip.wav', '{"a":1}');
    expect(second.body.equals(first.body)).toBe(true);
    expect(second.contentType).toBe(first.contentType);
    expect(buildTranscribeMultipartBody(wavBytes, 'clip.wav', '{"a":2}').contentType).not.toBe(
      first.contentType,
    );

    const form = await new Response(first.body, {
      headers: { 'content-type': first.contentType },
    }).formData();
    const audio = form.get('audio') as File;
    expect(audio.name).toBe('clip.wav');
    expect(audio.type).toBe('audio/wav');
    expect(Buffer.from(await audio.arrayBuffer()).equals(wavBytes)).toBe(true);
    expect(form.get('definition')).toBe('{"a":1}');
  });

  it('picks a boundary that does not occur in the audio', () => {
    const { contentType } = buildTranscribeMultipartBody(wavBytes, 'clip.wav', '{}');
    const boundary = contentType.split('boundary=')[1];
    const collidingAudio = Buffer.concat([Buffer.from(boundary), wavBytes]);
    const result = buildTranscribeMultipartBody(collidingAudio, 'clip.wav', '{}');
    const newBoundary = result.contentType.split('boundary=')[1];
    expect(collidingAudio.includes(newBoundary)).toBe(false);
  });

  it('neutralizes quotes and line breaks in file names and defaults unknown types', async () => {
    const { body, contentType } = buildTranscribeMultipartBody(
      wavBytes,
      'evil"\r\nX-Injected: 1.bin',
      '{}',
    );
    expect(body.toString('latin1')).not.toContain('X-Injected: 1.bin\r\n');
    const form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
    const audio = form.get('audio') as File;
    expect(audio.name).toBe('evil___X-Injected: 1.bin');
    expect(audio.type).toBe('application/octet-stream');
  });
});

describe('formatSpeechApiError', () => {
  it.each([
    [{ error: { code: '401', message: 'Access denied' } }, '401: Access denied'],
    [{ code: 'InvalidRequest', message: 'Bad locale' }, 'InvalidRequest: Bad locale'],
    [
      { title: 'One or more validation errors occurred.', errors: { Definition: ['Invalid'] } },
      'One or more validation errors occurred. {"Definition":["Invalid"]}',
    ],
  ])('summarizes %j', (data, expected) => {
    expect(formatSpeechApiError(data, JSON.stringify(data))).toBe(expected);
  });

  it('falls back to truncated plain text', () => {
    expect(formatSpeechApiError(undefined, 'MAI service returned an error')).toBe(
      'MAI service returned an error',
    );
    expect(formatSpeechApiError(undefined, 'x'.repeat(3000))).toHaveLength(2003);
  });
});

describe('AzureTranscriptionProvider', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    vi.resetAllMocks();
    restoreEnv = mockProcessEnv({
      AZURE_API_KEY: undefined,
      AZURE_OPENAI_API_KEY: undefined,
      AZURE_API_HOST: undefined,
      AZURE_API_BASE_URL: undefined,
      AZURE_OPENAI_API_HOST: undefined,
      AZURE_OPENAI_API_BASE_URL: undefined,
      AZURE_OPENAI_BASE_URL: undefined,
      AZURE_CLIENT_ID: undefined,
      AZURE_CLIENT_SECRET: undefined,
      AZURE_TENANT_ID: undefined,
    });
  });

  afterEach(() => {
    restoreEnv();
  });

  it('identifies itself by model', () => {
    const provider = makeProvider();
    expect(provider.id()).toBe('azure:transcription:MAI-Transcribe-2.5');
    expect(provider.toString()).toBe('[Azure Transcription Provider MAI-Transcribe-2.5]');
    expect(
      new AzureTranscriptionProvider('MAI-Transcribe-2.5', { id: 'custom-id' }).id(),
    ).toBe('custom-id');
  });

  it('posts the audio and definition to the Speech route with a subscription key', async () => {
    mockResponse({ data: SIMPLE_RESPONSE });
    const provider = makeProvider({
      phraseList: ['promptfoo'],
      headers: { 'x-trace': 'abc', 'content-type': 'text/plain' },
    });

    const result = await provider.callApi(wavPath);

    const { url, headers, form, definition } = await parseRequestBody();
    expect(url).toBe(
      `https://${HOST}/speechtotext/transcriptions:transcribe?api-version=2025-10-15`,
    );
    expect(headers).toMatchObject({
      'Ocp-Apim-Subscription-Key': 'speech-key',
      'x-trace': 'abc',
      'Content-Type': expect.stringMatching(/^multipart\/form-data; boundary=promptfoo-/),
    });
    expect(headers).not.toHaveProperty('api-key');
    expect(headers).not.toHaveProperty('content-type');
    expect((form.get('audio') as File).name).toBe('clip.wav');
    expect(definition).toEqual({
      phraseList: { phrases: ['promptfoo'] },
      enhancedMode: { enabled: true, model: 'MAI-Transcribe-2.5' },
    });
    expect(vi.mocked(fetchWithCache).mock.calls[0][3]).toBe('text');

    expect(result).toEqual({
      output: 'Hello from promptfoo.',
      cost: expect.any(Number),
      cached: false,
      latencyMs: 42,
      metadata: {
        model: 'MAI-Transcribe-2.5',
        servedModel: 'mai-transcribe-2.5',
        durationMs: 8520,
        locales: ['en'],
      },
    });
    expect(result.cost).toBeGreaterThan(0);
  });

  it('sends an Entra ID bearer token when no key is configured', async () => {
    mockResponse({ data: SIMPLE_RESPONSE });
    const provider = new AzureTranscriptionProvider('MAI-Transcribe-2.5', {
      config: { apiHost: HOST },
    });

    await provider.callApi(wavPath);

    const { headers } = await parseRequestBody();
    expect(headers.Authorization).toBe('Bearer entra-token');
    expect(headers).not.toHaveProperty('Ocp-Apim-Subscription-Key');
  });

  it('honors apiBaseUrl, apiVersion, and prompt-level config', async () => {
    mockResponse({ data: SIMPLE_RESPONSE });
    const provider = new AzureTranscriptionProvider('MAI-Transcribe-2', {
      config: {
        apiBaseUrl: 'http://127.0.0.1:9999/',
        apiKey: 'k',
        apiVersion: '2099-01-01',
        transcribeStyle: 'verbatim',
      },
    });

    await provider.callApi(wavPath, {
      prompt: { raw: wavPath, label: 'p', config: { transcribeStyle: 'clean', locales: ['en'] } },
      vars: {},
    });

    const { url, definition } = await parseRequestBody();
    expect(url).toBe(
      'http://127.0.0.1:9999/speechtotext/transcriptions:transcribe?api-version=2099-01-01',
    );
    expect(definition).toEqual({
      locales: ['en'],
      enhancedMode: {
        enabled: true,
        model: 'MAI-Transcribe-2',
        modelOptions: { transcribeStyle: 'clean' },
      },
    });
  });

  it('formats diarized phrases with speakers and returns phrase metadata', async () => {
    mockResponse({ data: DIARIZED_RESPONSE });

    const result = await makeProvider({ diarization: true }).callApi(wavPath);

    expect(result.output).toBe(
      '[0.04s - 8.48s] Speaker 0: Hello there.\n[9.60s - 13.04s] Speaker 1: Thanks, Samantha.',
    );
    expect(result.metadata).toMatchObject({ speakers: 2, phrases: DIARIZED_RESPONSE.phrases });
  });

  it('includes phrases with word timings only when timestamps are requested', async () => {
    const withWords = {
      ...SIMPLE_RESPONSE,
      phrases: [{ ...SIMPLE_RESPONSE.phrases[0], words: [{ text: 'Hello' }] }],
    };
    mockResponse({ data: withWords });
    mockResponse({ data: withWords });

    const timed = await makeProvider({ timestamps: 'word' }).callApi(wavPath);
    const plain = await makeProvider({ timestamps: 'none' }).callApi(wavPath);

    expect(timed.metadata?.phrases).toEqual(withWords.phrases);
    expect(plain.metadata).not.toHaveProperty('phrases');
  });

  it('returns an empty transcript for silent audio', async () => {
    mockResponse({ data: { durationMilliseconds: 2000, combinedPhrases: [{ text: '' }], phrases: [] } });

    const result = await makeProvider({ diarization: true }).callApi(wavPath);

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('');
    expect(result.metadata).not.toHaveProperty('speakers');
  });

  it('marks cached responses while keeping the reported cost', async () => {
    mockResponse({ data: SIMPLE_RESPONSE, cached: true });

    const result = await makeProvider().callApi(wavPath);

    expect(result.cached).toBe(true);
    expect(result.cost).toBeGreaterThan(0);
  });

  it('omits cost for models without a published price', async () => {
    mockResponse({ data: SIMPLE_RESPONSE, headers: {} });

    const result = await makeProvider({}, 'MAI-Transcribe-1.5').callApi(wavPath);

    expect(result.output).toBe('Hello from promptfoo.');
    expect(result).not.toHaveProperty('cost');
    expect(result.metadata).not.toHaveProperty('servedModel');
  });

  it.each([
    [
      { code: 'InvalidRequest', message: 'Enhanced mode with model requires at most one locale.' },
      'API error: 400 Bad Request: InvalidRequest: Enhanced mode with model requires at most one locale.',
    ],
    [
      'MAI service returned an error: BadRequest - {"error":{"code":"invalid_audio"}}',
      'API error: 400 Bad Request: MAI service returned an error: BadRequest - {"error":{"code":"invalid_audio"}}',
    ],
  ])('reports API errors (%j)', async (data, expected) => {
    mockResponse({ data, status: 400, statusText: 'Bad Request' });

    const result = await makeProvider().callApi(wavPath);

    expect(result.error).toBe(expected);
  });

  it('evicts malformed successful responses from the cache', async () => {
    const deleteFromCache = vi.fn().mockResolvedValue(undefined);
    mockResponse({ data: '<html>gateway</html>', deleteFromCache });

    const result = await makeProvider().callApi(wavPath);

    expect(result.error).toBe('No transcription returned from API: <html>gateway</html>');
    expect(deleteFromCache).toHaveBeenCalledTimes(1);
  });

  it('reports network errors', async () => {
    vi.mocked(fetchWithCache).mockRejectedValueOnce(new Error('socket hang up'));

    const result = await makeProvider().callApi(wavPath);

    expect(result.error).toBe('API call error: Error: socket hang up');
  });

  it('rethrows aborts', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      makeProvider().callApi(wavPath, undefined, { abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(fetchWithCache).not.toHaveBeenCalled();

    const late = new AbortController();
    vi.mocked(fetchWithCache).mockImplementationOnce(async () => {
      late.abort();
      throw new Error('aborted');
    });
    await expect(
      makeProvider().callApi(wavPath, undefined, { abortSignal: late.signal }),
    ).rejects.toThrow();
  });

  it('reads relative paths from the config directory when the working directory lacks them', async () => {
    mockResponse({ data: SIMPLE_RESPONSE });

    const result = await makeProvider({ basePath: tempDir }).callApi('clip.wav');

    expect(result.output).toBe('Hello from promptfoo.');
  });

  it.each([
    ['', 'The prompt must be the path to an audio file.'],
    ['/definitely/missing.wav', 'Audio file not found: /definitely/missing.wav'],
  ])('rejects the audio path %j', async (prompt, error) => {
    expect(await makeProvider().callApi(prompt)).toEqual({ error });
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('rejects empty audio files and unreadable paths', async () => {
    expect((await makeProvider().callApi(emptyPath)).error).toBe(
      `Audio file is empty: ${emptyPath}`,
    );
    expect((await makeProvider().callApi(tempDir)).error).toMatch(/^Failed to read audio file/);
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it.each([
    [{ locales: 'en' }, /locales must be an array/],
    [{ phraseList: 'promptfoo' }, /phraseList must be an array of strings/],
    [{ diarization: 'yes' }, /diarization must be true, false, or an object/],
    [{ passthrough: [] }, /passthrough must be an object/],
  ])('validates %j', async (config, error) => {
    const result = await makeProvider(config).callApi(wavPath);
    expect(result.error).toMatch(error);
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('requires an API host', async () => {
    const provider = new AzureTranscriptionProvider('MAI-Transcribe-2.5', {
      config: { apiKey: 'k' },
    });

    await expect(provider.callApi(wavPath)).rejects.toThrow('Azure API host must be set.');
  });
});
