import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import {
  type OpenAiTranscriptionOptions,
  OpenAiTranscriptionProvider,
} from '../../../src/providers/openai/transcription';
import { mockHttp } from '../mockHttp';

const fetchAudio = mockHttp('OPENAI_');
const modern = 'gpt-transcribe';
const full = 'gpt-4o-transcribe';
const mini = 'gpt-4o-mini-transcribe';
const diarize = 'gpt-4o-transcribe-diarize';
const whisper = 'whisper-1';
const create = (model: string, config: OpenAiTranscriptionOptions = {}) =>
  new OpenAiTranscriptionProvider(model, { config: { apiKey: 'test-key', ...config } });
const context = (config: OpenAiTranscriptionOptions = {}) => ({
  prompt: { raw: file, label: 'recording', config },
  vars: {},
});
const transcribe = (model: string, data: object, config: OpenAiTranscriptionOptions = {}) => {
  fetchAudio.mockResolvedValueOnce(Response.json(data));
  return create(model, config).callApi(file);
};
const request = () => fetchAudio.mock.calls[0][0];
let dir: string;
let file: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'transcription-'));
  file = path.join(dir, 'recording.wav');
  await fs.writeFile(file, new Uint8Array([0, 13, 255]));
});
beforeEach(() => {
  fetchAudio.mockImplementation(async () => Response.json({ text: 'hello' }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('audio uploads', () => {
  it.runIf(process.platform !== 'win32')(
    'follows directory links before parent components in relative and absolute paths',
    async () => {
      await fs.mkdir(path.join(dir, 'album', 'part'), { recursive: true });
      await fs.symlink('album/part', path.join(dir, 'latest'));
      await fs.writeFile(path.join(dir, 'album', 'recording.wav'), 'linked recording');

      const provider = create(whisper, { basePath: dir });
      for (const prefix of ['', `${dir}/`]) {
        fetchAudio.mockClear();
        const result = await provider.callApi(`${prefix}latest/../recording.wav`);
        expect(result.error).toBeUndefined();
        const recording = (await request().formData()).get('file');
        expect(recording).toBeInstanceOf(File);
        expect(recording instanceof File && (await recording.text())).toBe('linked recording');
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not upload an existing file through an invalid path',
    async () => {
      const provider = create(whisper, { basePath: dir });
      for (const invalid of ['absent/../recording.wav', `${file}/`]) {
        expect((await provider.callApi(invalid)).error).toBeDefined();
      }
      expect(fetchAudio).not.toHaveBeenCalled();
    },
  );

  it('uses GPT Transcribe by default and refuses unsupported speaker or timestamp requests', async () => {
    const p = await loadApiProvider('openai:transcription', { env: { OPENAI_API_KEY: 'test' } });
    for (const config of [
      { known_speaker_names: ['Alice'] },
      { response_format: 'verbose_json' },
      { response_format: 'diarized_json' },
      { timestamp_granularities: ['word' as const] },
    ]) {
      expect((await p.callApi(file, context(config))).error).toMatch(
        /speaker labels or timestamps/,
      );
    }
    expect(fetchAudio).not.toHaveBeenCalled();
    await p.callApi(file);
    expect((await request().formData()).get('model')).toBe(modern);
  });

  it('preserves the existing transcription default for compatible endpoints', async () => {
    const p = await loadApiProvider('openai:transcription', {
      options: { config: { apiBaseUrl: 'https://gateway.example/v1', apiKey: 'test' } },
    });
    await p.callApi(file);
    expect((await request().formData()).get('model')).toBe(diarize);
  });

  it('submits the file bytes, name and Whisper options in a multipart request', async () => {
    const provider = new OpenAiTranscriptionProvider(whisper, {
      id: 'captions',
      config: {
        apiKey: 'test-key',
        basePath: dir,
        language: 'es',
        prompt: 'A negotiation',
        temperature: 0.5,
        timestamp_granularities: ['word', 'segment'],
        organization: 'org',
        headers: { 'cOnTeNt-TyPe': 'application/json' },
      },
    });
    expect(provider.id()).toBe('captions');
    const words = [{ word: 'Hola', start: 0, end: 0.4 }];
    const segment = { text: ' Hola', start: 0, end: 0.5 };
    fetchAudio.mockResolvedValueOnce(
      Response.json({
        text: 'Hola',
        duration: 120,
        words,
        segments: [{ ...segment, id: 0, tokens: [42] }],
      }),
    );
    const result = await provider.callApi(
      `  ${path.basename(file)}  `,
      context({ temperature: 0 }),
    );
    const { url, method, headers } = request();
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(method).toBe('POST');
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.get('openai-organization')).toBe('org');
    expect(headers.get('x-openai-originator')).toBe('promptfoo');
    expect(headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    const upload = await request().formData();
    const recording = upload.get('file') as File;
    expect(recording.name).toBe('recording.wav');
    expect(Array.from(new Uint8Array(await recording.arrayBuffer()))).toEqual([0, 13, 255]);
    expect(Object.fromEntries(upload)).toMatchObject({
      model: whisper,
      language: 'es',
      prompt: 'A negotiation',
      temperature: '0',
      response_format: 'verbose_json',
    });
    expect(upload.has('timestamp_granularities')).toBe(false);
    expect(upload.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
    expect(result).toMatchObject({ output: 'Hola', cost: 0.012, metadata: { words, segments: 1 } });
    expect(result.metadata?.segmentTimestamps).toEqual([segment]);
  });

  it('uses scoped gateway headers with a custom model and no default key', async () => {
    const gateway = new OpenAiTranscriptionProvider('custom-audio', {
      config: {
        apiBaseUrl: 'https://gateway.example/v1',
        useDefaultApiKey: false,
        apiKeyRequired: false,
        headers: { 'X-Gateway-Token': 'route' },
      },
    });
    expect(gateway.id()).toBe('openai:transcription:custom-audio');
    expect((await gateway.callApi(file)).output).toBe('hello');
    const { url, headers } = request();
    expect(url).toBe('https://gateway.example/v1/audio/transcriptions');
    expect(headers.get('x-gateway-token')).toBe('route');
    expect(headers.has('authorization')).toBe(false);
    expect(Object.fromEntries(await request().formData())).toMatchObject({
      model: 'custom-audio',
      response_format: 'verbose_json',
    });
  });

  it('uses OpenRouter multipart JSON with the full transcription ID and reported usage', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'router-key');
    const model = 'microsoft/mai-transcribe-2.5';
    const provider = await loadApiProvider(`openai:transcription:${model}`, {
      options: {
        config: {
          apiBaseUrl: 'https://openrouter.ai/api/v1',
          apiKeyEnvar: 'OPENROUTER_API_KEY',
        },
      },
    });
    fetchAudio.mockResolvedValueOnce(
      Response.json({
        text: 'hello',
        usage: {
          seconds: 9.2,
          total_tokens: 113,
          input_tokens: 83,
          output_tokens: 30,
          cost: 0.000508,
        },
      }),
    );
    expect(await provider.callApi(file)).toMatchObject({
      output: 'hello',
      cost: 0.000508,
      tokenUsage: { total: 113, prompt: 83, completion: 30 },
      metadata: { duration: 9.2, openrouter: { accountCharge: 0.000508 } },
    });
    expect(request().url).toBe('https://openrouter.ai/api/v1/audio/transcriptions');
    expect(request().headers.get('authorization')).toBe('Bearer router-key');
    const upload = await request().formData();
    expect(upload.get('model')).toBe(model);
    expect(upload.get('response_format')).toBe('json');
    expect((upload.get('file') as File).name).toBe('recording.wav');
  });

  it('opts into OpenRouter timestamps and leaves absent charges unknown', async () => {
    const words = [{ word: 'hello', start: 0, end: 1 }];
    const result = await transcribe(
      'openai/whisper-1',
      { text: 'hello', duration: 1, words },
      {
        apiBaseUrl: 'https://openrouter.ai/api/v1/',
        timestamp_granularities: ['word'],
      },
    );
    const upload = await request().formData();
    expect(upload.get('response_format')).toBe('verbose_json');
    expect(upload.getAll('timestamp_granularities[]')).toEqual(['word']);
    expect(result.metadata?.words).toEqual(words);
    expect(result.cost).toBeUndefined();
  });

  it.each([
    ['gpt-live-transcribe', 'requires Realtime'],
    ['gpt-5.3-codex-spark', 'only available through openai:codex-sdk'],
    ['text-moderation-latest', 'has been retired'],
  ])('rejects %s in file transcription', (model, error) => {
    expect(() => create(model)).toThrow(error);
  });

  it.each([undefined, 'AUDIO_API_KEY'])(
    'names the missing credential (%s) before uploading',
    async (apiKeyEnvar) => {
      vi.stubEnv('AUDIO_API_KEY', undefined);
      const provider = new OpenAiTranscriptionProvider(full, { config: { apiKeyEnvar } });
      await expect(provider.callApi(file)).rejects.toThrow(apiKeyEnvar ?? 'OPENAI_API_KEY');
      expect(fetchAudio).not.toHaveBeenCalled();
    },
  );
});

describe('GPT Transcribe language hints', () => {
  it('uses prompt-level hints and preserves detected languages and the duration bill', async () => {
    const languages = [{ code: 'fr' }, { code: 'en' }];
    fetchAudio.mockResolvedValueOnce(
      Response.json({
        text: 'Bonjour, AC-42.',
        languages,
        usage: { type: 'duration', seconds: 60 },
      }),
    );
    const response = await create(modern, {
      languages: ['de'],
      keywords: ['old'],
      prompt: 'A support call',
    }).callApi(
      file,
      context({
        headers: { authorization: 'Bearer override' },
        languages: [' en ', 'fr', 'eng', 'zh-cn'],
        keywords: [' AC-42 ', 'part B'],
      }),
    );
    expect(request().headers.get('authorization')).toBe('Bearer override');
    const form = await request().formData();
    expect(form.get('model')).toBe(modern);
    expect(form.getAll('languages[]')).toEqual(['en', 'fr', 'eng', 'zh-cn']);
    expect(form.getAll('keywords[]')).toEqual(['AC-42', 'part B']);
    expect(form.get('prompt')).toBe('A support call');
    expect(form.has('language')).toBe(false);
    expect(form.has('response_format')).toBe(false);
    expect(response).toMatchObject({
      cached: false,
      output: 'Bonjour, AC-42.',
      cost: 0.0045,
      metadata: { duration: 60, languages },
    });
  });

  it.each([
    [{ language: ' en ' }, {}, ['en']],
    [{ language: 'en' }, { languages: ['es', 'fr'] }, ['es', 'fr']],
    [{ languages: ['en'] }, { language: 'es' }, ['es']],
  ])(
    'resolves %j with prompt overrides %j into languages[]',
    async (provider, override, expected) => {
      await create(modern, provider).callApi(file, context(override));
      const form = await request().formData();
      expect(form.getAll('languages[]')).toEqual(expected);
      expect(form.has('language')).toBe(false);
    },
  );

  it.each([
    [whisper, { languages: ['en'] }, 'require the gpt-transcribe'],
    [modern, { language: 'en', languages: ['en'] }, 'either config.language or config.languages'],
    [modern, { language: null }, 'language codes'],
    [modern, { language: '' }, 'language codes'],
    [modern, { languages: 'en' }, 'language codes'],
    [modern, { languages: ['en', 'english'] }, 'language codes'],
    [modern, { languages: ['en\nfr'] }, 'language codes'],
    [modern, { languages: ['<en>'] }, 'language codes'],
    [modern, { keywords: 'AC-42' }, 'keywords must'],
    [modern, { keywords: ['first\nsecond'] }, 'keywords must'],
    [modern, { keywords: ['first\rsecond'] }, 'keywords must'],
    [modern, { keywords: ['<term'] }, 'keywords must'],
    [modern, { keywords: ['term>'] }, 'keywords must'],
    [modern, { keywords: ['ok', ' '] }, 'keywords must'],
  ])('rejects invalid %s hints %j before reading the file', async (model, config, error) => {
    const read = vi.spyOn(fs, 'readFile');
    expect(
      (await create(model, config as OpenAiTranscriptionOptions).callApi(file)).error,
    ).toContain(error);
    expect(read).not.toHaveBeenCalled();
    expect(fetchAudio).not.toHaveBeenCalled();
  });
});

describe('transcript metadata', () => {
  it('uses billed seconds and averages each quality metric over its own present values, including zero', async () => {
    const result = await transcribe(full, {
      text: 'ok',
      task: 'transcribe',
      language: 'en',
      duration: 8.47,
      usage: { type: 'duration', seconds: 9 },
      segments: [
        { avg_logprob: -0.4, compression_ratio: 1.4 },
        { compression_ratio: 1.2, no_speech_prob: 0 },
        { avg_logprob: -0.2, no_speech_prob: 0.3 },
      ],
    });
    expect(result).toMatchObject({
      output: 'ok',
      cost: 0.0009,
      cached: false,
      metadata: { task: 'transcribe', language: 'en', duration: 9, segments: 3 },
    });
    expect(result.metadata?.avgLogprob).toBeCloseTo(-0.3);
    expect(result.metadata?.avgCompressionRatio).toBeCloseTo(1.3);
    expect(result.metadata?.avgNoSpeechProb).toBeCloseTo(0.15);
  });

  it('uses automatic chunking and speaker references and formats the diarized segments', async () => {
    const speakers = ['agent', 'caller'];
    const refs = ['data:audio/wav;base64,AA==', 'data:audio/wav;base64,AQ=='];
    const result = await transcribe(
      diarize,
      {
        text: 'unlabeled',
        speakers,
        duration: 180,
        segments: [
          { speaker: 'agent', text: 'Hello.', start: 0, end: 2.5 },
          { speaker: 'caller', text: 'Hi!', start: 2.5, end: 5 },
          { text: 'Wait.' },
        ],
      },
      {
        prompt: 'unsupported',
        timestamp_granularities: ['word'],
        known_speaker_names: speakers,
        known_speaker_references: refs,
      },
    );
    const form = await request().formData();
    expect(form.get('chunking_strategy')).toBe('auto');
    expect(form.get('response_format')).toBe('diarized_json');
    expect(form.has('prompt')).toBe(false);
    expect(form.has('timestamp_granularities[]')).toBe(false);
    expect(form.getAll('known_speaker_names[]')).toEqual(speakers);
    expect(form.getAll('known_speaker_references[]')).toEqual(refs);
    expect(result.output).toBe(
      '[0.00s - 2.50s] agent: Hello.\n[2.50s - 5.00s] caller: Hi!\n[0.00s - 0.00s] Unknown: Wait.',
    );
    expect(result.metadata).toMatchObject({ speakers, segments: 3, duration: 180 });
    expect(result.cost).toBeCloseTo(0.018, 10);
  });

  it.each([
    [mini, 'json'],
    ['gpt-4o-transcribe-diarize-2025-10-15', 'diarized_json'],
  ])('serializes explicit VAD fields for %s', async (model, format) => {
    const provider = create(model, {
      chunking_strategy: {
        type: 'server_vad',
        threshold: 0.6,
        prefix_padding_ms: 0,
        silence_duration_ms: 500,
      },
    });
    expect(provider.id()).toBe(`openai:transcription:${model}`);
    await provider.callApi(file);
    const form = await request().formData();
    expect(form.has('chunking_strategy')).toBe(false);
    expect(Object.fromEntries(form)).toMatchObject({
      response_format: format,
      'chunking_strategy[type]': 'server_vad',
      'chunking_strategy[threshold]': '0.6',
      'chunking_strategy[prefix_padding_ms]': '0',
      'chunking_strategy[silence_duration_ms]': '500',
    });
  });
});

describe('transcription billing', () => {
  it.each([mini, 'gpt-4o-mini-transcribe-2025-12-15', 'gpt-4o-mini-transcribe-2025-03-20'])(
    'prices duration for silent %s audio',
    async (model) => {
      expect(await transcribe(model, { text: '', duration: 120 })).toMatchObject({
        output: '',
        cost: 0.006,
      });
    },
  );

  it.each([
    ['gpt-4o-mini-transcribe-2025-03-20', { text_tokens: 0, audio_tokens: 1000 }, 0.0035],
    [full, { text_tokens: 200, audio_tokens: 800 }, 0.0063],
    [full, undefined, 0.012],
  ])('bills %s using split %j when available', async (model, split, cost) => {
    const result = await transcribe(model, {
      text: 'ok',
      duration: 120,
      usage: {
        type: 'tokens',
        input_tokens: 1000,
        input_token_details: split,
        output_tokens: 100,
        total_tokens: 1100,
      },
    });
    expect(result.cost).toBeCloseTo(cost, 10);
    expect(result.tokenUsage).toEqual({
      total: 1100,
      prompt: 1000,
      completion: 100,
      numRequests: 1,
    });
  });

  it('distinguishes zero duration from unknown duration or language', async () => {
    expect(await transcribe(full, { text: 'ok', duration: 0 })).toMatchObject({
      cost: 0,
      metadata: { duration: 0 },
    });
    const result = await transcribe(modern, { text: '', languages: [] });
    expect(result).toMatchObject({ output: '', metadata: { languages: [] } });
    expect(result.cost).toBeUndefined();
    expect(result.metadata?.duration).toBeUndefined();
  });

  it('uploads and bills the current recording when its contents change at the same path', async () => {
    const clip = path.join(dir, 'edited.wav');
    const provider = create(modern);
    fetchAudio.mockImplementation(async (req) => {
      const file = (await req.formData()).get('file') as File;
      return Response.json({ text: await file.text(), duration: 120 });
    });
    await withCacheEnabled(true, async () => {
      for (const text of ['first', 'later']) {
        await fs.writeFile(clip, text);
        expect(await provider.callApi(clip)).toMatchObject({
          cached: false,
          output: text,
          cost: 0.009,
        });
      }
    });
  });
});

describe('transcription failures', () => {
  it.each(['before', 'during'])('cancels %s upload with the caller’s reason', async (phase) => {
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('cancelled'));
    fetchAudio.mockImplementationOnce(async (request) => {
      abort();
      request.signal.throwIfAborted();
      return Response.json({ text: 'unexpected' });
    });
    if (phase === 'before') {
      abort();
    }
    await expect(
      create(full).callApi(file, undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'cancelled' });
    expect(fetchAudio).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
  });
  it('names a missing local file and stops before upload', async () => {
    const missing = path.join(dir, 'absent.wav');
    expect((await create(full, { basePath: path.join(dir, 'other') }).callApi(missing)).error).toBe(
      `Audio file not found: ${missing}`,
    );
    expect(fetchAudio).not.toHaveBeenCalled();
  });
  it('reports a missing transcript', async () => {
    expect((await transcribe(full, { duration: 120 })).error).toContain(
      'No transcription returned',
    );
  });
  it.each([{ error: 'Invalid audio format' }, 'Invalid audio format'])(
    'reports the HTTP status and diagnostic %j',
    async (data) => {
      fetchAudio.mockResolvedValueOnce(
        Response.json(data, { status: 400, statusText: 'Bad Request' }),
      );
      expect((await create(full).callApi(file)).error).toMatch(
        /400 Bad Request.*Invalid audio format/s,
      );
    },
  );
  it('reports a transport failure after one multipart submission with retries disabled', async () => {
    const provider = await loadApiProvider('openai:transcription:' + full, {
      options: { config: { apiKey: 'test-key', maxRetries: 0 } },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.setTimerTickMode('nextTimerAsync');
    fetchAudio.mockRejectedValueOnce(new Error('offline'));
    const result = await provider.callApi(file);
    expect(fetchAudio).toHaveBeenCalledOnce();
    expect(result.error).toContain('offline');
  });
});
