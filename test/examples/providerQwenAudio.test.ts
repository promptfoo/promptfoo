import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

vi.mock('node:timers/promises', async (load) => ({
  ...(await load<typeof import('node:timers/promises')>()),
  setTimeout: async () => {},
}));

const example = new URL('../../examples/provider-qwen-audio/qwen-audio.mjs', import.meta.url);
const { default: QwenAudio } = await import(example.href);
const provider = (model: string): ApiProvider => new QwenAudio({ config: { model } });
const flash = provider('qwen-audio-3.1-asr-flash');
const filetrans = provider('qwen-audio-3.1-asr-flash-filetrans');
const tts = provider('qwen-audio-3.1-tts-next');
const wav = 'https://audio.example.org/sample.wav';
const signed = 'https://result.oss-ap-southeast-1.aliyuncs.com/file.json?signature=private';
const job = { output: { task_id: 'task-1' } };
const http = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal('fetch', http.mockReset());
  return mockProcessEnv({ DASHSCOPE_API_KEY: 'test-key', DASHSCOPE_WORKSPACE_ID: 'llm-test' });
});
afterEach(() => vi.unstubAllGlobals());

function reply(...responses: unknown[]) {
  for (const response of responses) {
    http.mockResolvedValueOnce(Response.json(response));
  }
}

function request(index: number, path: string) {
  const [url, options] = http.mock.calls[index];
  expect(url).toBe('https://llm-test.ap-southeast-1.maas.aliyuncs.com/api/v1' + path);
  expect(options).toMatchObject({
    redirect: 'error',
    headers: { Authorization: 'Bearer test-key' },
  });
  return options?.body && JSON.parse(String(options.body));
}

it('sends the signed TTS link to ASR Flash and returns only the transcript', async () => {
  const generated = wav + '?private';
  reply({ output: { audio: { url: generated } } }, { output: { text: ' Good morning ' } });
  expect(await tts.callApi('Say good morning')).toEqual({ output: 'Good morning' });
  expect(request(0, '/services/audio/tts/SpeechSynthesizer')).toEqual({
    model: tts.id(),
    input: { text_prompt: 'Say good morning', format: 'wav', sample_rate: 16000, channels: 1 },
  });
  const body = request(1, '/services/aigc/multimodal-generation/generation');
  expect(body.model).toBe(flash.id());
  expect(body.input.messages[0].content[0].input_audio.data).toBe(generated);
  expect(body.parameters).toEqual({ format: 'wav', sample_rate: '16000' });
  expect(http.mock.calls[1][1]?.headers).toMatchObject({ 'X-DashScope-SSE': 'disable' });
});

function completed(url: string, status = 'SUCCEEDED') {
  const file = { subtask_status: status, transcription_url: url };
  return { task_status: 'SUCCEEDED', results: [file] };
}

it('polls Filetrans and downloads from OSS without the workspace key', async () => {
  const usage = { input_tokens: 47, output_tokens: 12, total_tokens: 59 };
  reply(
    job,
    { output: { task_status: 'RUNNING' } },
    { output: completed(signed), usage },
    { transcripts: [{ text: 'Hello' }] },
  );
  expect(await filetrans.callApi(wav)).toEqual({
    output: 'Hello',
    tokenUsage: { prompt: 47, completion: 12, total: 59 },
  });
  expect(request(0, '/services/audio/asr/transcription')).toMatchObject({
    model: filetrans.id(),
    input: { file_urls: [wav] },
  });
  expect(http.mock.calls[0][1]?.headers).toMatchObject({ 'X-DashScope-Async': 'enable' });
  for (const index of [1, 2]) {
    expect(request(index, '/tasks/task-1')).toBeUndefined();
    expect(http.mock.calls[index][1]?.method).toBe('GET');
  }
  const [url, options] = http.mock.calls[3];
  expect(String(url)).toBe(signed);
  expect(options).toEqual({ signal: http.mock.calls[0][1]?.signal, redirect: 'error' });
});

it.each([
  { task_status: 'FAILED' },
  completed(signed, 'FAILED'),
  completed('https://localhost/result'),
])('stops before downloading a failed or untrusted result %j', async (output) => {
  reply(job, { output });
  expect((await filetrans.callApi(wav)).error).toBeTruthy();
  expect(http).toHaveBeenCalledTimes(2);
});

it.each([401, 429, 500])('reports HTTP %i without echoing response data', async (status) => {
  http.mockResolvedValueOnce(new Response(signed, { status }));
  expect(await flash.callApi(wav)).toEqual({
    error: 'Qwen Audio request failed with HTTP ' + status,
  });
});

it('rejects unsafe workspaces and respects cancellation before submitting', async () => {
  expect(
    (await filetrans.callApi(wav, undefined, { abortSignal: AbortSignal.abort() })).error,
  ).toContain('cancelled');
  mockProcessEnv({ DASHSCOPE_WORKSPACE_ID: 'bad.example/path' });
  expect((await flash.callApi(wav)).error).toContain('DASHSCOPE_WORKSPACE_ID');
  expect(http).not.toHaveBeenCalled();
});

it('rejects empty transcripts and missing synthesis URLs', async () => {
  reply({ output: { text: ' ' } }, { output: { audio: {} } });
  expect((await flash.callApi(wav)).error).toContain('empty transcript');
  expect((await tts.callApi('Say hello')).error).toContain('HTTPS');
});
