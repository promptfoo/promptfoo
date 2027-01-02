import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import {
  AzureTranscriptionProvider,
  buildTranscribeDefinition,
  calculateMaiTranscribeCost,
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

let tempDir: string;
let wavPath: string;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-azure-transcribe-'));
  wavPath = path.join(tempDir, 'clip.wav');
  fs.writeFileSync(wavPath, 'RIFF fake audio');
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeProvider(config: Record<string, unknown> = {}, model = 'MAI-Transcribe-2.5') {
  return new AzureTranscriptionProvider(model, {
    config: { apiHost: HOST, apiKey: 'speech-key', ...config },
  });
}

function mockResponse(data: unknown, status = 200, statusText = 'OK') {
  vi.mocked(fetchWithCache).mockResolvedValueOnce({
    data: typeof data === 'string' ? data : JSON.stringify(data),
    status,
    statusText,
    cached: false,
  });
}

function getRequest() {
  const [url, options] = vi.mocked(fetchWithCache).mock.calls[0];
  const form = options?.body as FormData;
  return {
    url: String(url),
    headers: options?.headers as Record<string, string>,
    audio: form.get('audio') as File,
    definition: JSON.parse(String(form.get('definition'))),
  };
}

const TRANSCRIPT = {
  durationMilliseconds: 8520,
  combinedPhrases: [{ text: 'Hello from promptfoo.' }],
  phrases: [{ offsetMilliseconds: 0, durationMilliseconds: 8520, text: 'Hello from promptfoo.' }],
};

describe('calculateMaiTranscribeCost', () => {
  it('bills each started second at the promotional rate until 2027', () => {
    const beforeEnd = Date.UTC(2026, 11, 31, 23, 59);
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', 8520, beforeEnd)).toBeCloseTo(
      (9 * 0.1) / 3600,
      12,
    );
    expect(calculateMaiTranscribeCost('mai-transcribe-2', 3_600_000, beforeEnd)).toBe(0.1);
  });

  it('bills the list rate after the promotion', () => {
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', 3_600_000, Date.UTC(2027, 0, 1))).toBe(
      0.54,
    );
  });

  it.each([-8300, Number.NaN, Number.POSITIVE_INFINITY])(
    'omits estimates for invalid duration %s',
    (duration) => {
      expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', duration)).toBeUndefined();
    },
  );

  it('returns undefined for unpriced models and missing durations', () => {
    expect(calculateMaiTranscribeCost('MAI-Transcribe-1.5', 1000)).toBeUndefined();
    expect(calculateMaiTranscribeCost('MAI-Transcribe-2.5', undefined)).toBeUndefined();
  });
});

