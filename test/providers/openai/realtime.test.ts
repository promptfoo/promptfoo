import { once } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { OpenAiRealtimeProvider } from '../../../src/providers/openai/realtime';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import * as util from '../../../src/util/index';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { websocketPeer } from '../websocketPeer';
import { acknowledge, connect, Socket, sockets } from './realtimeSocket';

import type { OpenAiRealtimeOptions } from '../../../src/providers/openai/realtime';
import type { CallApiContextParams, ProviderResponse } from '../../../src/types/providers';

vi.mock('ws', async () => (await import('../websocketPeer')).mockWebSocketModule());

const provider = (config: OpenAiRealtimeOptions = {}, model = 'gpt-realtime') =>
  new OpenAiRealtimeProvider(model, { config: { apiKey: 'fixture-key', ...config } });
const context = (
  conversationId?: string | number,
  config?: OpenAiRealtimeOptions,
): CallApiContextParams => ({
  vars: {},
  prompt: { raw: 'hi', label: 'hi', config },
  test: { metadata: { conversationId } },
});
const conversation = context('same-conversation');

const lookup = {
  name: 'lookup',
  description: 'Look up an order',
  parameters: { type: 'object', properties: { order: { type: 'string' } } },
};
const chatTool = { type: 'function', function: lookup };
const nativeTool = { type: 'function', ...lookup };
const forcedLookup = { type: 'function', name: 'lookup' } as const;
const usage = { total_tokens: 11, input_tokens: 7, output_tokens: 4 };
const toolUsage = { prompt_tokens: 5, completion_tokens: 3 };

function done(ws: Socket, tokens: object = usage) {
  ws.receive('response.done', { response: { status: 'completed', usage: tokens } });
}

function finish(ws: Socket, text = 'ok') {
  ws.receive('response.output_text.done', { text });
  done(ws);
}

function callLookup(ws: Socket, calls = [['call-1', 'A']]) {
  for (const [call_id] of calls) {
    ws.receive('response.output_item.added', {
      item: { type: 'function_call', call_id, name: 'lookup', arguments: '' },
    });
  }
  for (const [call_id, order] of [...calls].reverse()) {
    ws.receive('response.function_call_arguments.done', {
      call_id,
      arguments: JSON.stringify({ order }),
    });
  }
  done(ws, toolUsage);
}

function toolOutputs(ws: Socket) {
  return ws
    .events('conversation.item.create')
    .map((event) => event.item)
    .filter((item) => item?.type === 'function_call_output');
}

const modes = ['direct', 'persistent', 'client-secret'] as const;
async function startResponse(p: OpenAiRealtimeProvider, mode: (typeof modes)[number]) {
  const pending: Promise<ProviderResponse> =
    mode === 'client-secret'
      ? p.webSocketRequest('secret', 'hi')
      : p.callApi('hi', mode === 'persistent' ? conversation : undefined);
  const ws = await connect();
  if (mode === 'client-secret') {
    ws.receive('session.ready');
  }
  await acknowledge(ws);
  return { pending, ws };
}

// Complete a turn before inspecting its handshake or reusing the connection.
async function turn(p: OpenAiRealtimeProvider, ctx?: CallApiContextParams) {
  const pending = p.callApi('hi', ctx);
  const ws = await connect();
  await acknowledge(ws);
  finish(ws);
  await expect(pending).resolves.toMatchObject({ output: 'ok' });
  return ws;
}

async function expectFreshTurn(p: OpenAiRealtimeProvider, ws: Socket) {
  const later = p.callApi('next', conversation);
  const next = await connect();
  expect(next.events('conversation.item.create')[0]).not.toHaveProperty('previous_item_id');
  // A stale listener would start a response on the replacement connection.
  await acknowledge(ws, 'late');
  expect(next.events('response.create')).toHaveLength(0);
  await acknowledge(next);
  finish(next);
  await expect(later).resolves.toMatchObject({ output: 'ok' });
}

