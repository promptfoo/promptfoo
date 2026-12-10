import * as timers from 'node:timers/promises';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

vi.mock('node:timers/promises', async (load) => ({ ...(await load<typeof timers>()) }));
const example = new URL('../../examples/provider-qwen-audio/qwen-audio.mjs', import.meta.url);
const { default: QwenAudio }: { default: new (options: { config: object }) => ApiProvider } =
  await import(example.href);

const base = 'https://llm-test.ap-southeast-1.maas.aliyuncs.com/api/v1';
const wav = 'https://audio.example.org/sample.wav';
const signed = 'https://result.oss-ap-southeast-1.aliyuncs.com/file.json?signature=private';
const usage = { input_tokens: 47, output_tokens: 12, total_tokens: 59 };
const fetchMock = vi.fn<typeof fetch>();
let restoreEnv: () => void;

function provider(model: string) {
  return new QwenAudio({ config: { model } });
}

const flash = provider('qwen-audio-3.1-asr-flash');
const filetrans = provider('qwen-audio-3.1-asr-flash-filetrans');
const tts = provider('qwen-audio-3.1-tts-next');

beforeEach(() => {
  restoreEnv = mockProcessEnv({
    DASHSCOPE_API_KEY: 'test-key',
    DASHSCOPE_WORKSPACE_ID: 'llm-test',
  });
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  restoreEnv();
});

function request(index: number, path: string) {
  const [url, options] = fetchMock.mock.calls[index];
  expect(url).toBe(base + path);
  expect(options).toMatchObject({
    redirect: 'error',
    headers: { Authorization: 'Bearer test-key' },
  });
  return JSON.parse(String(options?.body));
}

it('submits WAV data to the synchronous DashScope endpoint', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ output: { text: ' Good morning! ' } }));
  expect(await flash.callApi(wav)).toEqual({ output: 'Good morning!' });
  expect(request(0, '/services/aigc/multimodal-generation/generation')).toEqual({
    model: flash.id(),
    input: {
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: wav } }] }],
    },
    parameters: { format: 'wav', sample_rate: '16000' },
  });
  expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'X-DashScope-SSE': 'disable' });
});

it('sends the temporary TTS link back to ASR without exporting it', async () => {
  const generated = wav + '?private';
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ output: { finish_reason: 'stop', audio: { url: generated } } }),
    )
    .mockResolvedValueOnce(Response.json({ output: { text: 'Good morning' } }));
  expect(await tts.callApi('Say good morning')).toEqual({ output: 'Good morning' });
  expect(request(0, '/services/audio/tts/SpeechSynthesizer')).toEqual({
    model: tts.id(),
    input: { text_prompt: 'Say good morning', format: 'wav', sample_rate: 16000, channels: 1 },
  });
  const body = request(1, '/services/aigc/multimodal-generation/generation');
  expect(body.model).toBe(flash.id());
  expect(body.input.messages[0].content[0].input_audio.data).toBe(generated);
});

function job() {
  return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
}

function completed(transcription_url: string, subtask_status = 'SUCCEEDED') {
  return Response.json({
    output: { task_status: 'SUCCEEDED', results: [{ subtask_status, transcription_url }] },
    usage,
  });
}

it('polls the same workspace and downloads just the transcript without credentials', async () => {
  fetchMock
    .mockResolvedValueOnce(job())
    .mockResolvedValueOnce(Response.json({ output: { task_status: 'RUNNING' } }))
    .mockResolvedValueOnce(completed(signed))
    .mockResolvedValueOnce(Response.json({ transcripts: [{ text: ' Hello ' }] }));
  expect(await filetrans.callApi(wav)).toEqual({
    output: 'Hello',
    tokenUsage: { prompt: 47, completion: 12, total: 59 },
  });
  expect(request(0, '/services/audio/asr/transcription')).toEqual({
    model: filetrans.id(),
    input: { file_urls: [wav] },
    parameters: {},
  });
  expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'X-DashScope-Async': 'enable' });
  for (const [url, options] of fetchMock.mock.calls.slice(1, 3)) {
    expect(url).toBe(base + '/tasks/task-1');
    expect(options).toMatchObject({
      method: 'GET',
      headers: { Authorization: 'Bearer test-key' },
      redirect: 'error',
    });
  }
  const [url, options] = fetchMock.mock.calls[3];
  expect(String(url)).toBe(signed);
  expect(options).toEqual({ signal: fetchMock.mock.calls[0][1]?.signal, redirect: 'error' });
});

it.each([
  { task_status: 'FAILED' },
  { task_status: 'CANCELED' },
  { task_status: 'UNKNOWN' },
  { task_status: 'SUCCEEDED', results: [{ subtask_status: 'FAILED', transcription_url: signed }] },
  {
    task_status: 'SUCCEEDED',
    results: [{ subtask_status: 'SUCCEEDED', transcription_url: 'https://localhost/result' }],
  },
])('stops on a failed task, failed file or untrusted download', async (output) => {
  fetchMock.mockResolvedValueOnce(job()).mockResolvedValueOnce(Response.json({ output }));
  expect((await filetrans.callApi(wav)).error).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([401, 429, 500])('reports HTTP %i without echoing the response', async (status) => {
  fetchMock.mockResolvedValueOnce(new Response(signed, { status }));
  expect(await flash.callApi(wav)).toEqual({
    error: 'Qwen Audio request failed with HTTP ' + status,
  });
});

it('requires a workspace ID without URL delimiters', async () => {
  const restore = mockProcessEnv({ DASHSCOPE_WORKSPACE_ID: 'bad.example/path' });
  try {
    expect((await flash.callApi(wav)).error).toContain('DASHSCOPE_WORKSPACE_ID');
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it('honors cancellation before submission', async () => {
  expect(
    (await filetrans.callApi(wav, undefined, { abortSignal: AbortSignal.abort() })).error,
  ).toContain('cancelled');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rejects empty recognition and malformed synthesis responses', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ output: { text: ' ' } }))
    .mockResolvedValueOnce(Response.json({ output: { audio: {} } }));
  expect((await flash.callApi(wav)).error).toContain('empty transcript');
  expect((await tts.callApi('Say hello')).error).toContain('HTTPS');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