describe('buildTranscribeDefinition', () => {
  it('always enables enhanced mode with the provider model', () => {
    expect(buildTranscribeDefinition('MAI-Transcribe-2.5', {})).toEqual({
      enhancedMode: { enabled: true, model: 'MAI-Transcribe-2.5' },
    });
  });

  it('maps options onto the definition, ahead of passthrough fields', () => {
    expect(
      buildTranscribeDefinition('MAI-Transcribe-2.5', {
        locales: ['en'],
        phraseList: ['promptfoo'],
        diarization: true,
        timestamps: 'word',
        transcribeStyle: 'clean',
        passthrough: { profanityFilterMode: 'Masked', locales: ['fr'], enhancedMode: {} },
      }),
    ).toEqual({
      profanityFilterMode: 'Masked',
      locales: ['en'],
      phraseList: { phrases: ['promptfoo'] },
      diarization: { enabled: true },
      enhancedMode: {
        enabled: true,
        model: 'MAI-Transcribe-2.5',
        modelOptions: { timestamps: 'word', transcribeStyle: 'clean' },
      },
    });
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
  });

  it('posts the audio and definition with the key as Ocp-Apim-Subscription-Key', async () => {
    mockResponse(TRANSCRIPT);

    const result = await makeProvider({
      phraseList: ['promptfoo'],
      headers: { 'x-trace': 'abc' },
    }).callApi(wavPath);

    const { url, headers, audio, definition } = getRequest();
    expect(url).toBe(
      `https://${HOST}/speechtotext/transcriptions:transcribe?api-version=2025-10-15`,
    );
    expect(headers).toEqual({ 'Ocp-Apim-Subscription-Key': 'speech-key', 'x-trace': 'abc' });
    expect(audio.name).toBe('clip.wav');
    expect(definition).toEqual({
      phraseList: { phrases: ['promptfoo'] },
      enhancedMode: { enabled: true, model: 'MAI-Transcribe-2.5' },
    });
    expect(result).toEqual({
      output: 'Hello from promptfoo.',
      cost: expect.any(Number),
      metadata: { durationMs: 8520, phrases: TRANSCRIPT.phrases },
    });
  });

  it('sends an Entra ID bearer token when no key is configured', async () => {
    mockResponse(TRANSCRIPT);

    await new AzureTranscriptionProvider('MAI-Transcribe-2.5', {
      config: { apiHost: HOST },
    }).callApi(wavPath);

    expect(getRequest().headers).toEqual({ Authorization: 'Bearer entra-token' });
  });

  it('applies prompt-level config', async () => {
    mockResponse(TRANSCRIPT);

    await makeProvider({ transcribeStyle: 'verbatim' }).callApi(wavPath, {
      prompt: { raw: wavPath, label: 'p', config: { transcribeStyle: 'clean' } },
      vars: {},
    });

    expect(getRequest().definition.enhancedMode.modelOptions).toEqual({
      transcribeStyle: 'clean',
    });
  });

  it('labels diarized phrases with their speakers', async () => {
    mockResponse({
      durationMilliseconds: 13040,
      combinedPhrases: [{ text: 'Hello there.\nThanks, Samantha.' }],
      phrases: [
        { speaker: 0, text: 'Hello there.' },
        { speaker: 1, text: 'Thanks, Samantha.' },
      ],
    });

    const result = await makeProvider({ diarization: true }).callApi(wavPath);

    expect(result.output).toBe('Speaker 0: Hello there.\nSpeaker 1: Thanks, Samantha.');
  });

  it('returns an empty transcript for silent audio', async () => {
    mockResponse({ durationMilliseconds: 2000, combinedPhrases: [{ text: '' }], phrases: [] });

    const result = await makeProvider().callApi(wavPath);

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('');
  });

  it('omits cost for models without a published price', async () => {
    mockResponse(TRANSCRIPT);

    const result = await makeProvider({}, 'MAI-Transcribe-1.5').callApi(wavPath);

    expect(result).not.toHaveProperty('cost');
  });

  it('reports API errors with the response body', async () => {
    mockResponse('{"code":"InvalidRequest","message":"Bad locale"}', 400, 'Bad Request');

    const result = await makeProvider().callApi(wavPath);

    expect(result.error).toBe(
      'API error: 400 Bad Request: {"code":"InvalidRequest","message":"Bad locale"}',
    );
  });

  it('rejects successful responses without a transcript', async () => {
    mockResponse('<html>gateway</html>');

    const result = await makeProvider().callApi(wavPath);

    expect(result.error).toBe('Invalid transcription response: <html>gateway</html>');
  });

  it.each([
    { combinedPhrases: [], phrases: {} },
    { combinedPhrases: [null] },
    { combinedPhrases: [], phrases: [null] },
    { combinedPhrases: [{ text: 5 }] },
    { combinedPhrases: [], phrases: [{ speaker: {} }, { speaker: 2 }] },
  ])('rejects malformed phrase data: %j', async (data) => {
    mockResponse(data);

    expect(await makeProvider().callApi(wavPath)).toEqual({
      error: `Invalid transcription response: ${JSON.stringify(data)}`,
    });
  });

  it('honors cancellation before reading audio', async () => {
    const read = vi.spyOn(fs.promises, 'readFile');
    try {
      await expect(
        makeProvider().callApi(wavPath, undefined, { abortSignal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(read.mock.calls.map(([file]) => file)).not.toContain(wavPath);
      expect(fetchWithCache).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('reports network errors and rethrows aborts', async () => {
    vi.mocked(fetchWithCache).mockRejectedValueOnce(new Error('socket hang up'));
    expect((await makeProvider().callApi(wavPath)).error).toBe(
      'API call error: Error: socket hang up',
    );

    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('aborted');
    });
    await expect(
      makeProvider().callApi(wavPath, undefined, { abortSignal: controller.signal }),
    ).rejects.toThrow();
  });

  it('reports unreadable audio files without calling the API', async () => {
    const result = await makeProvider().callApi('/definitely/missing.wav');

    expect(result.error).toMatch(/^Failed to read audio file \/definitely\/missing\.wav: .*ENOENT/);
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('refuses audio paths chosen by remote test data', async () => {
    const result = await makeProvider().callApi(wavPath, {
      prompt: { raw: wavPath, label: 'p' },
      vars: { audio_file: wavPath },
      test: { vars: { audio_file: wavPath }, metadata: { __promptfoo: { remote: true } } },
    });

    expect(result.error).toMatch(/cannot read audio paths from remote test data/);
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('requires an API host', async () => {
    const provider = new AzureTranscriptionProvider('MAI-Transcribe-2.5', {
      config: { apiKey: 'k' },
    });

    await expect(provider.callApi(wavPath)).rejects.toThrow('Azure API host must be set.');
  });
});