beforeEach(() => {
  vi.mocked(WebSocket).mockImplementation(Socket as unknown as typeof WebSocket);
  sockets.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return mockProcessEnv({}, { clear: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('native Realtime speech generation', () => {
  it('sends literal text in an isolated audio turn and returns the generated transcript', async () => {
    const debug = vi.spyOn(logger, 'debug');
    const p = await loadApiProvider('openai:tts', {
      env: { OPENAI_API_KEY: 'test' },
      options: { config: { voice: 'coral', speed: 1.2, instructions: 'Speak softly.' } },
    });
    const input = JSON.stringify([{ role: 'user', content: 'hello' }]);
    const pending = p.callApi(input, { ...conversation, bustCache: true });
    const ws = await connect();
    expect(ws.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(ws.headers.get('authorization')).toBe('Bearer test');
    expect(ws.events('session.update')[0]).toMatchObject({
      session: {
        output_modalities: ['audio'],
        instructions: expect.stringMatching(/verbatim.*Speak softly/),
        audio: { output: { voice: 'coral', speed: 1.2 } },
      },
    });
    expect(ws.events('conversation.item.create')[0]).toMatchObject({
      item: { content: [{ type: 'input_text', text: input }] },
    });
    await acknowledge(ws);
    expect(ws.events('response.create')[0]).toHaveProperty('response.audio.output', {
      format: { type: 'audio/pcm', rate: 24000 },
      voice: 'coral',
    });
    ws.receive('response.output_audio.delta', { delta: 'AQACAA==' });
    ws.receive('response.output_audio_transcript.done', { transcript: 'spoken' });
    done(ws);
    await expect(pending).resolves.toMatchObject({
      output: 'spoken',
      audio: { format: 'wav', transcript: 'spoken', data: expect.any(String) },
      tokenUsage: { total: 11 },
    });
    expect(ws.readyState).toBe(2);
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/hello|Speak softly|AQACAA==|spoken/);
  });

  it('applies playback speed only at session level for persistent connections', async () => {
    const p = provider({ speed: 1.25 });
    const ws = await turn(p, conversation);
    expect(ws.events('session.update')[0]).toHaveProperty('session.audio.output.speed', 1.25);
    expect(ws.events('response.create')[0]).not.toHaveProperty('response.audio.output.speed');
    p.cleanup();
  });

  it.each(['', 'api.openai.com'])(
    'applies HTTPS_PROXY to speech with NO_PROXY=%s',
    async (noProxy) => {
      const proxy = 'http://proxy.example:8080';
      mockProcessEnv({ HTTPS_PROXY: proxy, NO_PROXY: noProxy });
      const p = await loadApiProvider('openai:speech', { env: { OPENAI_API_KEY: 'test' } });
      const controller = new AbortController();
      const pending = p.callApi(
        'hello',
        { ...conversation, bustCache: true },
        { abortSignal: controller.signal },
      );
      const ws = await connect();
      const agent = ws.options.agent;
      const destroy = agent && vi.spyOn(agent, 'destroy');
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(ws.readyState).toBe(3);
      expect(agent?.getProxyForUrl(ws.url)).toBe(noProxy ? undefined : proxy);
      if (!noProxy) {
        expect(destroy).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(modes)('releases the %s proxy when its socket closes', async (mode) => {
    const proxy = 'http://proxy.example:8080';
    mockProcessEnv({ HTTPS_PROXY: proxy });
    const { pending, ws } = await startResponse(provider(), mode);
    const agent = ws.options.agent;
    expect(agent?.getProxyForUrl(ws.url)).toBe(proxy);
    const destroy = vi.spyOn(agent!, 'destroy');
    finish(ws);
    await expect(pending).resolves.toMatchObject({ output: 'ok' });
    ws.disconnect(1000, 'done');
    expect(destroy).toHaveBeenCalledOnce();
  });
});

describe('Realtime models and credentials', () => {
  it.each([
    ['gpt-5.3-codex-spark', 'only available through openai:codex-sdk'],
    ['gpt-realtime-mini-2025-10-06', 'has been retired'],
    ['gpt-realtime-translate', 'not a conversational Realtime model'],
    ['gpt-realtime-whisper', 'input_audio_transcription.model'],
    ['gpt-transcribe', 'separate Realtime session endpoint'],
    ['gpt-live-transcribe', 'separate Realtime session endpoint'],
    ['gpt-live-transcribe-2026-09-01', 'Realtime transcription sessions'],
  ])('explains why %s cannot start a conversation', (model, reason) => {
    expect(() => new OpenAiRealtimeProvider(model)).toThrow(reason);
  });

  it.each([undefined, 'CUSTOM_REALTIME_API_KEY'])(
    'names the missing credential (apiKeyEnvar: %s)',
    async (apiKeyEnvar) => {
      const p = new OpenAiRealtimeProvider('gpt-realtime', { config: { apiKeyEnvar } });
      await expect(p.callApi('hi')).rejects.toThrow(apiKeyEnvar ?? 'OPENAI_API_KEY');
      expect(sockets).toHaveLength(0);
    },
  );
});

describe('Realtime usage billing', () => {
  const input = { text_tokens: 1000, audio_tokens: 40, image_tokens: 20, cached_tokens: 100 };
  const output = { text_tokens: 20, audio_tokens: 10 };
  const aggregate = {
    input_tokens: 1060,
    output_tokens: 30,
    input_tokens_details: input,
    output_tokens_details: output,
  };
  const byModality = {
    input_tokens: 1060,
    output_tokens: 30,
    input_token_details: {
      ...input,
      cached_tokens_details: { text_tokens: 70, audio_tokens: 20, image_tokens: 10 },
    },
    output_token_details: output,
  };
  const audio = {
    input_tokens: 1200,
    output_tokens: 600,
    input_tokens_details: { text_tokens: 1000, audio_tokens: 200 },
    output_tokens_details: { text_tokens: 500, audio_tokens: 100 },
  };
  const cachedAudio = {
    input_tokens: 100,
    input_token_details: { audio_tokens: 100, cached_tokens: 100 },
  };

  const gateway = 'https://gateway.example/v1';
  it.each([
    ['realtime', 0.0288, audio],
    ['gpt-realtime-1.5', 0.0248, audio],
    ['gpt-4o-realtime-preview', 0.031, audio, gateway],
    ['gpt-realtime-mini-2025-10-06', 0.0058, audio, gateway],
    ['gpt-realtime-mini', 0.00121, aggregate],
    ['gpt-realtime-2', 0.00614, aggregate],
    ['gpt-realtime-mini', 0.001025, byModality],
    ['gpt-realtime-2.1', 0.005571, byModality],
    ['gpt-realtime-2.1-mini', 0.001025, byModality],
    ['gpt-4o-realtime-preview-2024-12-17', 0.031, audio, gateway],
    ['gpt-4o-mini-realtime-preview-2024-12-17', 0.0058, audio, gateway],
    ['gpt-realtime', 0.0248, audio],
    ['gpt-realtime-mini-2025-12-15', 0.0058, audio],
    ['gpt-realtime-2.1', 0.0288, audio],
    ['gpt-realtime-2.1-mini', 0.0058, audio],
    ['gpt-4o-realtime-preview-2025-06-03', 0.00025, cachedAudio, gateway],
  ] as const)(
    'connects %s over Realtime and bills $%s for the turn',
    async (selector, cost, usage, apiBaseUrl?: string) => {
      const model = selector === 'realtime' ? 'gpt-realtime-2.1' : selector;
      const p = await loadApiProvider('openai:' + selector, {
        options: { config: { apiKey: 'fixture-key', apiBaseUrl } },
      });
      const pending = p.callApi('hi');
      const ws = await connect();
      const host = apiBaseUrl ? 'gateway.example' : 'api.openai.com';
      expect(ws.url).toBe('wss://' + host + '/v1/realtime?model=' + model);
      expect(ws.events('session.update')).toMatchObject([{ session: { model } }]);
      await acknowledge(ws);
      ws.receive('response.output_text.done', { text: 'Ready' });
      done(ws, usage);
      const result = await pending;
      expect(result.output).toBe('Ready');
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );
});

describe('Realtime session and response payloads', () => {
  it('sends GA text, multimodal content, and native tools on the model endpoint', async () => {
    const p = provider(
      {
        modalities: ['text'],
        voice: 'marin',
        instructions: 'Look up the order',
        temperature: 0.7,
        max_response_output_tokens: 0,
        tools: [nativeTool],
        tool_choice: forcedLookup,
      },
      'gpt-realtime-2.1-mini',
    );
    const content = [
      { type: 'input_text', text: 'Describe these inputs.' },
      { type: 'input_audio', audio: 'AQI=' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,AQ==' },
    ];
    const image = 'data:image/png;base64,Ag==';
    const pending = p.callApi(
      JSON.stringify([
        { role: 'user', content: [...content, { type: 'image_url', image_url: { url: image } }] },
      ]),
    );
    const ws = await connect();
    expect(ws.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(ws.headers.get('X-OpenAI-Originator')).toBe('promptfoo');
    expect(ws.headers.has('OpenAI-Beta')).toBe(false);
    expect(ws.headers.has('OpenAI-Safety-Identifier')).toBe(false);
    const toolConfig = {
      output_modalities: ['text'],
      tools: [nativeTool],
      tool_choice: forcedLookup,
    };
    expect(ws.sent[0]).toHaveProperty('session', {
      type: 'realtime',
      model: 'gpt-realtime-2.1-mini',
      instructions: 'Look up the order',
      ...toolConfig,
      audio: {
        input: { format: { type: 'audio/pcm', rate: 24000 } },
        output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin' },
      },
      max_output_tokens: 'inf',
    });
    expect(ws.sent).toMatchObject([
      { type: 'session.update' },
      {
        type: 'conversation.item.create',
        item: { role: 'user', content: [...content, { type: 'input_image', image_url: image }] },
      },
    ]);
    await acknowledge(ws);
    expect(ws.events('response.create')).toMatchObject([{ response: toolConfig }]);
    finish(ws);
    await expect(pending).resolves.toMatchObject({ output: 'ok' });
  });

  it('sends transcription, VAD and reasoning on an audio session', async () => {
    const transcription = {
      model: 'gpt-realtime-whisper',
      language: 'en',
      delay: 'low',
      prompt: 'Orders',
    } as const;
    const turn_detection = {
      type: 'semantic_vad',
      eagerness: 'high',
      create_response: true,
      interrupt_response: false,
    } as const;
    const p = provider(
      {
        modalities: ['text', 'audio'],
        input_audio_format: 'g711_alaw',
        output_audio_format: 'g711_ulaw',
        input_audio_transcription: transcription,
        turn_detection,
        voice: 'cedar',
        max_response_output_tokens: 'inf',
        parallel_tool_calls: false,
        reasoning: { effort: 'high' },
      },
      'gpt-realtime-2',
    );
    const ws = await turn(p);
    expect(ws.sent[0]).toMatchObject({
      session: {
        output_modalities: ['audio'],
        max_output_tokens: 'inf',
        audio: {
          input: { format: { type: 'audio/pcma' }, transcription, turn_detection },
          output: { format: { type: 'audio/pcmu' }, voice: 'cedar' },
        },
        parallel_tool_calls: false,
        reasoning: { effort: 'high' },
      },
    });
  });

  it.each([
    [-1, 'inf'],
    [1.5, 'inf'],
    [4097, 'inf'],
    ['1', 'inf'],
    [1, 1],
    [4096, 4096],
  ] as const)('maps token limit %s to %s', async (limit, expected) => {
    const p = provider({ max_response_output_tokens: limit as number });
    const ws = await turn(p);
    expect(ws.sent[0]).toHaveProperty('session.max_output_tokens', expected);
  });

  it.each([
    ['direct', 'failed', { error: { message: 'The model failed.' } }, 'The model failed.'],
    ['client-secret', 'cancelled', { reason: 'client_cancelled' }, 'client_cancelled'],
    ['persistent', 'incomplete', { reason: 'max_output_tokens' }, 'max_output_tokens'],
    ['persistent', 'in_progress', { reason: 'unfinished' }, 'unfinished'],
  ] as const)(
    'reports %s turn status %s and its charges before invoking a tool',
    async (mode, status, details, reason) => {
      const functionCallHandler = vi.fn().mockResolvedValue('tool output');
      const p = provider({ functionCallHandler }, 'gpt-realtime-2.1');
      try {
        const { pending, ws } = await startResponse(p, mode);
        ws.receive('response.output_text.done', { text: 'partial answer' });
        ws.receive('response.output_item.added', {
          item: { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '' },
        });
        ws.receive('response.function_call_arguments.done', {
          call_id: 'call-1',
          arguments: '{"order":"A"}',
        });
        ws.receive('response.done', {
          response: {
            status,
            status_details: details,
            usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
          },
        });
        const result = await pending;
        expect(result).toMatchObject({
          error: 'Realtime response ' + status + ': ' + reason,
          tokenUsage: { prompt: 5, completion: 3, total: 8 },
        });
        if (mode !== 'client-secret') {
          expect(result.cost).toBeCloseTo(0.000092, 10);
        }
        expect(functionCallHandler).not.toHaveBeenCalled();
      } finally {
        p.cleanup();
      }
    },
  );

  it('waits for direct tool loading before sending the session and a single user item', async () => {
    const tools = createDeferred<unknown[]>();
    vi.spyOn(util, 'maybeLoadToolsFromExternalFile').mockReturnValueOnce(tools.promise);
    const pending = provider({ tools: [nativeTool] }).directWebSocketRequest('hello');
    const ws = await connect();
    ws.receive('session.created');
    expect(ws.sent).toHaveLength(0);
    tools.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    ws.receive('session.ready');
    expect(ws.sent.map((event) => event.type)).toEqual([
      'session.update',
      'conversation.item.create',
    ]);
    await acknowledge(ws);
    done(ws);
    await pending;
  });

  it('sends multilingual transcription hints and a custom voice on the socket', async () => {
    const transcription = {
      model: 'gpt-transcribe',
      languages: ['en', 'fr'],
      keywords: ['OpenAI'],
    };
    const voice = { id: 'voice_123' };
    const ws = await turn(
      provider({ input_audio_transcription: transcription, voice }, 'gpt-realtime-2.1'),
    );
    expect(ws.sent[0]).toMatchObject({
      session: { audio: { input: { transcription }, output: { voice } } },
    });
  });

  it.each(['secret', ''])(
    'sends one prompt after client-secret readiness and normalizes response-level tools (%j)',
    async (secret) => {
      const p = provider({
        tools: [chatTool, { type: 'function', function: { name: 'pay' } }],
        tool_choice: { type: 'function', function: { name: 'lookup' } },
      });
      const expected = {
        tools: [nativeTool, { type: 'function', name: 'pay' }],
        tool_choice: forcedLookup,
      };
      const direct = await turn(p);
      expect(direct.sent[0]).toMatchObject({ session: expected });
      const pending = p.webSocketRequest(secret, 'hello');
      const ws = await connect();
      expect(ws.url).toBe('wss://api.openai.com/v1/realtime/socket?client_secret=' + secret);
      expect(ws.events('conversation.item.create')).toHaveLength(0);
      ws.receive('session.created');
      expect(ws.events('conversation.item.create')).toMatchObject([
        { item: { role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
      ]);
      ws.receive('session.ready');
      expect(ws.events('conversation.item.create')).toHaveLength(1);
      ws.receive('conversation.item.created', { item: { role: 'user', id: 'u' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(ws.events('response.create')).toMatchObject([{ response: expected }]);
      finish(ws);
      await expect(pending).resolves.toMatchObject({ output: 'ok' });
    },
  );

  it.each(['direct', 'client-secret'] as const)(
    'keeps a %s response with billed audio tokens but no bytes empty',
    async (mode) => {
      const { pending, ws } = await startResponse(provider(), mode);
      done(ws, { ...usage, output_token_details: { audio_tokens: 1 } });
      const result = await pending;
      expect(result.metadata).not.toHaveProperty('audio');
      if (mode === 'direct') {
        expect(result).toMatchObject({ error: expect.stringMatching(/empty response/i) });
        expect(result.output).toBeUndefined();
      } else {
        expect(result.output).toBe('');
      }
    },
  );

  it('uses fallback text without logging prompts, response content or socket credentials', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
    const pending = provider().webSocketRequest('private-secret', 'private-prompt');
    const ws = await connect();
    ws.receive('session.created');
    await acknowledge(ws);
    ws.receive('response.output_audio.delta', { delta: '!' });
    ws.receive('response.done', {
      response: { content: [{ type: 'text', text: 'private-answer' }] },
    });
    const result = await pending;
    expect(result.output).toBe('private-answer');
    expect(result.metadata).not.toHaveProperty('audio');
    const logs = JSON.stringify(debug.mock.calls);
    expect(logs).toContain('response.done');
    expect(logs).not.toContain('private-');
  });

  it.each(modes)('uses the final %s transcript without logging it', async (mode) => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
    const { pending, ws } = await startResponse(provider(), mode);
    ws.receive('response.audio_transcript.delta', { delta: 'private-partial' });
    ws.receive('response.output_audio_transcript.done', { transcript: 'private-final' });
    done(ws);
    expect((await pending).output).toBe('private-final');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private-');
    expect(() => ws.emit('error', new Error('late socket error'))).not.toThrow();
  });

  it('keeps 403 details in the returned error and logs only the guidance', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
    const { pending, ws } = await startResponse(provider(), 'direct');
    ws.receive('response.audio_transcript.delta', { delta: 'private-transcript' });
    ws.disconnect(1000, '403 private-reason');
    expect((await pending).error).toContain('403 private-reason');
    expect(JSON.stringify(error.mock.calls)).toContain('403 Forbidden');
    expect(JSON.stringify([error.mock.calls, debug.mock.calls])).not.toContain('private-');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.each(modes)('%s audio', (mode) => {
  it.each([
    ['pcm16', 'wav'],
    ['g711_ulaw', 'g711_ulaw'],
    ['g711_alaw', 'g711_alaw'],
  ] as const)(
    'returns %s samples as %s with their transcript',
    async (output_audio_format, format) => {
      const { pending, ws } = await startResponse(provider({ output_audio_format }), mode);
      ws.receive('response.audio.delta', { item_id: 'audio', audio: 'AQI=' });
      ws.receive('response.audio.delta', { item_id: 'audio', audio: 'AwQ=' });
      ws.receive('response.audio.done', { item_id: 'audio', format: 'other' });
      ws.receive('response.text.done', { text: 'Hello' });
      ws.receive('response.done', { response: { status: 'completed' } });
      const result = await pending;
      const audio = result.metadata?.audio;
      expect(audio).toMatchObject({ format, transcript: 'Hello' });
      expect(result.output).toBe('Hello');
      if (mode !== 'client-secret') {
        expect(result.audio).toEqual(audio);
      }
      const data = Buffer.from(audio.data, 'base64');
      if (format === 'wav') {
        expect(data.subarray(0, 4).toString()).toBe('RIFF');
        expect(data.subarray(8, 12).toString()).toBe('WAVE');
        expect(data.readUInt32LE(24)).toBe(24000);
        expect(data.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));
      } else {
        expect(data).toEqual(Buffer.from([1, 2, 3, 4]));
      }
    },
  );
});

describe('persistent turns', () => {
  it('appends serialized conversation zero turns after all previous items', async () => {
    const p = provider();
    const first = p.callApi('first', context(0));
    const second = p.callApi('second', context(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent).toEqual([]);
    const ws = await connect();
    expect(ws.events('conversation.item.create')).toMatchObject([
      { item: { content: [{ text: 'first' }] } },
    ]);
    ws.receive('conversation.item.created', { item: { role: 'user', id: 'u1' } });
    await vi.advanceTimersByTimeAsync(0);
    ws.receive('response.created', { response: { id: 'r1' } });
    ws.receive('conversation.item.created', { item: { role: 'assistant', id: 'assistant-1' } });
    ws.receive('response.text.delta', { delta: 'one' });
    ws.receive('response.text.done');
    done(ws);
    await expect(first).resolves.toMatchObject({
      output: 'one',
      metadata: { messageId: 'u1', responseId: 'r1' },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    const items = ws.events('conversation.item.create');
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ item: { content: [{ text: 'second' }] } });
    expect(items[1]).not.toHaveProperty('previous_item_id');
    await acknowledge(ws, 'u2');
    expect(ws.events('response.create')).toHaveLength(2);
    finish(ws, 'two');
    await expect(second).resolves.toMatchObject({ output: 'two', metadata: { messageId: 'u2' } });
    p.cleanup();
    expect(ws.readyState).not.toBe(Socket.OPEN);
    const next = await turn(p, context(0));
    expect(next.events('conversation.item.create')[0]).not.toHaveProperty('previous_item_id');
  });

  it('fingerprints the effective conversation setting for a row', () => {
    const p = provider({ maintainContext: false });
    expect(p.getFingerprintConfig({ conversationId: 0 }).maintainContext).toBe(false);
    const promptConfig = { maintainContext: true };
    expect(p.getFingerprintConfig({ conversationId: 0, promptConfig }).maintainContext).toBe(true);
    expect(p.getFingerprintConfig({ conversationId: '', promptConfig }).maintainContext).toBe(
      false,
    );
  });

  it('fingerprints stateless turns the same before and after the first call', async () => {
    const p = provider();
    const first = p.getFingerprintConfig({});
    expect(first).toMatchObject({ maintainContext: false });
    expect(p.getFingerprintConfig({ conversationId: 0 })).toMatchObject({ maintainContext: true });
    await turn(p, context());
    expect(p.getFingerprintConfig({})).toEqual(first);
  });

  it('fingerprints the handler that the current row runs', async () => {
    const configured = async () => 'configured';
    const current = async () => 'current';
    const earlier = async () => 'earlier';
    const p = provider({ functionCallHandler: configured });
    const row = { promptConfig: { functionCallHandler: current } };
    const first = p.getFingerprintConfig(row);
    expect(first.functionCallHandler).toBe(current);
    expect(p.getFingerprintConfig({}).functionCallHandler).toBe(configured);
    await turn(p, context(undefined, { functionCallHandler: earlier }));
    expect(p.getFingerprintConfig(row)).toEqual(first);
    expect(p.getFingerprintConfig({}).functionCallHandler).toBe(configured);
    await turn(p, context());
    expect(p.config.functionCallHandler).toBe(configured);
  });

  it('treats an empty conversation ID as stateless', async () => {
    const ws = await turn(provider({ maintainContext: true }), context(''));
    expect(ws.readyState).not.toBe(Socket.OPEN);
  });

  it('isolates interleaved conversations and columns until the eval ends', async () => {
    const p = provider();
    await providerRegistry.withEvaluation(async () => {
      await turn(p);
      const first = await turn(p, context(0));
      await turn(p, context('0'));
      await turn(p, { ...context(0), promptIdx: 1 });
      expect(sockets).toHaveLength(4);
      const next = p.callApi('follow-up', context(0));
      await vi.advanceTimersByTimeAsync(0);
      expect(first.events('conversation.item.create')).toHaveLength(2);
      await acknowledge(first, 'second');
      finish(first);
      expect((await next).output).toBe('ok');
    });
    expect(sockets.every((ws) => ws.readyState !== Socket.OPEN)).toBe(true);
  });

  it('ignores early or unrelated response events on a reused socket', async () => {
    const handler = vi.fn().mockResolvedValue('unexpected');
    const p = provider({ functionCallHandler: handler });
    const { ws, pending: first } = await startResponse(p, 'persistent');
    ws.receive('response.created', { response: { id: 'old' } });
    finish(ws);
    await first;
    const middle = p.callApi('middle', conversation);
    await vi.advanceTimersByTimeAsync(0);
    await acknowledge(ws);
    ws.receive('response.created', { response: { id: 'middle' } });
    finish(ws);
    await middle;
    const pending = p.callApi('next', conversation);
    await vi.advanceTimersByTimeAsync(0);
    const stale = {
      response: { id: 'old', output: [{ type: 'function_call', name: 'lookup', call_id: 'old' }] },
    };
    ws.receive('response.done', stale);
    expect(handler).not.toHaveBeenCalled();
    await acknowledge(ws);
    ws.receive('response.done', stale);
    ws.receive('response.created', { response: { id: 'new' } });
    ws.receive('response.output_text.delta', { response_id: 'old', delta: 'wrong' });
    ws.receive('response.done', stale);
    ws.receive('response.output_text.delta', { response_id: 'new', delta: 'current' });
    done(ws);
    expect(handler).not.toHaveBeenCalled();
    expect(await pending).toMatchObject({ output: 'current', metadata: { responseId: 'new' } });
    p.cleanup();
  });

  it('uses all completed content even if only part of it streamed', async () => {
    const p = provider();
    const { pending, ws } = await startResponse(p, 'persistent');
    ws.receive('response.output_text.delta', { delta: 'partial' });
    ws.receive('response.done', {
      response: {
        output: [
          { type: 'message', content: [{ type: 'text', text: 'final ' }] },
          { type: 'message', content: [{ type: 'audio', transcript: 'answer' }] },
        ],
      },
    });
    expect((await pending).output).toBe('final answer');
    p.cleanup();
  });

  it('cancels a queued turn without sending it or interrupting the active turn', async () => {
    const p = provider();
    const { pending, ws } = await startResponse(p, 'persistent');
    const controller = new AbortController();
    const queued = p.callApi('skip', conversation, { abortSignal: controller.signal });
    const outcome = queued.catch((error) => error);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([outcome, 'waiting'])).toMatchObject({ name: 'AbortError' });
    finish(ws);
    expect((await pending).output).toBe('ok');
    expect(await turn(p, conversation)).toBe(ws);
    expect(ws.events('conversation.item.create')).toHaveLength(2);
    p.cleanup();
  });

  it('closes the active connection on caller cancellation', async () => {
    const p = provider();
    const controller = new AbortController();
    const pending = p.callApi('hi', conversation, { abortSignal: controller.signal });
    const ws = await connect();
    controller.abort();
    expect(ws.readyState).not.toBe(Socket.OPEN);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expectFreshTurn(p, ws);
  });

  it('handles an idle socket error and reconnects', async () => {
    const p = provider();
    const ws = await turn(p, conversation);
    ws.emit('error', new Error('idle connection failed'));
    expect(await turn(p, conversation)).not.toBe(ws);
  });

  it.each([
    ['before OPEN', 'error'],
    ['before OPEN', 'close'],
    ['mid-turn', 'error'],
    ['mid-turn', 'close'],
  ])('recovers from a connection failure %s (%s)', async (stage, event) => {
    const p = provider();
    const pending = p.callApi('hi', conversation);
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0];
    if (stage === 'mid-turn') {
      await connect(ws);
      ws.receive('conversation.item.added', { item: { role: 'user', id: 'interrupted' } });
    }
    if (event === 'close') {
      ws.disconnect(1011, 'server restart');
      const { error } = await pending;
      expect(error).toContain(stage);
      expect(error).toContain('1011');
    } else {
      ws.emit('error', new Error('connection failed'));
      ws.disconnect(1006, '');
      expect((await pending).error).toContain('connection failed');
    }
    expect(await turn(p, conversation)).not.toBe(ws);
  });

  it('drops an unanswered turn and ignores late events from its socket', async () => {
    const p = provider({ websocketTimeout: 50 });
    const pending = p.callApi('hi', conversation);
    const ws = await connect();
    ws.receive('conversation.item.added', { item: { role: 'assistant', id: 'old' } });
    await vi.advanceTimersByTimeAsync(50);
    expect((await pending).error).toMatch(/timed out/i);
    expect(ws.readyState).not.toBe(Socket.OPEN);
    await expectFreshTurn(p, ws);
  });

  it('finishes an audio retry while the socket from failed setup closes', async () => {
    const p = provider({
      websocketTimeout: 50,
      modalities: ['audio'],
      output_audio_format: 'g711_ulaw',
    });
    const first = p.callApi('hi', conversation);
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0];
    ws.once('open', () => ws.close());
    await connect(ws);
    expect(await first).toMatchObject({ error: expect.stringMatching(/websocket/i) });
    await vi.advanceTimersByTimeAsync(40);
    const { pending, ws: retry } = await startResponse(p, 'persistent');
    await vi.advanceTimersByTimeAsync(20);
    expect(retry.readyState).toBe(Socket.OPEN);
    retry.receive('response.output_audio.delta', { item_id: 'reply', delta: 'AQI=' });
    ws.disconnect(1011, 'setup interrupted');
    retry.receive('response.output_audio.done', { item_id: 'reply' });
    done(retry);
    await expect(pending).resolves.toMatchObject({ audio: { format: 'g711_ulaw', data: 'AQI=' } });
  });

  it.each([
    ['malformed JSON', '{', /websocket/i],
    ['API error', '{"type":"error","error":{"message":"unknown voice"}}', /unknown voice/],
  ] as const)(
    'reports %s and starts just one response on retry',
    async (_kind, payload, message) => {
      const p = provider();
      const pending = p.callApi('hi', conversation);
      const ws = await connect();
      ws.emit('message', Buffer.from(payload));
      expect((await pending).error).toMatch(message);
      const retry = await turn(p, conversation);
      expect(retry.events('response.create')).toHaveLength(1);
    },
  );
});

describe('tool rounds', () => {
  const redacted = '{"error":"Tool execution failed"}';
  it.each([
    ['succeeds', async (): Promise<string> => 'shipped', 'shipped'],
    [
      'throws',
      async () => {
        throw new Error('connect ECONNREFUSED /var/secret/db.sock');
      },
      redacted,
    ],
    ['times out', () => new Promise<string>(() => {}), redacted],
  ] as const)(
    'continues and bills both responses when the handler %s',
    async (_, respond, output) => {
      const handler = vi.fn(respond);
      const p = provider({ tools: [chatTool], functionCallHandler: handler, toolCallTimeout: 50 });
      const { pending, ws } = await startResponse(p, 'persistent');
      const toolConfig = { tools: [nativeTool], tool_choice: 'auto' };
      expect(ws.events('session.update')).toMatchObject([{ session: toolConfig }]);
      expect(ws.events('response.create')).toMatchObject([{ response: toolConfig }]);
      ws.receive('response.text.done', { text: 'Checking...' });
      callLookup(ws);
      await vi.advanceTimersByTimeAsync(50);
      expect(handler).toHaveBeenCalledOnce();
      expect(toolOutputs(ws)).toMatchObject([{ call_id: 'call-1', output }]);
      expect(JSON.stringify(ws.sent)).not.toMatch(/ECONNREFUSED|var\/secret/);
      ws.receive('response.text.delta', { delta: 'On the way' });
      ws.receive('response.text.done');
      done(ws);
      const result = await pending;
      expect(result.output).toBe('On the way');
      expect(result.error).toBeUndefined();
      expect(result.metadata).toMatchObject({
        functionCallOccurred: true,
        functionCallResults: [output],
        usageEvents: [toolUsage, usage],
      });
      expect(result.tokenUsage).toEqual({
        total: 19,
        prompt: 12,
        completion: 7,
        cached: 0,
        numRequests: 2,
      });
      // gpt-realtime charges $4 / million text input tokens and $16 / million output tokens.
      expect(result.cost).toBeCloseTo(0.00016, 10);
    },
  );

  it('stops at the iteration cap with the completed results and discards the socket', async () => {
    const handler = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');
    const p = provider({ tools: [nativeTool], functionCallHandler: handler, maxToolIterations: 2 });
    const { pending, ws } = await startResponse(p, 'persistent');
    for (const id of ['one', 'two', 'three']) {
      callLookup(ws, [[id, 'A']]);
      await vi.advanceTimersByTimeAsync(0);
    }
    const result = await pending;
    expect(result.error).toMatch(/maxToolIterations=2/);
    expect(result.tokenUsage).toMatchObject({ numRequests: 3, total: 24 });
    expect(result.cost).toBeCloseTo(0.000204, 10);
    expect(result.metadata).toMatchObject({
      functionCallOccurred: true,
      functionCallResults: ['first', 'second'],
    });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(ws.readyState).not.toBe(Socket.OPEN);
    await expectFreshTurn(p, ws);
  });

  it('executes the final tool calls once with their completed arguments', async () => {
    const handler = vi.fn().mockResolvedValue('shipped');
    const { pending, ws } = await startResponse(
      provider({ functionCallHandler: handler }),
      'direct',
    );
    const item = { type: 'function_call', call_id: 'one', name: 'lookup' };
    ws.receive('response.output_item.added', { item });
    ws.receive('response.done', {
      response: {
        output: [
          { ...item, arguments: '{"order":"A"}' },
          { ...item, call_id: 'two', arguments: '{"order":"B"}' },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(handler.mock.calls).toEqual([
      ['lookup', '{"order":"A"}'],
      ['lookup', '{"order":"B"}'],
    ]);
    finish(ws);
    const result = await pending;
    expect(result.tokenUsage).toMatchObject({ total: usage.total_tokens, numRequests: 2 });
    expect(result.cost).toBeUndefined();
  });

  it.each(modes)('times out if the %s follow-up never arrives', async (mode) => {
    const p = provider({ functionCallHandler: async () => 'shipped', websocketTimeout: 50 });
    const { pending, ws } = await startResponse(p, mode);
    const outcome = pending.catch((err: Error) => ({ error: err.message }));
    callLookup(ws);
    await vi.advanceTimersByTimeAsync(50);
    expect(ws.events('response.create')).toHaveLength(2);
    expect(await Promise.race([outcome, 'still waiting'])).toMatchObject({
      error: expect.stringMatching(/timed out/i),
    });
  });

  it.each(modes)(
    'pauses the %s timeout during a slow handler and returns its audio follow-up',
    async (mode) => {
      const held = createDeferred<string>();
      const handler = async (name: string, args: string) =>
        `${name} ${JSON.parse(args).order} ${await held.promise}`;
      const p = provider({
        functionCallHandler: handler,
        websocketTimeout: 50,
        toolCallTimeout: 500,
        modalities: ['audio'],
        output_audio_format: 'g711_ulaw',
      });
      const { pending, ws } = await startResponse(p, mode);
      ws.receive('conversation.item.done', { item: { id: 'user-1', role: 'user' } });
      await vi.advanceTimersByTimeAsync(40);
      ws.receive('response.output_audio.delta', { item_id: 'interim', delta: 'AQI=' });
      ws.receive('response.output_audio.done', { item_id: 'interim' });
      callLookup(ws, [
        ['call-1', 'A'],
        ['call-2', 'B'],
      ]);
      await vi.advanceTimersByTimeAsync(150);
      expect(toolOutputs(ws)).toEqual([]);
      held.resolve('shipped');
      await vi.advanceTimersByTimeAsync(40);
      expect(toolOutputs(ws)).toMatchObject([
        { call_id: 'call-1', output: 'lookup A shipped' },
        { call_id: 'call-2', output: 'lookup B shipped' },
      ]);
      expect(ws.sent.slice(-3).map((event) => event.type)).toEqual([
        'conversation.item.create',
        'conversation.item.create',
        'response.create',
      ]);
      expect(ws.events('response.create')).toHaveLength(2);
      ws.receive('response.output_audio.delta', { item_id: 'reply', delta: 'AwQ=' });
      ws.receive('response.output_audio.done', { item_id: 'reply' });
      ws.receive('response.output_audio_transcript.delta', { delta: 'On the way' });
      ws.receive('response.output_audio_transcript.done', { transcript: 'On the way' });
      const billed = { ...usage, input_token_details: { text_tokens: 7, cached_tokens: 2 } };
      done(ws, billed);
      const result = await pending;
      expect(result.tokenUsage).toMatchObject({ cached: 2, total: 19, numRequests: 2 });
      if (mode !== 'client-secret') {
        // Ten fresh text inputs, two cached at $0.40/M and seven text outputs.
        expect(result.cost).toBeCloseTo(0.0001528, 10);
      }
      expect(result).toMatchObject({
        output: expect.stringContaining('On the way'),
        metadata: {
          usageEvents: [toolUsage, billed],
          audio: { format: 'g711_ulaw', data: 'AwQ=', transcript: 'On the way' },
        },
      });
    },
  );

  it('does not send a pending tool result to a replacement connection', async () => {
    const held = createDeferred<string>();
    const handler = vi.fn(() => held.promise);
    const p = provider({ functionCallHandler: handler });
    const first = await startResponse(p, 'persistent');
    callLookup(first.ws, [
      ['call-1', 'A'],
      ['call-2', 'B'],
    ]);
    first.ws.disconnect(1006, 'interrupted');
    expect((await first.pending).error).toContain('1006');
    expect(vi.getTimerCount()).toBe(0);

    const next = await startResponse(p, 'persistent');
    held.resolve('previous result');
    await vi.advanceTimersByTimeAsync(0);
    expect(toolOutputs(next.ws)).toEqual([]);
    expect(handler).toHaveBeenCalledOnce();
    finish(next.ws);
    expect((await next.pending).output).toBe('ok');
    p.cleanup();
  });

  it('scopes a prompt handler to its own concurrent turn', async () => {
    const p = provider({ functionCallHandler: async () => 'default' });
    const override = p.callApi(
      'first',
      context(undefined, { functionCallHandler: async () => 'first' }),
    );
    const ordinary = p.callApi('second');
    for (const [index, ws] of sockets.entries()) {
      await connect(ws);
      await acknowledge(ws);
      callLookup(ws);
      await vi.advanceTimersByTimeAsync(0);
      expect(toolOutputs(ws)).toMatchObject([{ output: index === 0 ? 'first' : 'default' }]);
      finish(ws);
    }
    await Promise.all([override, ordinary]);
  });

  it('fails a direct turn if the connection closes during the follow-up', async () => {
    const { pending, ws } = await startResponse(
      provider({ functionCallHandler: async () => 'shipped' }),
      'direct',
    );
    callLookup(ws);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.events('response.create')).toHaveLength(2);
    ws.disconnect(1006, 'aborted');
    await expect(pending).resolves.toMatchObject({ error: expect.stringContaining('1006') });
  });

  it('allows a full response window after loading tool definitions', async () => {
    const held = createDeferred<unknown[]>();
    vi.spyOn(util, 'maybeLoadToolsFromExternalFile').mockReturnValue(held.promise);
    const pending = provider({ tools: [chatTool], websocketTimeout: 50 }).callApi(
      'hi',
      conversation,
    );
    const ws = await connect();
    await vi.advanceTimersByTimeAsync(40);
    expect(ws.sent).toEqual([]);
    held.resolve([chatTool]);
    await vi.advanceTimersByTimeAsync(40);
    expect(ws.events('session.update')).toMatchObject([{ session: { tools: [nativeTool] } }]);
    await acknowledge(ws);
    finish(ws);
    await expect(pending).resolves.toMatchObject({ output: 'ok' });
  });

  it('sends nothing and releases timers when tool configuration times out', async () => {
    vi.spyOn(util, 'maybeLoadToolsFromExternalFile').mockReturnValue(new Promise(() => {}));
    const pending = provider({ tools: [chatTool], websocketTimeout: 50 }).callApi(
      'hi',
      conversation,
    );
    const ws = await connect();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(50);
    expect((await pending).error).toContain('tool configuration timed out after 50ms');
    expect(ws.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['direct', 'persistent'])(
    'reports a missing %s tool file after delayed OPEN',
    async (mode) => {
      const pending = provider({
        tools: 'file://missing-tools.yaml' as unknown as unknown[],
      }).callApi('hi', mode === 'persistent' ? conversation : undefined);
      const ws = await connect();
      expect((await pending).error).toMatch(/File does not exist.*missing-tools.yaml/);
      expect(ws.sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      if (mode === 'direct') {
        expect(ws.readyState).not.toBe(Socket.OPEN);
      }
    },
  );
});

describe('handshake and reuse', () => {
  it.each([
    ['direct', 'gpt-transcribe'],
    ['persistent', 'gpt-realtime-2.1'],
    ['client-secret', 'gpt-live-transcribe'],
  ] as const)('exchanges legacy frames with a %s gateway for %s', async (mode, model) => {
    vi.useRealTimers();
    vi.mocked(WebSocket).mockReset();
    const { server, origin } = await websocketPeer();
    const connected = once(server, 'connection');
    const requests: string[] = [];
    server.once('connection', (peer) => {
      const send = (type: string, fields: object = {}) =>
        peer.send(JSON.stringify({ type, ...fields }));
      send('session.ready');
      peer.on('message', (bytes, binary) => {
        const { type } = JSON.parse(bytes.toString());
        requests.push(binary ? 'binary' : type);
        if (type === 'conversation.item.create') {
          send('conversation.item.created', { item: { role: 'user', id: 'msg-1' } });
        } else if (type === 'response.create') {
          send('response.created', { response: { id: 'resp-1' } });
          send('response.text.delta', { delta: 'legacy ' });
          send('response.text.delta', { delta: 'reply' });
          send('response.text.done');
          send('response.done', { response: { status: 'completed' } });
        }
      });
    });
    const p = provider(
      {
        apiBaseUrl: origin + '/v1?api_key=tenant',
        headers: { 'api-key': 'gateway-key' },
        websocketTimeout: 2000,
      },
      model,
    );
    const secret = mode === 'client-secret';
    const result = secret
      ? await p.webSocketRequest('a&b', 'hi')
      : await p.callApi('hi', mode === 'persistent' ? conversation : undefined);
    expect(result).toMatchObject({
      output: 'legacy reply',
      tokenUsage: { prompt: 0, completion: 0, total: 0, numRequests: 1 },
      metadata: { messageId: 'msg-1', responseId: 'resp-1' },
    });
    const [, req] = await connected;
    expect(req.url).toBe(
      secret
        ? '/v1/realtime/socket?api_key=tenant&client_secret=a%26b'
        : '/v1/realtime?api_key=tenant&model=' + model,
    );
    expect(req.headers).toMatchObject({ origin, 'api-key': 'gateway-key' });
    expect(req.headers['openai-safety-identifier']).toBeUndefined();
    expect(req.headers.authorization).toBe(secret ? undefined : 'Bearer fixture-key');
    const events = ['conversation.item.create', 'response.create'];
    expect(requests).toEqual(secret ? events : ['session.update', ...events]);
    if (mode === 'persistent') {
      expect(server.clients.size).toBe(1);
    }
    p.cleanup();
    await vi.waitFor(() => expect(server.clients.size).toBe(0), { interval: 5 });
  });

  it.each([
    ['https://example.openai.azure.com/openai/v1', false],
    ['http://localhost/azure/openai/v1', true],
  ] as const)(
    'suppresses bearer credentials on Azure API-key connections to %s',
    async (apiBaseUrl, azureApiKeyAuth) => {
      const headers = { 'api-key': 'azure-key', authorization: 'Bearer stale-token' };
      const ws = await turn(provider({ apiBaseUrl, azureApiKeyAuth, headers }));
      expect(ws.headers.get('api-key')).toBe('azure-key');
      expect(ws.headers.has('Authorization')).toBe(false);
    },
  );

  const safetyHeader = 'OpenAI-Safety-Identifier';
  const handshakeValues = (name: string) => sockets.map((ws) => ws.headers.get(name));

  it.each(['config', 'header'])(
    'isolates concurrent prompt safety identifiers via %s',
    async (source) => {
      const p = provider({
        apiBaseUrl: 'https://gateway.example/v1?api_key=tenant',
        safety_identifier: 'provider-user',
        headers:
          source === 'header'
            ? { 'OPENAI-SAFETY-IDENTIFIER': 'header-user', 'api-key': 'gateway-key' }
            : undefined,
      });
      const ids = ['first-user', 'second-user'];
      const pending = ids.map((value) => {
        const config =
          source === 'header'
            ? { headers: { 'openai-safety-identifier': value } }
            : { safety_identifier: value };
        return p.callApi(value, context(undefined, config));
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      for (const ws of sockets) {
        if (source === 'header') {
          expect(ws.headers.get('api-key')).toBe('gateway-key');
          expect(ws.headers.get('Authorization')).toBe('Bearer fixture-key');
        }
        const id = ws.headers.get(safetyHeader) ?? 'anonymous';
        await connect(ws);
        expect(JSON.stringify(ws.sent)).not.toContain('safety_identifier');
        expect(ws.events('conversation.item.create')).toMatchObject([
          { item: { content: [{ text: id }] } },
        ]);
        await acknowledge(ws);
        finish(ws, id);
      }
      expect((await Promise.all(pending)).map((result) => result.output)).toEqual(ids);
      const value = source === 'header' ? 'header-user' : 'provider-user';
      const next = await turn(p);
      expect(next.url).toBe('wss://gateway.example/v1/realtime?api_key=tenant&model=gpt-realtime');
      expect(next.headers.get(safetyHeader)).toBe(value);
      const { pending: reply, ws } = await startResponse(p, 'client-secret');
      expect(ws.url).toMatch(/^wss:\/\/gateway\.example\//);
      expect(ws.headers.get('origin')).toBe('https://gateway.example');
      expect(ws.headers.get(safetyHeader)).toBe(value);
      expect(JSON.stringify(ws.sent)).not.toContain('safety_identifier');
      finish(ws);
      await expect(reply).resolves.toMatchObject({ output: 'ok' });
    },
  );

  it.each(['prompt', 'provider', 'overridden'])(
    'uses effective %s safety identifiers for persistent reuse',
    async (source) => {
      const headers =
        source === 'overridden' ? { 'openai-safety-identifier': 'header-user' } : undefined;
      const p = provider({ headers });
      for (const safety_identifier of ['first-user', 'first-user', 'second-user', undefined]) {
        if (source === 'prompt') {
          await turn(p, context('conversation', { safety_identifier }));
        } else {
          p.config.safety_identifier = safety_identifier;
          await turn(p, conversation);
        }
      }
      expect(handshakeValues(safetyHeader)).toEqual(
        source === 'overridden' ? ['header-user'] : ['first-user', 'second-user', null],
      );
      expect(sockets.filter((ws) => ws.readyState === Socket.OPEN)).toHaveLength(1);
    },
  );

  it.each([
    ['Authorization', false, ['first', 'second', 'Bearer fixture-key']],
    ['api-key', false, ['first', 'second', null]],
    ['X-Tenant', false, ['first', 'second', null]],
    ['Authorization', true, [null]],
  ] as const)(
    'reconnects only for changes in effective %s (Azure: %s)',
    async (name, azureApiKeyAuth, expected) => {
      const p = provider({
        safety_identifier: 'same-user',
        azureApiKeyAuth,
        headers: azureApiKeyAuth ? { 'api-key': 'gateway-key' } : undefined,
      });
      for (const headers of [
        { [name]: 'first', 'X-Static': 'same' },
        { 'x-static': 'same', [name.toLowerCase()]: 'first' },
        { [name]: 'second', 'X-Static': 'same' },
        { 'X-Static': 'same' },
      ]) {
        await turn(p, context('conversation', { headers }));
      }
      expect(handshakeValues(name)).toEqual(expected);
      if (name === 'api-key') {
        expect(sockets[0].headers.get('Authorization')).toBe('Bearer fixture-key');
      }
      expect(sockets.filter((ws) => ws.readyState === Socket.OPEN)).toHaveLength(1);
    },
  );
});
