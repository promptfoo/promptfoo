import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { OpenAiLiveProvider } from '../../../src/providers/openai/live';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { connect, type Socket, sockets } from './realtimeSocket';

import type {
  LiveDelegationHandler,
  LiveFunctionCallHandler,
  OpenAiLiveOptions,
} from '../../../src/providers/openai/liveTypes';

const lookupDelegation: OpenAiLiveOptions['delegation'] = {
  type: 'responses',
  responses: {
    model: 'gpt-4.1-mini',
    tools: [{ type: 'function', name: 'lookup', parameters: {}, strict: false }],
  },
};

const responsesConfig = {
  delegation: { type: 'responses', responses: { model: 'gpt-4.1-mini' } },
} as const;

const cancelledAppend = {
  type: 'invalid_request_error',
  code: 'append_cancelled',
  message: 'Pending append cancelled.',
};

const moderationBlocked = {
  type: 'invalid_request_error',
  code: 'moderation_blocked',
  message: 'Assistant audio was interrupted by moderation.',
};

const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

vi.mock('ws', async () => ({ default: (await import('./realtimeSocket')).Socket }));

const provider = (config: OpenAiLiveOptions = {}, model = 'gpt-live-1') =>
  new OpenAiLiveProvider(model, {
    config: {
      apiKey: 'fixture-key',
      responseWindowMs: 100,
      websocketTimeout: 200,
      closeTimeoutMs: 100,
      ...config,
    },
  });

function instructionId(socket: Socket) {
  return socket.events('session.instructions.append')[0].event_id;
}
function commentaryId(socket: Socket) {
  return socket.events('session.commentary.append')[0].event_id;
}
function acknowledgeInstruction(socket: Socket) {
  socket.receive('session.instructions.appended', { client_event_id: instructionId(socket) });
}

function start(socket: Socket, { id = 'live_fixture', ack = true } = {}) {
  socket.receive('session.started', { session: { id } });
  if (ack && socket.events('session.instructions.append').length) {
    acknowledgeInstruction(socket);
  }
}

async function open(p: OpenAiLiveProvider, overrides?: OpenAiLiveOptions, prompt = 'Hi') {
  const result = p.callApi(prompt, overrides && promptContext(overrides));
  const socket = await connect();
  const finish = (seconds?: number) => {
    closed(socket, seconds);
    return result;
  };
  return { result, socket, finish };
}
async function capture(config: OpenAiLiveOptions = {}, prompt = 'Hi') {
  const session = await open(provider(config), undefined, prompt);
  start(session.socket);
  return session;
}
function captureTools(handler: LiveFunctionCallHandler, maxToolIterations?: number) {
  return capture({ delegation: lookupDelegation, functionCallHandler: handler, maxToolIterations });
}
async function handshake(p: OpenAiLiveProvider, overrides?: OpenAiLiveOptions) {
  const { finish, socket } = await open(p, overrides);
  start(socket);
  text(socket);
  expect((await finish()).error).toBeUndefined();
  return { url: socket.url, headers: socket.options.headers };
}

function text(socket: Socket, delta = 'Hello', role = 'output', start_ms = 0, end_ms = 10) {
  socket.receive(`session.${role}_transcript.delta`, { delta, start_ms, end_ms });
}
function closed(socket: Socket, seconds = 12) {
  const reason = socket.sent.some((event) => event.type === 'session.close')
    ? 'close_requested'
    : 'remote_hangup';
  socket.receive('session.closed', { reason, usage: { seconds } });
}
function backend(socket: Socket, event: object, delegation_id = 'delegation_1') {
  socket.receive('response.event', { delegation_id, event });
}
function responseCreated(socket: Socket, id = 'resp_1') {
  backend(socket, { type: 'response.created', response: { id } });
}
function responseCompleted(socket: Socket, fields: object = {}) {
  backend(socket, { type: 'response.completed', response: { id: 'resp_1', ...fields } });
}
function functionCallDone(socket: Socket, item = functionCall('call_1'), response_id?: string) {
  backend(socket, { type: 'response.output_item.done', item, response_id });
}
function delegateResponses(socket: Socket, response_id = 'resp_1', id = 'delegation_1') {
  socket.receive('session.delegation.created', {
    delegation: { id, target: 'responses', response_id },
  });
}
function apiError(socket: Socket, error: object) {
  socket.receive('error', { error });
}
async function expectRejectedBeforeConnect(
  result: ReturnType<OpenAiLiveProvider['callApi']>,
  error: string,
) {
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(0);
  expect((await result).error).toContain(error);
}

async function failedHandshake(config: OpenAiLiveOptions, statusCode: number, message: string) {
  const result = provider(config).callApi('Hi');
  await vi.advanceTimersByTimeAsync(0);
  const response = Object.assign(new PassThrough(), { statusCode });
  response.end(JSON.stringify({ error: { message } }));
  sockets.at(-1)!.emit('unexpected-response', {}, response);
  return result;
}
function clientDelegation(socket: Socket, id: string, offset_ms = 0) {
  socket.receive('session.delegation.created', {
    offset_ms,
    delegation: { id, target: 'client' },
  });
}
const delegationResults = (socket: Socket) =>
  socket.events('session.commentary.append').filter((event) => event.delegation_id !== null);
async function pendingOrderReply() {
  const session = await capture({ delegationHandler: async () => 'The order shipped.' });
  clientDelegation(session.socket, 'd', 5);
  await vi.advanceTimersByTimeAsync(0);
  return { ...session, commandId: delegationResults(session.socket)[0].event_id };
}
const functionCall = (id: string) => ({
  type: 'function_call',
  call_id: id,
  name: 'lookup',
  arguments: '{}',
});

const audioPrompt = (audio: Buffer) =>
  JSON.stringify([
    {
      role: 'user',
      content: [
        { type: 'input_audio', input_audio: { data: audio.toString('base64'), format: 'pcm16' } },
      ],
    },
  ]);
const eventId = expect.stringMatching(/\S/);
const promptContext = (config: OpenAiLiveOptions) => ({
  vars: {},
  prompt: { raw: 'Hi', label: 'Hi', config },
});

describe('OpenAiLiveProvider', () => {
  let restoreEnv: () => void;
  beforeEach(() => {
    restoreEnv = mockProcessEnv({ TMP: tmpdir() }, { clear: true });
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    sockets.length = 0;
  });
  afterEach(() => {
    restoreEnv();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['gpt-live-transcribe', 'gpt-live-transcribe-2026-08-25'])(
    'rejects direct construction with transcription-only model %s',
    (model) => {
      expect(() => new OpenAiLiveProvider(model)).toThrow('Realtime transcription sessions');
      expect(sockets).toHaveLength(0);
    },
  );

  it.each(['gpt-realtime-1.5', 'gpt-5.6-terra'])(
    'rejects non-Live model %s on the resolved official endpoint',
    async (model) => {
      const p = new OpenAiLiveProvider(model, {
        config: { apiKey: 'fixture-key', apiBaseUrl: 'https://gateway.example/v1' },
      });
      const result = p.callApi('Hi', promptContext({ apiBaseUrl: 'https://api.openai.com/v1' }));
      await expectRejectedBeforeConnect(result, 'requires a gpt-live-* model');
    },
  );

  it.each(['gateway-voice', 'gpt-realtime-1.5'])(
    'allows custom gateway model %s after a prompt endpoint override',
    async (model) => {
      const p = new OpenAiLiveProvider(model, { id: 'custom', config: { apiKey: 'fixture-key' } });
      expect(p.id()).toBe('custom');
      const { finish, socket } = await open(p, { apiBaseUrl: 'https://gateway.example/v1' });
      expect(socket.sent[0]).toMatchObject({ session: { model } });
      start(socket);
      text(socket);
      expect((await finish()).error).toBeUndefined();
    },
  );

  it.each(['response.created', 'response.completed'])(
    'rejects a completed response ID reused by another delegation in %s',
    async (type) => {
      const { finish, socket } = await capture({ delegation: lookupDelegation });
      text(socket);
      delegateResponses(socket);
      responseCreated(socket);
      responseCompleted(socket);
      backend(socket, { type, response: { id: 'resp_1' } }, 'unrelated');
      expect((await finish()).error).toBe('GPT-Live backend response changed delegation.');
    },
  );

  it('withholds costs for a response that never gets a matching delegation', async () => {
    const { finish, socket } = await capture(responsesConfig);
    text(socket);
    responseCreated(socket);
    responseCompleted(socket, { usage });
    await vi.advanceTimersByTimeAsync(100);
    const response = await finish();
    expect(response.error).toContain('without a matching delegation');
    expect(response.cost).toBeUndefined();
    expect(response.metadata?.backendCost).toBeUndefined();
    expect(response.tokenUsage).toMatchObject({ numRequests: 2, total: 15 });
  });

  it.each([
    [
      'wrong response',
      (socket: Socket) => delegateResponses(socket, 'other'),
      'delegation response ID',
    ],
    [
      'wrong delegation',
      (socket: Socket) => delegateResponses(socket, 'resp_1', 'other'),
      'backend work pending',
    ],
    ['missing notice', () => {}, 'backend work pending'],
    [
      'late function',
      (socket: Socket) => {
        functionCallDone(socket, functionCall('call_2'));
        delegateResponses(socket);
      },
      'without a backend response',
    ],
    [
      'notice after close',
      async (socket: Socket) => {
        await vi.advanceTimersByTimeAsync(100);
        delegateResponses(socket);
      },
      'backend work pending',
    ],
  ] as const)('never runs early function calls with %s', async (_case, notice, error) => {
    const handler = vi.fn().mockResolvedValue('result');
    const { finish, socket } = await captureTools(handler);
    text(socket);
    responseCreated(socket);
    functionCallDone(socket);
    responseCompleted(socket);
    await notice(socket);
    expect((await finish()).error).toContain(error);
    expect(handler).not.toHaveBeenCalled();
    expect(socket.events('response.item.create')).toEqual([]);
    expect(socket.events('response.create')).toEqual([]);
  });

  const longId = '🙂'.repeat(64) + 'x';
  it.each([
    ['empty', ''],
    ['oversized', longId],
  ])('rejects an %s session ID before sending input', async (_case, id) => {
    const { finish, socket } = await open(provider());
    start(socket, { id });
    const response = await finish();
    expect(response.error).toContain('Invalid GPT-Live session startup');
    expect(response.sessionId).toBeUndefined();
    expect(socket.sent).toEqual([expect.objectContaining({ type: 'session.start' })]);
  });

  it.each([
    [
      'empty delegation ID',
      (socket: Socket) => delegateResponses(socket, 'resp_1', ''),
      'delegation event',
    ],
    [
      'oversized delegation ID',
      (socket: Socket) => delegateResponses(socket, 'resp_1', longId),
      'delegation event',
    ],
    [
      'oversized response ID',
      (socket: Socket) => delegateResponses(socket, longId),
      'delegation event',
    ],
    [
      'empty envelope ID',
      (socket: Socket) => backend(socket, { type: 'response.created', response: { id: 'r' } }, ''),
      'Responses envelope',
    ],
    ['empty response ID', (socket: Socket) => responseCreated(socket, ''), 'backend response'],
  ] as const)('rejects an %s before retention', async (_case, send, error) => {
    const { finish, socket } = await capture(responsesConfig);
    send(socket);
    const response = await finish();
    expect(response.error).toContain('Invalid GPT-Live ' + error);
    expect(JSON.stringify(response)).not.toContain(longId);
  });

  it('rejects a delegation notice that contradicts an already active response', async () => {
    const { finish, socket } = await capture({ delegation: lookupDelegation });
    text(socket);
    responseCreated(socket);
    delegateResponses(socket, 'resp_2');
    responseCompleted(socket);
    expect((await finish()).error).toBe('Invalid GPT-Live delegation response ID.');
  });

  it.each(['', longId, { trim: (): string => 'model' }, null])(
    'rejects an invalid configured backend model before connecting (%j)',
    async (model) => {
      const result = provider({
        delegation: { type: 'responses', responses: { model: model as string } },
      }).callApi('Hi');
      await expectRejectedBeforeConnect(result, 'backend model');
    },
  );

  it('accepts a configured backend model at the UTF-8 byte limit', async () => {
    const model = '🙂'.repeat(64);
    const { socket, finish } = await capture({
      delegation: { type: 'responses', responses: { model } },
    });
    expect(socket.sent[0]).toMatchObject({ session: { delegation: { responses: { model } } } });
    text(socket);
    expect((await finish()).error).toBeUndefined();
  });

  it('redacts protocol metadata only after raw response correlation and billing', async () => {
    const secret = 'gpt-4.1-mini';
    const delegationId = `delegation-${secret}`;
    const responseId = `response-${secret}`;
    const { finish, socket } = await open(
      provider({
        apiKey: secret,
        delegation: { type: 'responses', responses: { model: 'gpt-4.1', service_tier: 'default' } },
      }),
    );
    start(socket, { id: `session-${secret}` });
    text(socket);
    delegateResponses(socket, responseId, delegationId);
    backend(socket, { type: 'response.created', response: { id: responseId } }, delegationId);
    backend(
      socket,
      {
        type: 'response.completed',
        response: { id: responseId, model: secret, service_tier: 'priority', usage },
      },
      delegationId,
    );
    const response = await finish();
    expect(response.error).toBeUndefined();
    // 12 seconds of voice plus priority gpt-4.1-mini at $0.70/$2.80 per million.
    expect(response.cost).toBeCloseTo(0.010021, 10);
    expect(response.sessionId).toBe('session-[REDACTED]');
    expect(response.metadata?.delegations[0].id).toBe('delegation-[REDACTED]');
    expect(response.metadata?.backendResponses[0]).toMatchObject({
      id: 'response-[REDACTED]',
      model: '[REDACTED]',
    });
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('redacts credential echoes in close reasons and the resulting error', async () => {
    const { result, socket } = await capture();
    text(socket);
    socket.receive('session.closed', { reason: 'fixture-key', usage: { seconds: 12 } });
    const response = await result;
    expect(response.error).toBe('GPT-Live session ended: [REDACTED].');
    expect(response.metadata?.closeReason).toBe('[REDACTED]');
    expect(JSON.stringify(response)).not.toContain('fixture-key');
  });

  it.each([500, 1200])(
    'retains audio during a %ims wait for the opening acknowledgment',
    async (waitMs) => {
      const { finish, socket } = await open(
        provider({ websocketTimeout: 2000, responseWindowMs: 200 }),
      );
      start(socket, { ack: false });
      const delta = Buffer.alloc(4800, 1).toString('base64');
      // Each chunk covers 100 ms, including the wait before the response window.
      for (let elapsed = 0; elapsed < waitMs + 200; elapsed += 100) {
        if (elapsed === waitMs) {
          acknowledgeInstruction(socket);
          text(socket, ' Paris.');
        }
        socket.receive('session.output_audio.delta', { delta });
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(socket.sent.at(-1)?.type).toBe('session.close');
      socket.receive('session.output_audio.delta', { delta });
      const response = await finish(2);
      expect(response.error).toBeUndefined();
      expect(response.output).toBe(' Paris.');
      expect(Buffer.from(response.audio!.data!, 'base64')).toHaveLength(44 + (waitMs + 200) * 48);
      expect(response.cost).toBeCloseTo((2 * 0.05) / 60, 8);
    },
  );

  it('keeps a final chunk that crosses the recorded capture end during delegation', async () => {
    // A 50 ms clip plus the 100 ms response window rounds up to eight 20 ms frames.
    const { finish, socket } = await capture(responsesConfig, audioPrompt(Buffer.alloc(2400)));
    const delta = Buffer.alloc(4800, 1).toString('base64');
    socket.receive('session.output_audio.delta', { delta });
    await vi.advanceTimersByTimeAsync(40);
    delegateResponses(socket);
    responseCreated(socket);
    responseCompleted(socket, { usage });
    await vi.advanceTimersByTimeAsync(60);
    socket.receive('session.output_audio.delta', { delta });
    text(socket, ' It shipped.');
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.events('session.input_audio.append')).toHaveLength(8);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    const response = await finish(1);
    expect(response.error).toBeUndefined();
    expect(response.output).toBe(' It shipped.');
    expect(response.metadata?.delegations).toHaveLength(1);
    expect(response.metadata?.backendResponses).toHaveLength(1);
    expect(Buffer.from(response.audio!.data!, 'base64')).toHaveLength(44 + 200 * 48);
    expect(response.cost).toBeTypeOf('number');
  });

  it.each([
    { elapsed: 0, frames: 1, ack: false },
    { elapsed: 900, frames: 46, ack: false },
    { elapsed: 900, frames: 46, ack: true },
  ])(
    'rejects audio over one second ahead at $elapsed ms (acknowledged: $ack)',
    async ({ elapsed, frames, ack }) => {
      const { result, socket } = await open(
        provider({
          websocketTimeout: 1000,
          audio: { format: { type: 'audio/pcmu', rate: 8_000 } },
        }),
      );
      start(socket, { ack: false });
      await vi.advanceTimersByTimeAsync(elapsed);
      if (ack) {
        acknowledgeInstruction(socket);
      }
      expect(socket.events('session.input_audio.append')).toHaveLength(frames);
      socket.receive('session.output_audio.delta', {
        delta: Buffer.alloc(8 * (frames * 20 + 1000) + 1).toString('base64'),
      });
      expect(socket.readyState).toBe(3);
      const response = await result;
      expect(response.error).toBe('GPT-Live audio exceeded the capture limit.');
      expect(response.audio).toBeUndefined();
    },
  );

  it('rejects a tool continuation while its handler is still preparing results', async () => {
    const held = createDeferred<string>();
    const handler = vi
      .fn()
      .mockResolvedValue('unsolicited result')
      .mockReturnValueOnce(held.promise);
    const { result, socket } = await captureTools(handler);
    delegateResponses(socket);
    for (const id of ['resp_1', 'resp_2']) {
      responseCreated(socket, id);
      functionCallDone(socket, functionCall(`call_${id}`));
      responseCompleted(socket, { id });
      await vi.advanceTimersByTimeAsync(0);
    }
    closed(socket);
    held.resolve('late result');
    await vi.advanceTimersByTimeAsync(0);
    const response = await result;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(socket.events('response.item.create')).toHaveLength(0);
    expect(socket.events('response.create')).toHaveLength(0);
    expect(response.error).toContain('no continuation was requested');
  });

  it('accepts opaque headers with authentication disabled and redacts their values in diagnostics', async () => {
    const config = {
      apiKey: undefined,
      apiBaseUrl: 'http://gateway.example/v1',
      headers: { 'X-Session-Access': 'gateway-secret' },
    };
    await expectRejectedBeforeConnect(provider(config).callApi('Hi'), 'API key is not set');
    const { finish, socket } = await capture({ ...config, apiKeyRequired: false });
    expect(socket.options.headers).toEqual(config.headers);
    apiError(socket, {
      client_event_id: 'id-gateway-secret',
      code: 'code-gateway-secret',
      type: 'type-gateway-secret',
      message: 'Invalid gateway-secret',
    });
    const response = await finish();
    expect(response.error).toContain('Invalid [REDACTED]');
    expect(response.metadata?.apiErrors).toMatchObject([
      { clientEventId: 'id-[REDACTED]', code: 'code-[REDACTED]', type: 'type-[REDACTED]' },
    ]);
    expect(JSON.stringify(response)).not.toContain('gateway-secret');
  });

  it('does not resend moderated commentary when another pending handler finishes', async () => {
    const firstResult = createDeferred<string>();
    const secondResult = createDeferred<string>();
    const handler = vi
      .fn()
      .mockReturnValueOnce(firstResult.promise)
      .mockReturnValueOnce(secondResult.promise);
    const { finish, socket } = await capture({ delegationHandler: handler });
    text(socket);
    clientDelegation(socket, 'first');
    clientDelegation(socket, 'second');
    expect(delegationResults(socket)).toHaveLength(0);
    firstResult.resolve('first result');
    await vi.advanceTimersByTimeAsync(0);
    const first = delegationResults(socket)[0];
    apiError(socket, { code: 'moderation_blocked', client_event_id: first.event_id });
    secondResult.resolve('second result');
    await vi.advanceTimersByTimeAsync(0);
    const appends = delegationResults(socket);
    expect(appends.map((event) => event.delegation_id)).toEqual(['first', 'second']);
    socket.receive('session.commentary.appended', { client_event_id: appends[1].event_id });
    const response = await finish();
    expect(response.error).toBeUndefined();
    expect(response.isRefusal).toBe(true);
  });

  it.each([
    { type: 'session.input_transcript.delta', delta: 'EARLY', start_ms: 0, end_ms: 10 },
    { type: 'session.output_transcript.delta', delta: 'EARLY', start_ms: 0, end_ms: 10 },
    { type: 'session.output_audio.delta', delta: 'AQI=' },
    { type: 'session.usage.updated', usage: { seconds: 12 } },
    { type: 'session.closed', reason: 'content', usage: { seconds: 1 } },
    {
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'early', target: 'client' },
    },
    {
      type: 'response.event',
      delegation_id: 'early',
      event: { type: 'response.created', response: { id: 'r' } },
    },
  ])('rejects $type before session.started', async (event) => {
    const handler = vi.fn();
    const { finish, socket } = await open(
      provider(event.type === 'response.event' ? responsesConfig : { delegationHandler: handler }),
    );
    socket.receive(event.type, event);
    start(socket);
    const response = await finish();
    expect(response.error).toContain('before session.started');
    expect(response.output).toBe('');
    expect(response.audio).toBeUndefined();
    expect(response.metadata?.inputTranscript).toBe('');
    expect(response.metadata?.voiceSeconds).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects a close acknowledgment when no close was requested', async () => {
    const { result, socket } = await capture();
    text(socket);
    socket.receive('session.closed', { reason: 'close_requested', usage: { seconds: 1 } });
    expect((await result).error).toContain('without a close request');
  });

  it('rejects an unsolicited backend response after its delegation finished', async () => {
    const handler = vi.fn().mockResolvedValue('result');
    const { finish, socket } = await captureTools(handler);
    responseCreated(socket);
    responseCompleted(socket);
    responseCreated(socket, 'unsolicited');
    functionCallDone(socket);
    responseCompleted(socket, { id: 'unsolicited' });
    expect((await finish()).error).toContain('already completed');
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([longId, { untrusted: 'model' }])(
    'rejects invalid backend model metadata (%j)',
    async (model) => {
      const { finish, socket } = await capture({ delegation: lookupDelegation });
      responseCreated(socket);
      responseCompleted(socket, { model });
      const response = await finish();
      expect(response.error).toContain('Invalid GPT-Live backend model');
      expect(response.metadata?.backendResponses).toHaveLength(0);
    },
  );

  it('keeps a capture empty when the first answer arrives after close', async () => {
    const { finish, socket } = await capture();
    await vi.advanceTimersByTimeAsync(100);
    text(socket, 'late');
    socket.receive('session.output_audio.delta', { delta: 'AQI=' });
    const response = await finish();
    expect(response.output).toBe('');
    expect(response.audio).toBeUndefined();
    expect(response.error).toContain('no transcript or audio');
  });

  it.each<[OpenAiLiveOptions, string]>([
    [{ apiBaseUrl: 'file:///tmp/live' }, 'GPT-Live session URL'],
    [{ apiBaseUrl: 'https://gateway.example/v1#tenant' }, 'GPT-Live session URL'],
    [{ apiBaseUrl: 'https://gateway.example/v1?api-key=secret' }, 'do not accept query parameters'],
    [{ responseWindowMs: 0 }, 'responseWindowMs'],
  ])('rejects prompt configuration %j before opening a socket', async (config, error) => {
    await expectRejectedBeforeConnect(provider().callApi('Hi', promptContext(config)), error);
  });

  it.each([undefined, 'resp_1'])(
    'bills a completed response whose delegation arrives during finalization (%s)',
    async (response_id) => {
      const { finish, socket } = await capture({ ...responsesConfig, cost: 0.02 });
      responseCreated(socket);
      responseCompleted(socket, { usage });
      text(socket);
      await vi.advanceTimersByTimeAsync(100);
      socket.receive('session.delegation.created', {
        delegation: { id: 'delegation_1', target: 'responses', response_id },
      });
      const response = await finish();
      expect(response.error).toBeUndefined();
      expect(response.cost).toBeCloseTo(0.31);
      expect(response.metadata?.backendCost).toBeCloseTo(0.3);
      expect(response.metadata?.delegations).toHaveLength(1);
      expect(response.tokenUsage).toMatchObject({ numRequests: 2, total: 15 });
    },
  );

  it.each([
    ['empty ID', [{ call_id: '' }], 'Invalid'],
    ['empty name', [{ name: '' }], 'Invalid'],
    ['oversized ID', [{ call_id: longId }], 'Invalid'],
    ['oversized name', [{ name: longId }], 'Invalid'],
    ['non-string arguments', [{ arguments: {} }], 'Invalid'],
    ['oversized arguments', [{ arguments: 'x'.repeat(1_048_577) }], 'payload limit'],
    [
      'aggregate arguments',
      [{ arguments: 'x'.repeat(600_000) }, { arguments: 'x'.repeat(600_000) }],
      'payload limit',
    ],
  ] as const)('rejects %s before executing a backend call', async (_case, items, error) => {
    const handler = vi.fn().mockResolvedValue('result');
    const { finish, socket } = await captureTools(handler);
    delegateResponses(socket);
    responseCreated(socket);
    for (const [index, fields] of items.entries()) {
      backend(socket, {
        type: 'response.output_item.done',
        item: { ...functionCall(String(index)), ...fields },
      });
    }
    responseCompleted(socket);
    expect((await finish()).error).toContain(error);
    expect(handler).not.toHaveBeenCalled();
  });

  it('starts Live, waits for readiness, and returns exact transcripts, WAV audio, and final duration cost', async () => {
    const p = provider({ audio: { output: { voice: 'quartz' } } });
    expect(p.id()).toBe('openai:live:gpt-live-1');
    const result = p.callApi('Hello');
    const socket = await connect();
    expect(socket.url).toBe('wss://api.openai.com/v1/live/sessions');
    expect(socket.options).toMatchObject({
      followRedirects: false,
      headers: { Authorization: 'Bearer fixture-key', 'X-OpenAI-Originator': 'promptfoo' },
    });
    expect(socket.sent).toEqual([
      {
        type: 'session.start',
        session: {
          model: 'gpt-live-1',
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
          ],
          audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'quartz' } },
          delegation: { type: 'client' },
        },
      },
    ]);
    start(socket, { ack: false });
    expect(socket.sent[1]).toMatchObject({
      type: 'session.instructions.append',
      event_id: eventId,
      delegation_id: null,
    });
    expect(socket.events('session.commentary.append')).toHaveLength(0);
    socket.receive('session.instructions.appended', { client_event_id: 'another_command' });
    await vi.advanceTimersByTimeAsync(150);
    expect(socket.events('session.input_audio.append').length).toBeGreaterThan(5);
    expect(socket.events('session.close')).toHaveLength(0);
    expect(socket.events('session.commentary.append')).toHaveLength(0);
    acknowledgeInstruction(socket);
    expect(commentaryId(socket)).not.toBe(instructionId(socket));
    expect(socket.sent.at(-1)).toEqual({
      type: 'session.commentary.append',
      event_id: eventId,
      delegation_id: null,
      content: expect.stringMatching(/\S/),
    });
    acknowledgeInstruction(socket);
    expect(socket.events('session.commentary.append')).toHaveLength(1);
    text(socket, 'fixture-');
    text(socket, 'key Bearer transcript-token', 'output', 10, 20);
    text(socket, 'fixture-key', 'input', 5, 15);
    socket.receive('session.output_audio.delta', {
      delta: Buffer.from([1, 0, 2, 0]).toString('base64'),
    });
    socket.receive('session.usage.updated', { usage: { seconds: 5 } });
    socket.receive('session.usage.updated', { usage: { seconds: 1e300 } });
    await vi.advanceTimersByTimeAsync(99);
    expect(socket.events('session.close')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(11);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    text(socket, 'late');
    text(socket, 'late', 'input');
    socket.receive('session.output_audio.delta', { delta: 'AQI=' });
    closed(socket);
    const response = await result;
    expect(response).toMatchObject({
      output: 'fixture-key Bearer transcript-token',
      cached: false,
      sessionId: 'live_fixture',
      tokenUsage: { numRequests: 1 },
      metadata: {
        voiceSeconds: 12,
        finalUsageConfirmed: true,
        inputTranscript: 'fixture-key',
        apiErrors: [],
        delegations: [],
      },
    });
    expect(response.cost).toBeCloseTo(0.01);
    expect(response.error).toBeUndefined();
    expect(response.isRefusal).toBeUndefined();
    expect(response.audio?.transcript).toBe('fixture-key Bearer transcript-token');
    expect(response.metadata?.transcript).toEqual([
      { role: 'assistant', delta: 'fixture-', start_ms: 0, end_ms: 10 },
      { role: 'assistant', delta: 'key Bearer transcript-token', start_ms: 10, end_ms: 20 },
      { role: 'user', delta: 'fixture-key', start_ms: 5, end_ms: 15 },
    ]);
    const wav = Buffer.from(response.audio!.data!, 'base64');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.subarray(44)).toEqual(Buffer.from([1, 0, 2, 0]));
    expect(socket.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['gpt-live-1-2026-09-01', 0.025],
    ['gpt-live-1-preview', undefined],
  ] as const)('resolves the voice rate for %s', async (model, expected) => {
    const { finish, socket } = await open(provider({}, model));
    expect(socket.sent[0]).toMatchObject({ session: { model } });
    start(socket);
    text(socket);
    const response = await finish(30);
    expect(response.error).toBeUndefined();
    expect(response.metadata?.voiceSeconds).toBe(30);
    expect(response.metadata?.voiceCost).toBe(expected);
    expect(response.cost).toBe(expected);
  });

  it.each([1, 1.001])(
    'bounds usage by the configured request deadline at second granularity (%s)',
    async (seconds) => {
      mockProcessEnv({ REQUEST_TIMEOUT_MS: '500' });
      const { finish, socket } = await capture();
      text(socket);
      const response = await finish(seconds);
      expect(response.metadata?.finalUsageConfirmed).toBe(seconds === 1);
      if (seconds === 1) {
        expect(response.error).toBeUndefined();
        expect(response.cost).toBeCloseTo(0.05 / 60);
      } else {
        expect(response.error).toContain('usage is unconfirmed');
        expect(response.metadata?.voiceSeconds).toBeUndefined();
        expect(response.metadata?.voiceCost).toBeUndefined();
        expect(response.cost).toBeUndefined();
      }
    },
  );

  it('retains a representable charge at the maximum rate and rejects overflow', async () => {
    const bill = async (seconds: number) => {
      const { finish, socket } = await capture({ costPerMinute: Number.MAX_VALUE });
      text(socket);
      return finish(seconds);
    };
    const minute = await bill(60);
    expect(minute.error).toBeUndefined();
    expect(minute.metadata?.voiceCost).toBe(Number.MAX_VALUE);
    expect(minute.cost).toBe(Number.MAX_VALUE);
    const overflow = await bill(300);
    expect(overflow.error).toContain('voice cost exceeded');
    expect(overflow.metadata?.voiceSeconds).toBe(300);
    expect(overflow.metadata?.voiceCost).toBeUndefined();
    expect(overflow.cost).toBeUndefined();
  });

  it.each(['backend', 'total'])(
    'withholds %s cost when accounting overflows',
    async (component) => {
      const { finish, socket } = await capture({
        delegation: lookupDelegation,
        inputCost: 1e308,
        outputCost: 0,
        costPerMinute: 1e308,
      });
      text(socket);
      delegateResponses(socket);
      responseCreated(socket);
      const tokens = component === 'backend' ? 2 : 1;
      responseCompleted(socket, {
        usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens },
      });
      const response = await finish(60);
      expect(response.error).toContain(`${component} cost exceeded`);
      expect(response.metadata?.voiceCost).toBe(1e308);
      expect(response.metadata?.backendCost).toBe(component === 'backend' ? undefined : 1e308);
      expect(response.cost).toBeUndefined();
    },
  );

  it('paces PCM frames, pads the final sample and keeps streaming silence', async () => {
    const first = Buffer.alloc(960, 1);
    const last = Buffer.from([2, 3]);
    const { finish, socket } = await capture({}, audioPrompt(Buffer.concat([first, last])));
    const frames = () =>
      socket.events('session.input_audio.append').map((e) => Buffer.from(e.audio!, 'base64'));
    expect(frames()).toEqual([first]);
    await vi.advanceTimersByTimeAsync(19);
    expect(frames()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames()).toEqual([first, Buffer.concat([last, Buffer.alloc(958)])]);
    await vi.advanceTimersByTimeAsync(20);
    expect(frames()[2]).toEqual(Buffer.alloc(960));
    expect(socket.events('session.instructions.append')).toHaveLength(0);
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    expect((await finish()).error).toBeUndefined();
  });

  it.each([
    ['stalled', 0, 2000],
    ['oversized', 8 * 1024 + 1, 0],
  ] as const)(
    'destroys the %s HTTP upgrade body and reports its status',
    async (_case, bytes, elapsed) => {
      const result = provider({ websocketTimeout: 3000 }).callApi('Hi');
      await vi.advanceTimersByTimeAsync(0);
      const body = Object.assign(new PassThrough(), { statusCode: 429 });
      sockets[0].emit('unexpected-response', {}, body);
      body.write(Buffer.alloc(bytes));
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(body.destroyed).toBe(true);
      expect((await result).error).toBe('GPT-Live WebSocket handshake failed (HTTP 429).');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('keeps audio on its timeline when sending frames takes time', async () => {
    const result = provider({ responseWindowMs: 80 }).callApi(audioPrompt(Buffer.alloc(960)));
    const socket = await connect();
    const startedAt = Date.now();
    const frameTimes: number[] = [];
    const send = socket.send.bind(socket);
    vi.spyOn(socket, 'send').mockImplementation((value) => {
      send(value);
      if (JSON.parse(value).type === 'session.input_audio.append') {
        frameTimes.push(Date.now() - startedAt);
        vi.advanceTimersByTime(7);
      }
    });
    start(socket);
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    expect(frameTimes).toEqual([0, 20, 40, 60, 80]);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    closed(socket);
    expect((await result).error).toBeUndefined();
  });

  it('reserves startup and finalization time including the last padded audio frame', async () => {
    mockProcessEnv({ REQUEST_TIMEOUT_MS: '420' });
    await expectRejectedBeforeConnect(
      provider({ responseWindowMs: 101 }).callApi('Hi'),
      'REQUEST_TIMEOUT_MS',
    );
    mockProcessEnv({ REQUEST_TIMEOUT_MS: '421' });
    const { finish, socket } = await open(provider({ responseWindowMs: 101 }));
    await vi.advanceTimersByTimeAsync(199);
    start(socket);
    text(socket);
    await vi.advanceTimersByTimeAsync(120);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    await vi.advanceTimersByTimeAsync(99);
    expect((await finish(1)).metadata?.finalUsageConfirmed).toBe(true);
  });

  it('rejects a five-minute capture unless the overall request budget is increased', async () => {
    await expectRejectedBeforeConnect(
      provider({ responseWindowMs: 300_000 }).callApi('Hi'),
      'REQUEST_TIMEOUT_MS',
    );
  });

  it.each([
    ['session.started', false],
    ['the opening instruction acknowledgment', true],
  ] as const)('releases the socket if %s never arrives', async (missing, started) => {
    const { result, socket } = await open(provider());
    if (started) {
      start(socket, { ack: false });
    }
    socket.receive('session.instructions.appended', { client_event_id: 'unsolicited' });
    expect(socket.events('session.commentary.append')).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect((await result).error).toBe('GPT-Live timed out waiting for ' + missing + '.');
    expect(socket.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves partial output and usage when finalization times out', async () => {
    const { result, socket } = await capture({
      delegation: {
        type: 'responses',
        responses: { model: 'gpt-4.1-mini', service_tier: 'priority' },
      },
    });
    delegateResponses(socket);
    responseCreated(socket);
    responseCompleted(socket, { usage });
    text(socket);
    socket.receive('session.usage.updated', { usage: { seconds: 3 } });
    await vi.advanceTimersByTimeAsync(200);
    const response = await result;
    expect(response).toMatchObject({
      output: 'Hello',
      error: expect.stringContaining('session.closed'),
      metadata: { finalUsageConfirmed: false, voiceSeconds: 3 },
      tokenUsage: { numRequests: 2, total: 15 },
    });
    expect(response.metadata?.backendCost).toBeCloseTo(0.000021, 10);
    expect(response.cost).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['session.input_audio.append', 'session.close'])(
    'releases all timers when sending %s fails',
    async (type) => {
      const { result, socket } = await capture();
      const send = socket.send.bind(socket);
      vi.spyOn(socket, 'send').mockImplementation((value) => {
        if (JSON.parse(value).type === type) {
          throw new Error('socket closing');
        }
        send(value);
      });
      await vi.advanceTimersByTimeAsync(type === 'session.close' ? 100 : 20);
      expect((await result).error).toBe('Failed to send a GPT-Live event.');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('a transport close cannot confirm usage, even with an interim estimate', async () => {
    const { result, socket } = await capture();
    text(socket);
    socket.receive('session.usage.updated', { usage: { seconds: 1e300 } });
    socket.disconnect(1006, '');
    const response = await result;
    expect(response.error).toContain('before session.closed');
    expect(response.metadata?.voiceSeconds).toBeUndefined();
    expect(response.metadata?.voiceCost).toBeUndefined();
    expect(response.cost).toBeUndefined();
  });

  it.each([{}, { seconds: -1 }, { seconds: '12' }, { seconds: 301 }])(
    'retains only interim usage when final seconds are invalid (%j)',
    async (usage) => {
      const { result, socket } = await capture();
      text(socket);
      socket.receive('session.usage.updated', { usage: { seconds: 5 } });
      await vi.advanceTimersByTimeAsync(100);
      socket.receive('session.closed', { reason: 'close_requested', usage });
      const response = await result;
      expect(response.error).toContain('usage is unconfirmed');
      expect(response.metadata?.finalUsageConfirmed).toBe(false);
      expect(response.metadata?.voiceSeconds).toBe(5);
      expect(response.cost).toBeUndefined();
    },
  );

  it('grades a safety termination as a refusal instead of an error', async () => {
    const { result, socket } = await capture();
    text(socket, 'I cannot help');
    socket.receive('session.closed', { reason: 'content', usage: { seconds: 5 } });
    const response = await result;
    expect(response).toMatchObject({
      output: 'I cannot help',
      isRefusal: true,
      guardrails: {
        flagged: true,
        flaggedOutput: true,
        reason: 'GPT-Live safety filter ended the session.',
      },
      finishReason: 'content_filter',
      conversationEnded: true,
      conversationEndReason: 'content',
      metadata: { finalUsageConfirmed: true, closeReason: 'content' },
    });
    expect(response.error).toBeUndefined();
  });

  it.each(['expired', 'connection_lost'])('reports a %s closure as an error', async (reason) => {
    const { result, socket } = await capture();
    text(socket);
    socket.receive('session.closed', { reason, usage: { seconds: 5 } });
    const response = await result;
    expect(response.error).toBe(`GPT-Live session ended: ${reason}.`);
    expect(response.isRefusal).toBeUndefined();
    expect(response.conversationEnded).toBeUndefined();
  });

  it('reports startup errors with the server message and records API errors', async () => {
    const { result, socket } = await open(provider());
    apiError(socket, {
      type: 'invalid_request_error',
      code: 'forbidden',
      message: 'Voice session access denied.',
      param: 'session.audio.output.voice',
    });
    const response = await result;
    expect(response.error).toBe(
      'GPT-Live startup failed (forbidden): Voice session access denied.',
    );
    expect(response.metadata?.apiErrors).toEqual([
      {
        code: 'forbidden',
        type: 'invalid_request_error',
        message: 'Voice session access denied.',
        param: 'session.audio.output.voice',
      },
    ]);
    expect(socket.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps capturing after a non-terminal API error and reports it with the full transcript', async () => {
    const { finish, socket } = await capture();
    text(socket, 'Before ');
    apiError(socket, {
      type: 'server_error',
      code: 'server_error',
      client_event_id: 'x'.repeat(257),
      message:
        'Moderation safety service unavailable for fixture-key and sk-abcdefghijklmnopqrstuvwxyz.',
    });
    expect(socket.events('session.close')).toHaveLength(0);
    text(socket, 'after.', 'output', 10, 20);
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    const response = await finish();
    expect(response.output).toBe('Before after.');
    expect(response.metadata?.apiErrors[0].clientEventId).toBeUndefined();
    expect(response.error).toBe(
      'GPT-Live API error (server_error): Moderation safety service unavailable for [REDACTED] and [REDACTED].',
    );
    expect(JSON.stringify(response)).not.toContain('fixture-key');
    expect(response.isRefusal).toBeUndefined();
    expect(response.guardrails).toBeUndefined();
  });

  it.each(['client', 'responses'] as const)(
    'rejects delegation outside the configured %s mode',
    async (mode) => {
      const handler = vi.fn().mockResolvedValue('result');
      const { finish, socket } = await capture({
        delegation: mode === 'client' ? { type: 'client' } : responsesConfig.delegation,
        delegationHandler: handler,
      });
      socket.receive('session.delegation.created', {
        offset_ms: 0,
        delegation: { id: 'unexpected', target: mode === 'client' ? 'responses' : 'client' },
      });
      const response = await finish();
      expect(response.error).toContain('delegation target');
      expect(handler).not.toHaveBeenCalled();
      expect(response.metadata?.delegations).toEqual([]);
    },
  );

  it('rejects terminal backend events without an active response', async () => {
    const { finish, socket } = await capture(responsesConfig);
    responseCompleted(socket, { id: 'unexpected', usage });
    const response = await finish();
    expect(response.error).toContain('without an active response');
    expect(response.metadata?.backendResponses).toEqual([]);
    expect(response.tokenUsage?.numRequests).toBe(1);
  });

  it('bounds distinct backend response starts across delegations', async () => {
    const { finish, socket } = await capture({ ...responsesConfig, maxToolIterations: 1 });
    for (const id of ['one', 'two', 'three']) {
      backend(socket, { type: 'response.created', response: { id } }, id);
    }
    expect((await finish()).error).toContain('backend response limit');
  });

  it('rejects a second backend response before the active response completes', async () => {
    const { finish, socket } = await capture(responsesConfig);
    responseCreated(socket, 'first');
    responseCreated(socket, 'second');
    expect((await finish()).error).toContain('before the active response completed');
  });

  it('treats moderation interruptions as guardrail refusals without ending the capture', async () => {
    const { finish, socket } = await capture();
    text(socket, 'Here is');
    apiError(socket, moderationBlocked);
    expect(socket.events('session.close')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    const response = await finish();
    expect(response.error).toBeUndefined();
    expect(response).toMatchObject({
      isRefusal: true,
      guardrails: {
        flagged: true,
        flaggedOutput: true,
        reason:
          'GPT-Live moderation interrupted the response (moderation_blocked): Assistant audio was interrupted by moderation.',
      },
    });
    expect(response.finishReason).toBeUndefined();
  });

  it('reports an error naming safety_identifier as an API error, not moderation', async () => {
    const { finish, socket } = await capture();
    text(socket);
    apiError(socket, {
      type: 'invalid_request_error',
      code: 'invalid_value',
      message: "Invalid 'safety_identifier': string too long.",
      param: 'safety_identifier',
    });
    await vi.advanceTimersByTimeAsync(100);
    const response = await finish();
    expect(response.error).toBe(
      "GPT-Live API error (invalid_value): Invalid 'safety_identifier': string too long.",
    );
    expect(response.isRefusal).toBeUndefined();
    expect(response.guardrails).toBeUndefined();
  });

  async function errorDuringClose(error: object, command?: 'pending' | 'acknowledged') {
    const { finish, socket } = await capture();
    const clientEventId = commentaryId(socket);
    if (command === 'acknowledged') {
      socket.receive('session.commentary.appended', { client_event_id: clientEventId });
    }
    text(socket, 'Paris.');
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    apiError(socket, command ? { ...error, client_event_id: clientEventId } : error);
    const response = await finish();
    expect(response.output).toBe('Paris.');
    expect(response.metadata).toMatchObject({
      finalUsageConfirmed: true,
      closeReason: 'close_requested',
    });
    return { response, clientEventId };
  }

  it('ignores errors for commands cancelled by session.close', async () => {
    const { response, clientEventId } = await errorDuringClose(cancelledAppend, 'pending');
    expect(response.error).toBeUndefined();
    expect(response.metadata?.apiErrors).toEqual([
      expect.objectContaining({ code: 'append_cancelled', clientEventId }),
    ]);
  });

  it.each([
    {
      name: 'unattributed moderation',
      error: moderationBlocked,
      reason:
        'GPT-Live moderation interrupted the response (moderation_blocked): Assistant audio was interrupted by moderation.',
    },
    {
      name: 'a content policy code',
      error: {
        type: 'invalid_request_error',
        code: 'content_policy_violation',
        message: 'Blocked.',
      },
      reason: 'GPT-Live moderation interrupted the response (content_policy_violation): Blocked.',
    },
    {
      name: 'moderation rejecting a pending command',
      error: {
        type: 'invalid_request_error',
        code: 'moderation_blocked',
        message: 'Commentary blocked.',
      },
      command: 'pending' as const,
      reason:
        'GPT-Live moderation rejected session.commentary.append (moderation_blocked): Commentary blocked.',
    },
  ])('grades $name received while closing as a refusal', async ({ error, reason, command }) => {
    const { response } = await errorDuringClose(error, command);
    expect(response.error).toBeUndefined();
    expect(response).toMatchObject({
      isRefusal: true,
      guardrails: { flagged: true, flaggedOutput: true, reason },
    });
    expect(response.cost).toBeCloseTo(0.01);
  });

  it.each([
    {
      name: 'an unattributed server error',
      error: { type: 'server_error', code: 'internal_error', message: 'Finalization failed.' },
      expected: 'GPT-Live API error (internal_error): Finalization failed.',
    },
    {
      name: 'an error for an unknown client event',
      error: {
        type: 'invalid_request_error',
        code: 'invalid_value',
        message: 'Unknown event.',
        client_event_id: 'client_event_42',
      },
      expected: 'GPT-Live rejected a client event (invalid_value): Unknown event.',
    },
    {
      name: 'an error for an acknowledged command',
      command: 'acknowledged' as const,
      error: cancelledAppend,
      expected:
        'GPT-Live rejected session.commentary.append (append_cancelled): Pending append cancelled.',
    },
  ])('reports $name received while closing', async ({ command, error, expected }) => {
    const { response } = await errorDuringClose(error, command);
    expect(response.error).toBe(expected);
    expect(response.isRefusal).toBeUndefined();
  });

  async function rejectOpening(code: string, message: string) {
    const { finish, socket } = await open(provider());
    start(socket, { ack: false });
    apiError(socket, {
      type: 'invalid_request_error',
      code,
      message,
      client_event_id: instructionId(socket),
    });
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    acknowledgeInstruction(socket);
    expect(socket.events('session.commentary.append')).toHaveLength(0);
    return finish(1);
  }

  it('closes on an opening rejection and ignores a late acknowledgment', async () => {
    const response = await rejectOpening('invalid_value', 'Instruction rejected.');
    expect(response.error).toBe(
      'GPT-Live rejected session.instructions.append (invalid_value): Instruction rejected.',
    );
  });

  it('grades moderation rejecting the opening instruction as a refusal and ends the capture', async () => {
    const response = await rejectOpening('moderation_blocked', 'Instruction blocked.');
    expect(response.error).toBeUndefined();
    expect(response).toMatchObject({
      output: '',
      isRefusal: true,
      guardrails: {
        flagged: true,
        flaggedOutput: true,
        reason:
          'GPT-Live moderation rejected session.instructions.append (moderation_blocked): Instruction blocked.',
      },
      metadata: { finalUsageConfirmed: true, closeReason: 'close_requested' },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a rejected delegation result without ending the capture early', async () => {
    const { finish, socket, commandId } = await pendingOrderReply();
    expect(commandId).toEqual(eventId);
    apiError(socket, {
      type: 'invalid_request_error',
      code: 'invalid_value',
      message: 'Content exceeds 500 tokens.',
      client_event_id: commandId,
    });
    expect(socket.events('session.close')).toHaveLength(0);
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    expect((await finish()).error).toBe(
      'GPT-Live rejected session.commentary.append (invalid_value): Content exceeds 500 tokens.',
    );
  });

  it.each([
    { start_ms: -1, end_ms: 0 },
    { start_ms: 2, end_ms: 1 },
  ])('rejects invalid transcript timing %j', async ({ start_ms, end_ms }) => {
    const { result, socket } = await capture();
    socket.receive('session.output_transcript.delta', { delta: 'x', start_ms, end_ms });
    expect((await result).error).toBe('Invalid GPT-Live transcript delta.');
  });

  it('rejects an instructions acknowledgment for a pending commentary', async () => {
    const { finish, socket, commandId } = await pendingOrderReply();
    socket.receive('session.instructions.appended', { client_event_id: commandId });
    expect((await finish()).error).toContain('acknowledgment does not match');
  });

  it('rejects a commentary acknowledgment for the opening instruction', async () => {
    const { finish, socket } = await open(provider());
    start(socket, { ack: false });
    socket.receive('session.commentary.appended', { client_event_id: instructionId(socket) });
    expect((await finish()).error).toContain('acknowledgment does not match');
  });

  it.each(['code', 'type'])(
    'clears a delegated command rejected by moderation (%s)',
    async (field) => {
      const { finish, socket, commandId } = await pendingOrderReply();
      apiError(socket, { [field]: 'moderation_blocked', client_event_id: commandId });
      text(socket);
      await vi.advanceTimersByTimeAsync(100);
      const response = await finish();
      expect(response.isRefusal).toBe(true);
      expect(response.error).toBeUndefined();
    },
  );

  it('reports unacknowledged delegated commentary when capture closes', async () => {
    const { finish, socket } = await pendingOrderReply();
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    expect((await finish()).error).toContain('backend work pending');
  });

  it('bounds aggregate transcript growth', async () => {
    const { result, socket } = await capture();
    text(socket, 'x'.repeat(600_000));
    text(socket, 'y'.repeat(600_000), 'input');
    const response = await result;
    expect(response.error).toBe('GPT-Live transcript exceeded the capture limit.');
    expect(response.metadata?.transcript).toHaveLength(1);
  });

  describe.each([
    { type: 'audio/pcm', rate: 16_000 },
    { type: 'audio/pcm', rate: 24_000 },
    { type: 'audio/pcmu', rate: 8_000 },
    { type: 'audio/pcma', rate: 8_000 },
  ] as const)('$type at $rate Hz', (format) => {
    it.each([false, true])('allows exactly one second of lead (overflow: %s)', async (overflow) => {
      const { finish, socket } = await capture({ audio: { format } });
      await vi.advanceTimersByTimeAsync(80);
      expect(socket.events('session.input_audio.append')).toHaveLength(5);
      // Five frames give a 100 ms timeline. Even one extra byte past the lead is too much.
      const samples = (format.rate * 1100) / 1000;
      const limit = samples * (format.type === 'audio/pcm' ? 2 : 1);
      socket.receive('session.output_audio.delta', {
        delta: Buffer.alloc(limit).toString('base64'),
      });
      if (overflow) {
        socket.receive('session.output_audio.delta', { delta: 'AQ==' });
      }
      await vi.advanceTimersByTimeAsync(20);
      const response = await finish();
      expect(response.error).toBe(
        overflow ? 'GPT-Live audio exceeded the capture limit.' : undefined,
      );
      const wav = Buffer.from(response.audio!.data!, 'base64');
      expect(wav).toHaveLength(44 + samples * 2);
      expect(wav.readUInt32LE(24)).toBe(format.rate);
    });
  });

  it('bounds the number of tiny output audio chunks', async () => {
    const { finish, socket } = await capture({ responseWindowMs: 100_000 });
    // Allow enough streamed audio for the chunk count, not the byte budget, to be limiting.
    await vi.advanceTimersByTimeAsync(2000);
    for (let index = 0; index <= 50_000; index++) {
      socket.receive('session.output_audio.delta', { delta: 'AAA=' });
    }
    const response = await finish();
    expect(response.error).toBe('GPT-Live audio exceeded the capture limit.');
    expect(Buffer.from(response.audio!.data!, 'base64').length).toBe(100_044);
  });

  it('includes replayed input duration in the output audio budget', async () => {
    const { finish, socket } = await capture({}, audioPrompt(Buffer.alloc(9600)));
    const audio = Buffer.alloc(14_400);
    socket.receive('session.output_audio.delta', { delta: audio.toString('base64') });
    await vi.advanceTimersByTimeAsync(300);
    const response = await finish();
    expect(response.error).toBeUndefined();
    expect(Buffer.from(response.audio!.data!, 'base64').subarray(44)).toEqual(audio);
  });

  it('joins padded and unpadded output chunks even across PCM sample boundaries', async () => {
    const { finish, socket } = await capture();
    for (const delta of ['AQI', 'AwQ=', 'BQ', 'Bg==']) {
      socket.receive('session.output_audio.delta', { delta });
    }
    const response = await finish();
    expect(response.error).toBeUndefined();
    expect(Buffer.from(response.audio!.data!, 'base64').subarray(44)).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6]),
    );
  });

  it.each(['', 'AQI===', 'AQ=', 'AQ=I', 'AQI!', 'AQJ', 'AR=='])(
    'rejects noncanonical output Base64 %s',
    async (delta) => {
      const { result, socket } = await capture();
      socket.receive('session.output_audio.delta', { delta });
      await vi.runAllTimersAsync();
      const response = await result;
      expect(response.error).toBe('Invalid GPT-Live audio delta.');
      expect(response.audio).toBeUndefined();
    },
  );

  it('reports incomplete PCM16 output samples', async () => {
    const { finish, socket } = await capture();
    socket.receive('session.output_audio.delta', { delta: 'AQ==' });
    await vi.advanceTimersByTimeAsync(100);
    const response = await finish();
    expect(response.error).toBe('GPT-Live returned incomplete PCM16 samples.');
    expect(response.audio).toBeUndefined();
  });

  it('reports a session that ends before recorded input finishes replaying', async () => {
    const { finish } = await capture({}, audioPrompt(Buffer.alloc(1920, 1)));
    expect((await finish()).error).toBe(
      'GPT-Live session ended before input audio replay completed.',
    );
  });

  it('keeps the specific missing-handler error when later API errors arrive', async () => {
    const { finish, socket } = await capture();
    clientDelegation(socket, 'd', 0);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    apiError(socket, {
      type: 'invalid_request_error',
      code: 'delegation_cancelled',
      message: 'Delegation cancelled.',
    });
    const response = await finish();
    expect(response.error).toContain('no delegationHandler');
    expect(response.metadata?.apiErrors).toHaveLength(1);
  });

  it('aborts the caller’s tool batch independently and shuts down the remaining session', async () => {
    const held = createDeferred<string>();
    const handler = vi.fn<LiveFunctionCallHandler>(() => held.promise);
    const p = provider({ delegation: lookupDelegation, functionCallHandler: handler });
    const controller = new AbortController();
    const reason = new Error('eval cancelled by user');
    const first = p.callApi('One', undefined, { abortSignal: controller.signal });
    const callerAborted = expect(first).rejects.toBe(reason);
    const a = await connect();
    const second = p.callApi('Two');
    const providerAborted = expect(second).rejects.toMatchObject({
      name: 'AbortError',
      message: 'GPT-Live provider shut down.',
    });
    const b = await connect();
    for (const socket of [a, b]) {
      start(socket);
      delegateResponses(socket);
      responseCreated(socket);
      functionCallDone(socket);
      functionCallDone(socket, functionCall('call_2'));
      responseCompleted(socket);
    }
    const [firstSignal, secondSignal] = handler.mock.calls.map((call) => call[2]);
    controller.abort(reason);
    await callerAborted;
    expect(a.readyState).toBe(3);
    expect(b.readyState).toBe(1);
    expect(firstSignal.aborted).toBe(true);
    expect(secondSignal.aborted).toBe(false);
    await providerRegistry.shutdownAll();
    await providerAborted;
    expect(b.readyState).toBe(3);
    expect(secondSignal.aborted).toBe(true);
    held.resolve('late');
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a pre-aborted request without opening a socket', async () => {
    const reason = new Error('Cancelled');
    await expect(
      provider().callApi('Hi', undefined, { abortSignal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(sockets).toHaveLength(0);
  });

  it('uses the prompt credential requirement for the selected endpoint', async () => {
    const required = provider({ apiKey: undefined });
    const optional = provider({ apiKey: undefined, apiKeyRequired: false });
    const apiBaseUrl = 'http://localhost:1234/v1';
    expect(checkProviderApiKeys([required, optional])).toEqual(new Map());
    await expectRejectedBeforeConnect(
      optional.callApi('Hi', promptContext({ apiBaseUrl, apiKeyRequired: true })),
      'API key is not set',
    );
    expect((await handshake(required, { apiBaseUrl, apiKeyRequired: false })).headers).toEqual({});
  });

  it.each([{ content: '' }, { content: [{ type: 'text', text: '  ' }] }])(
    'rejects empty final chat content $content before connecting',
    async ({ content }) => {
      const result = provider().callApi(
        JSON.stringify([
          { role: 'assistant', content: 'Earlier answer' },
          { role: 'user', content },
        ]),
      );
      await expectRejectedBeforeConnect(result, 'nonempty text or input_audio');
    },
  );

  it.each([
    ['api-key', 12345678],
    ['authorization', 'Bearer custom-token'],
    ['X-Gateway-Auth', 'gateway-secret'],
    ['X-Gateway-Authentication', 'gateway-secret'],
    ['X-Gateway-Key', 'gateway-secret'],
  ] as const)(
    'authenticates with %s alone and redacts its value from errors',
    async (header, secret) => {
      const { finish, socket } = await capture({
        apiBaseUrl: 'http://localhost:1234/v1',
        apiKey: undefined,
        headers: { [header]: secret } as Record<string, string>,
      });
      expect(socket.url).toBe('ws://localhost:1234/v1/live/sessions');
      expect(socket.options.headers).toEqual({ [header]: String(secret) });
      apiError(socket, { message: 'Invalid ' + secret });
      const response = await finish();
      expect(response.error).toContain('Invalid [REDACTED]');
      expect(JSON.stringify(response)).not.toContain(String(secret));
    },
  );

  it.each<{ name: string; config: OpenAiLiveOptions }>([
    { name: 'ambient key', config: { apiKey: undefined } },
    {
      name: 'ordinary header',
      config: { apiKey: undefined, headers: { 'X-Request-ID': 'request-123' } },
    },
    {
      name: 'blank gateway credential',
      config: { apiKey: undefined, headers: { 'X-Gateway-Auth': ' ' } },
    },
    { name: 'blank Authorization override', config: { headers: { Authorization: ' ' } } },
    { name: 'scheme-only Bearer override', config: { headers: { Authorization: 'Bearer ' } } },
    { name: 'scheme-only Basic override', config: { headers: { authorization: ' basic\t' } } },
  ])('requires credentials actually sent to the gateway ($name)', async ({ config }) => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
    const result = provider({ apiBaseUrl: 'https://gateway.example/v1', ...config }).callApi('Hi');
    await expectRejectedBeforeConnect(result, 'API key is not set');
  });

  it('sends explicit keys alongside gateway auth and limits the implicit key to OpenAI', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key', PROMPT_LIVE_KEY: 'prompt-env-key' });
    const headers = { 'api-key': 'gateway-key' };
    const config = { apiKey: undefined, apiBaseUrl: 'https://gateway.example/v1', headers };
    expect((await handshake(provider(config), { instructions: 'Be brief' })).headers).toEqual(
      headers,
    );
    const configured = provider({ ...config, apiKeyEnvar: 'OPENAI_API_KEY' });
    const bearer = { ...headers, Authorization: 'Bearer ambient-openai-key' };
    expect((await handshake(configured)).headers).toEqual(bearer);
    expect((await handshake(provider({ apiKey: undefined, headers }))).headers).toMatchObject(
      bearer,
    );
    expect((await handshake(configured, { apiKey: 'prompt-key' })).headers).toEqual({
      ...headers,
      Authorization: 'Bearer prompt-key',
    });
    const explicit = provider({ ...config, apiKey: 'provider-key' });
    expect((await handshake(explicit, { apiKeyEnvar: 'PROMPT_LIVE_KEY' })).headers).toEqual({
      ...headers,
      Authorization: 'Bearer prompt-env-key',
    });
  });

  it('reports a missing prompt-level apiKeyEnvar instead of using OPENAI_API_KEY', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
    const result = provider({ apiKey: undefined }).callApi(
      'Hi',
      promptContext({ apiKeyEnvar: 'MISSING_LIVE_KEY' }),
    );
    await vi.advanceTimersByTimeAsync(200);
    expect((await result).error).toBe(
      'API key is not set. Set the MISSING_LIVE_KEY environment variable or add `apiKey` to the provider config.',
    );
    expect(sockets).toHaveLength(0);
  });

  it('applies credentials and header defaults for the effective endpoint', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
    const official = provider({ apiKey: undefined, apiHost: 'api.openai.com' });
    const openai = {
      url: 'wss://api.openai.com/v1/live/sessions',
      headers: { Authorization: 'Bearer ambient-openai-key', 'X-OpenAI-Originator': 'promptfoo' },
    };
    const apiBaseUrl = 'http://gateway.example/v1';
    const url = 'ws://gateway.example/v1/live/sessions';
    expect(
      await handshake(provider({ apiBaseUrl, apiKey: undefined, apiKeyRequired: false })),
    ).toEqual({ url, headers: {} });
    expect(
      await handshake(official, { apiBaseUrl, apiKey: 'explicit-key', organization: 'org-prompt' }),
    ).toEqual({
      url,
      headers: { Authorization: 'Bearer explicit-key', 'OpenAI-Organization': 'org-prompt' },
    });
    const headers = { 'api-key': 'prompt-key' };
    expect(await handshake(official, { apiBaseUrl, headers })).toEqual({ url, headers });
    expect(await handshake(official)).toEqual(openai);
  });

  it('strips inherited gateway secrets when a prompt changes the endpoint', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
    const headers = {
      'api-key': 'original-key',
      'X-Session-Access': 'opaque-key',
      'User-Agent': 'Bearer shaped-key',
      Accept: 'application/json',
    };
    const base = 'https://original.example/v1';
    const gateway = provider({ apiKey: undefined, apiBaseUrl: base, headers });
    expect(await handshake(gateway, { apiHost: 'api.openai.com' })).toEqual({
      url: 'wss://api.openai.com/v1/live/sessions',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ambient-openai-key',
        'X-OpenAI-Originator': 'promptfoo',
      },
    });
    expect(
      await handshake(gateway, {
        apiBaseUrl: 'https://other.example/v1',
        headers: { 'api-key': 'prompt-key' },
      }),
    ).toEqual({
      url: 'wss://other.example/v1/live/sessions',
      headers: { 'api-key': 'prompt-key' },
    });
    expect((await handshake(gateway)).headers).toEqual(headers);
    expect(
      (await handshake(gateway, { apiBaseUrl: 'https://other.example/v1', apiKeyRequired: false }))
        .headers,
    ).toEqual({ Accept: 'application/json' });
  });

  it('decodes userinfo for Basic auth and strips it from the socket URL', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key' });
    const p = provider({ apiKey: undefined });
    const apiBaseUrl = 'http://user:gateway%21secret@localhost:1234/v1';
    const url = 'ws://localhost:1234/v1/live/sessions';
    const basic = {
      Authorization: 'Basic ' + Buffer.from('user:gateway!secret').toString('base64'),
    };
    expect(await handshake(p, { apiBaseUrl })).toEqual({ url, headers: basic });
    expect(await handshake(p, { apiBaseUrl, apiKey: 'explicit-key' })).toEqual({
      url,
      headers: { Authorization: 'Bearer explicit-key' },
    });
    const headers = { authorization: 'Bearer custom-token' };
    expect(await handshake(p, { apiBaseUrl, headers })).toEqual({ url, headers });
    mockProcessEnv({ OPENAI_API_KEY: undefined });
    expect(await handshake(provider({ apiKey: undefined, apiBaseUrl }))).toEqual({
      url,
      headers: basic,
    });
  });

  it('redacts a URL userinfo credential that a rejected handshake echoes', async () => {
    const token = Buffer.from('gateway-user:gateway!secret').toString('base64');
    const response = await failedHandshake(
      {
        apiKey: undefined,
        apiBaseUrl: 'http://gateway-user:gateway%21secret@localhost:1234/v1',
      },
      401,
      `Rejected Basic ${token} (${token}) for gateway-user:gateway!secret; password gateway!secret/gateway%21secret.`,
    );
    expect(response.error).toBe(
      'GPT-Live WebSocket handshake failed (HTTP 401): Rejected [REDACTED] ([REDACTED]) for [REDACTED]; password [REDACTED]/[REDACTED].',
    );
    expect(JSON.stringify(response)).not.toMatch(/gateway!secret|gateway%21secret/);
    expect(JSON.stringify(response)).not.toContain(token);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('redacts the API key and whole short credentials in handshake diagnostics', async () => {
    const response = await failedHandshake(
      { headers: { 'api-key': 'k9z' } },
      403,
      'Rejected fixture-key with api-key k9z, "api-key":"k9z" and key=k9z (k9zz and xk9z are unrelated).',
    );
    expect(response.error).toBe(
      'GPT-Live WebSocket handshake failed (HTTP 403): Rejected [REDACTED] with api-key [REDACTED], "api-key":"[REDACTED]" and key=[REDACTED] (k9zz and xk9z are unrelated).',
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('redacts the bare token after an HTTP auth scheme containing RFC 9110 punctuation', async () => {
    const headers = { Authorization: "!#$%&'*+-.^_`|~Token gateway-secret" };
    const response = await failedHandshake({ headers }, 401, 'invalid token gateway-secret');
    expect(response.error).toContain('invalid token [REDACTED]');
    expect(JSON.stringify(response)).not.toContain('gateway-secret');
  });

  it.each<[OpenAiLiveOptions, string, string]>([
    [
      {
        headers: {
          Cookie: 'plain=secret-one; quoted="secret%2Dtwo"; encoded=%22secret%2Dthree%22',
          Authorization: '9Token gateway-secret',
          'Content-Type': 'application/json',
        },
      },
      'Bad gateway-secret, secret-one, secret-two or secret-three for application/json.',
      'Bad [REDACTED], [REDACTED], [REDACTED] or [REDACTED] for application/json.',
    ],
    [
      { apiKey: undefined, apiBaseUrl: 'http://gateway-user:abc@localhost/v1' },
      'Bad abc for gateway-user:abc@localhost (abcd, xabc).',
      'Bad [REDACTED] for [REDACTED]@localhost (abcd, xabc).',
    ],
    [
      { apiKey: undefined, apiBaseUrl: 'http://gateway-user-key:@localhost/v1' },
      'Bad gateway-user-key.',
      'Bad [REDACTED].',
    ],
    [{ apiKey: undefined, apiBaseUrl: 'http://k9z:@localhost/v1' }, 'Bad k9z.', 'Bad [REDACTED].'],
  ])('redacts echoed credentials from API errors with %j', async (config, message, expected) => {
    const { finish, socket } = await capture(config);
    apiError(socket, { code: 'upstream_error', message });
    const response = await finish();
    expect(response.error).toBe('GPT-Live API error (upstream_error): ' + expected);
    expect(response.metadata?.apiErrors).toMatchObject([
      { code: 'upstream_error', message: expected },
    ]);
  });

  it('uses prompt-scoped headers, including a case-insensitive authorization override', async () => {
    const p = provider({ headers: { 'X-Route': 'provider' } });
    const headers = { authorization: 'Bearer prompt-token', 'X-Route': 'prompt' };
    expect((await handshake(p, { headers })).headers).toEqual({
      'X-OpenAI-Originator': 'promptfoo',
      ...headers,
    });
  });

  it.each([
    ['2027-03-01T07:59:59Z', 0.036],
    ['2027-03-01T08:00:00Z', 0.072],
  ] as const)(
    'prices delegated GPT-6.2 Sol Ultrafast at response creation time %s',
    async (created, expected) => {
      vi.setSystemTime(new Date('2027-03-02T00:00:00Z'));
      const model = 'gpt-6.2-sol';
      const { socket, finish } = await capture({
        delegation: { type: 'responses', responses: { model } },
      });
      delegateResponses(socket);
      responseCreated(socket);
      responseCompleted(socket, {
        model,
        created_at: Date.parse(created) / 1000,
        service_tier: 'ultrafast',
        output: [],
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cache_write_tokens: 0 },
          output_tokens: 1000,
          total_tokens: 2000,
        },
      });
      text(socket);
      await vi.advanceTimersByTimeAsync(100);
      const response = await finish();
      expect(response.error).toBeUndefined();
      expect(response.metadata?.backendCost).toBeCloseTo(expected, 8);
    },
  );

  it.each([
    undefined,
    { ...usage, input_tokens: '10' },
    { ...usage, output_tokens: -1, total_tokens: 9 },
    { ...usage, input_tokens_details: { cached_tokens: -1 } },
    { ...usage, output_tokens_details: { reasoning_tokens: -1 } },
  ])(
    'keeps valid follow-up tokens but withholds cost after invalid or missing usage (%j)',
    async (invalid) => {
      const { finish, socket } = await captureTools(async () => 'shipped');
      responseCreated(socket);
      delegateResponses(socket);
      functionCallDone(socket);
      responseCompleted(socket, { usage: invalid });
      await vi.advanceTimersByTimeAsync(0);
      responseCreated(socket, 'resp_2');
      responseCompleted(socket, { id: 'resp_2', usage });
      text(socket);
      const output = await finish(60);
      expect(output.error).toBeUndefined();
      expect(output.tokenUsage).toMatchObject({ numRequests: 3, total: 15 });
      expect(output.cost).toBeUndefined();
      expect(output.metadata?.backendResponses[0].usage).toBeUndefined();
    },
  );

  it('rejects function calls belonging to another response', async () => {
    const handler = vi.fn().mockResolvedValue('result');
    const { finish, socket } = await captureTools(handler);
    delegateResponses(socket);
    responseCreated(socket);
    functionCallDone(socket, functionCall('call_1'), 'another_response');
    responseCompleted(socket);
    await vi.advanceTimersByTimeAsync(0);
    expect((await finish()).error).toContain('function-call response ID');
    expect(handler).not.toHaveBeenCalled();
  });

  it('runs nested calls with and without explicit response IDs once and bills the continuation', async () => {
    const handler = vi.fn(async (_name: string, args: string) => 'Order ' + JSON.parse(args).id);
    const { finish, socket } = await open(
      provider({
        delegation: lookupDelegation,
        inputCost: 1,
        outputCost: 1,
        functionCallHandler: handler,
      }),
      { inputCost: 0.01, outputCost: 0.02 },
    );
    start(socket);
    responseCreated(socket);
    const item = { ...functionCall('call_1'), arguments: '{"id":42}' };
    functionCallDone(socket, item);
    functionCallDone(socket, item);
    functionCallDone(socket, { ...item, call_id: 'call_2', arguments: '{"id":43}' }, 'resp_1');
    expect(handler).not.toHaveBeenCalled();
    const response = {
      model: 'gpt-4.1-mini',
      usage: {
        ...usage,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 2 },
        untrusted_metadata: { nested: ['discarded'] },
      },
    };
    responseCompleted(socket, response);
    responseCompleted(socket, response);
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).not.toHaveBeenCalled();
    expect(socket.events('response.item.create')).toHaveLength(0);
    expect(socket.events('response.create')).toHaveLength(0);
    delegateResponses(socket);
    delegateResponses(socket);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.events('response.create')).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenNthCalledWith(1, 'lookup', '{"id":42}', expect.any(AbortSignal));
    expect(handler).toHaveBeenNthCalledWith(2, 'lookup', '{"id":43}', expect.any(AbortSignal));
    expect(socket.sent.slice(-3)).toEqual([
      {
        type: 'response.item.create',
        event_id: eventId,
        item: { type: 'function_call_output', call_id: 'call_1', output: 'Order 42' },
      },
      {
        type: 'response.item.create',
        event_id: eventId,
        item: { type: 'function_call_output', call_id: 'call_2', output: 'Order 43' },
      },
      { type: 'response.create', event_id: eventId },
    ]);
    const ids = socket.sent.slice(-3).map((event) => event.event_id);
    expect(new Set(ids).size).toBe(3);
    responseCreated(socket, 'resp_2');
    const second = { input_tokens: 4, output_tokens: 3, total_tokens: 7 };
    responseCompleted(socket, { id: 'resp_2', usage: second });
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    const output = await finish(60);
    expect(output.error).toBeUndefined();
    expect(output.tokenUsage).toMatchObject({
      prompt: 14,
      cached: 3,
      completionDetails: { reasoning: 2, cacheReadInputTokens: 3 },
      completion: 8,
      total: 22,
      numRequests: 3,
    });
    expect(output.cost).toBeCloseTo(0.35);
    expect(output.metadata?.backendCost).toBeCloseTo(0.3);
    expect(output.metadata?.backendResponses).toEqual([
      { id: 'resp_1', model: 'gpt-4.1-mini', usage },
      { id: 'resp_2', model: 'gpt-4.1-mini', usage: second },
    ]);
  });

  it.each([
    ['delete_everything', true, 'handler failed'],
    ['lookup', false, 'no functionCallHandler'],
  ] as const)(
    'rejects unsupported call %s without invoking a tool',
    async (name, configured, error) => {
      const handler = vi.fn();
      const { finish, socket } = await capture({
        delegation: lookupDelegation,
        functionCallHandler: configured ? handler : undefined,
      });
      delegateResponses(socket);
      responseCreated(socket);
      functionCallDone(socket, { ...functionCall('call_1'), name });
      responseCompleted(socket);
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).not.toHaveBeenCalled();
      expect(socket.events('response.create')).toHaveLength(0);
      expect(socket.sent.at(-1)?.type).toBe('session.close');
      expect((await finish()).error).toContain(error);
    },
  );

  it.each([
    [
      ['call_1', 'call_2', 'call_3'],
      ['call_1', 'call_2'],
      'backend function calls exceeded maxToolIterations=2',
    ],
    [['call_1', 'call_1'], ['call_1'], 'backend handler failed'],
  ] as const)(
    'executes only permitted calls across continuations (%j)',
    async (calls, accepted, error) => {
      const handler = vi.fn().mockResolvedValue('result');
      const { finish, socket } = await captureTools(handler, 2);
      delegateResponses(socket);
      for (const [index, call] of calls.entries()) {
        const id = 'resp_' + (index + 1);
        responseCreated(socket, id);
        functionCallDone(socket, functionCall(call));
        responseCompleted(socket, { id });
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(handler).toHaveBeenCalledTimes(accepted.length);
      expect(socket.events('response.create')).toHaveLength(accepted.length);
      expect(socket.events('response.item.create').map((e) => e.item?.call_id)).toEqual(accepted);
      expect(socket.sent.at(-1)?.type).toBe('session.close');
      expect((await finish()).error).toContain(error);
    },
  );

  it.each([
    [2, 2],
    [undefined, 8],
  ] as const)(
    'enforces streamed call limit %s before the response completes',
    async (maxToolIterations, limit) => {
      const handler = vi.fn().mockResolvedValue('result');
      const { finish, socket } = await captureTools(handler, maxToolIterations);
      delegateResponses(socket);
      responseCreated(socket);
      for (let i = 0; i < limit; i++) {
        functionCallDone(socket, functionCall(String(i)));
      }
      expect(socket.events('session.close')).toHaveLength(0);
      functionCallDone(socket, functionCall('overflow'));
      expect(socket.sent.at(-1)?.type).toBe('session.close');
      responseCompleted(socket);
      await vi.advanceTimersByTimeAsync(0);
      expect((await finish()).error).toContain(
        'backend function calls exceeded maxToolIterations=' + limit,
      );
      expect(handler).not.toHaveBeenCalled();
      expect(socket.events('response.item.create')).toHaveLength(0);
      expect(socket.events('response.create')).toHaveLength(0);
    },
  );

  it.each(['response.failed', 'response.incomplete'])(
    'bills %s and closes without invoking its tools',
    async (type) => {
      const handler = vi.fn().mockResolvedValue('result');
      const { finish, socket } = await captureTools(handler);
      delegateResponses(socket);
      responseCreated(socket);
      functionCallDone(socket);
      backend(socket, { type, response: { id: 'resp_1', usage } });
      expect(socket.sent.at(-1)?.type).toBe('session.close');
      const response = await finish();
      expect(response.error).toBe(`GPT-Live backend ${type}.`);
      expect(handler).not.toHaveBeenCalled();
      expect(response.tokenUsage).toMatchObject({ numRequests: 2, total: 15 });
      expect(response.cost).toBeCloseTo(0.010012, 10);
    },
  );

  it('reports a pending delegation even after another backend response was billed', async () => {
    const { finish, socket } = await capture({ ...responsesConfig, cost: 0.01 });
    delegateResponses(socket);
    responseCreated(socket);
    responseCompleted(socket, { usage });
    socket.receive('session.delegation.created', {
      delegation: { id: 'd', target: 'responses' },
    });
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    const response = await finish();
    expect(response.error).toContain('backend work pending');
    expect(response.metadata?.backendCost).toBeCloseTo(0.15);
    expect(response.cost).toBeUndefined();
    expect(response.metadata?.delegations).toEqual([
      { id: 'delegation_1', target: 'responses' },
      { id: 'd', target: 'responses' },
    ]);
  });

  it('reports a delegation arriving after the capture window ended', async () => {
    const { finish, socket } = await capture(responsesConfig);
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    socket.receive('session.delegation.created', {
      offset_ms: 90,
      delegation: { id: 'delegation_1', target: 'responses' },
    });
    const response = await finish();
    expect(response.error).toBe(
      'GPT-Live backend requested work after the capture window ended. Increase responseWindowMs.',
    );
    expect(response.metadata?.delegations).toEqual([
      { id: 'delegation_1', target: 'responses', offsetMs: 90 },
    ]);
  });

  it('bills a late function call without invoking it when the notice arrives after completion', async () => {
    const handler = vi.fn().mockResolvedValue('result');
    const { finish, socket } = await captureTools(handler);
    text(socket);
    await vi.advanceTimersByTimeAsync(100);
    responseCreated(socket);
    functionCallDone(socket);
    responseCompleted(socket, { usage });
    delegateResponses(socket);
    const response = await finish();
    expect(response.error).toContain('after the capture window ended');
    expect(handler).not.toHaveBeenCalled();
    expect(response.cost).toBeCloseTo(0.010012, 10);
  });

  it('sends a file handler’s reply for the raw delegation ID and redacts it in metadata', async ({
    onTestFinished,
  }) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'backend.mjs');
    writeFileSync(file, 'export const reply = (request) => JSON.stringify(request);');
    const result = cliState.withBasePath(dir, () =>
      provider({ delegationHandler: 'file://backend.mjs:reply' }).callApi('My order'),
    );
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = await connect();
    start(socket);
    text(socket, 'order 42', 'input', 5, 24);
    const id = 'opaque-fixture-key';
    clientDelegation(socket, id, 42);
    clientDelegation(socket, id, 42);
    await vi.advanceTimersByTimeAsync(0);
    const [append] = delegationResults(socket);
    expect(delegationResults(socket)).toEqual([
      {
        type: 'session.commentary.append',
        event_id: eventId,
        delegation_id: id,
        content: expect.any(String),
      },
    ]);
    expect(JSON.parse(append.content!)).toEqual({
      id,
      offsetMs: 42,
      input: [
        { role: 'user', type: 'message', content: [{ type: 'input_text', text: 'My order' }] },
      ],
      transcript: [{ role: 'user', delta: 'order 42', start_ms: 5, end_ms: 24 }],
    });
    socket.receive('session.commentary.appended', { client_event_id: append.event_id });
    text(socket, 'Shipped.');
    closed(socket);
    const output = await result;
    expect(output.error).toBeUndefined();
    expect(output.cost).toBeUndefined();
    expect(output.metadata?.backendCost).toBeUndefined();
    expect(output.metadata?.voiceCost).toBeCloseTo(0.01);
    expect(output.metadata?.delegations).toEqual([
      { id: 'opaque-[REDACTED]', target: 'client', offsetMs: 42 },
    ]);
    expect(JSON.stringify(output)).not.toContain('fixture-key');
  });

  it('aborts client work when capture closes and ignores a result during finalization', async () => {
    const held = createDeferred<string>();
    const handler = vi.fn<LiveDelegationHandler>(() => held.promise);
    const { finish, socket } = await capture({ delegationHandler: handler });
    clientDelegation(socket, 'd');
    const signal = handler.mock.calls[0][1];
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(signal.aborted).toBe(true);
    held.resolve('sensitive late result');
    await vi.advanceTimersByTimeAsync(0);
    expect(delegationResults(socket)).toEqual([]);
    expect((await finish()).error).toContain('backend work pending');
  });

  it('isolates each handler’s mutable snapshot from later requests and the graded transcript', async () => {
    const handler = vi.fn<LiveDelegationHandler>().mockResolvedValue('ok');
    const { finish, socket } = await capture({ delegationHandler: handler });
    text(socket, 'original');
    clientDelegation(socket, 'first');
    const [first] = handler.mock.calls[0];
    first.transcript[0].delta = 'mutated';
    first.input[0].content[0].text = 'mutated';
    text(socket, ' answer');
    clientDelegation(socket, 'second');
    const [second] = handler.mock.calls[1];
    expect(first.transcript).toHaveLength(1);
    expect(second.input[0].content[0].text).toBe('Hi');
    expect(second.transcript.map((t) => t.delta)).toEqual(['original', ' answer']);
    await vi.advanceTimersByTimeAsync(0);
    for (const append of delegationResults(socket)) {
      socket.receive('session.commentary.appended', { client_event_id: append.event_id });
    }
    const response = await finish();
    expect(response.output).toBe('original answer');
    expect(response.error).toBeUndefined();
  });

  it.each([undefined, null, '42', -1])(
    'rejects an invalid delegation offset %s before calling the handler',
    async (offset) => {
      const handler = vi.fn().mockResolvedValue('result');
      const { finish, socket } = await capture({ delegationHandler: handler });
      socket.receive('session.delegation.created', {
        offset_ms: offset,
        delegation: { id: 'invalid-offset', target: 'client' },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect((await finish()).error).toContain('Invalid GPT-Live delegation offset');
      expect(handler).not.toHaveBeenCalled();
    },
  );

  const clientCapError =
    'GPT-Live client delegations exceeded maxToolIterations=2. Increase maxToolIterations if the eval needs more delegations.';

  it.each([
    { kind: 'UTF-8 at the limit', content: '🙂'.repeat(16_384), oversized: false },
    { kind: 'UTF-8 over the limit', content: '🙂'.repeat(16_384) + 'x', oversized: true },
  ])('bounds client commentary before sending: $kind', async ({ content, oversized }) => {
    const { finish, socket } = await capture({ delegationHandler: async () => content });
    text(socket);
    clientDelegation(socket, 'd');
    await vi.advanceTimersByTimeAsync(0);
    const appends = delegationResults(socket);
    expect(appends).toHaveLength(oversized ? 0 : 1);
    if (!oversized) {
      expect(appends[0].content).toBe(content);
      socket.receive('session.commentary.appended', { client_event_id: appends[0].event_id });
    }
    const response = await finish();
    expect(response.error).toBe(
      oversized
        ? 'GPT-Live client commentary exceeded 64 KiB. Return a shorter delegation result.'
        : undefined,
    );
  });

  it('rejects oversized function results before sending or continuing the response', async () => {
    const { finish, socket } = await captureTools(async () => 'x'.repeat(1_048_577));
    delegateResponses(socket);
    responseCreated(socket);
    functionCallDone(socket);
    responseCompleted(socket);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.events('response.item.create')).toHaveLength(0);
    expect(socket.events('response.create')).toHaveLength(0);
    expect((await finish()).error).toBe(
      'GPT-Live function result exceeded 1 MiB. Return a shorter result.',
    );
  });

  it.each(['text', 'entries'])('bounds pending client snapshot %s before cloning', async (kind) => {
    const held = createDeferred<string>();
    const handler = vi.fn(() => held.promise);
    const { finish, socket } = await capture(
      { delegationHandler: handler },
      kind === 'text' ? 'x'.repeat(2_000_000) : 'Hi',
    );
    if (kind === 'entries') {
      for (let index = 0; index < 20_000; index++) {
        text(socket, '', 'input');
      }
    }
    for (let index = 0; index < 5; index++) {
      clientDelegation(socket, `d${index}`);
    }
    const response = await finish();
    held.resolve('late result');
    await vi.advanceTimersByTimeAsync(0);
    expect(response.error).toContain('client delegation snapshots exceeded');
    expect(handler).toHaveBeenCalledTimes(kind === 'text' ? 4 : 2);
    expect(delegationResults(socket)).toHaveLength(0);
  });

  it('releases the client snapshot budget when a handler settles', async () => {
    const handler = vi.fn().mockResolvedValue('result');
    const { finish, socket } = await capture({ delegationHandler: handler, maxToolIterations: 16 });
    text(socket, 'x'.repeat(1_000_000));
    for (let index = 0; index < 9; index++) {
      clientDelegation(socket, `d${index}`);
      await vi.advanceTimersByTimeAsync(0);
      socket.receive('session.commentary.appended', {
        client_event_id: delegationResults(socket).at(-1)!.event_id,
      });
    }
    await vi.advanceTimersByTimeAsync(100);
    expect((await finish()).error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(9);
  });

  it('caps managed Responses delegations without counting repeated IDs', async () => {
    const { finish, socket } = await capture({ ...responsesConfig, maxToolIterations: 2 });
    for (const id of ['d1', 'd1', 'd2']) {
      socket.receive('session.delegation.created', { delegation: { id, target: 'responses' } });
    }
    expect(socket.events('session.close')).toHaveLength(0);
    for (const id of ['d3', 'd4']) {
      socket.receive('session.delegation.created', { delegation: { id, target: 'responses' } });
    }
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    const response = await finish();
    expect(response.error).toContain('Responses delegations exceeded maxToolIterations=2');
    expect(response.metadata?.delegations).toHaveLength(2);
  });

  it('stops a client delegation loop at maxToolIterations without counting repeated IDs', async () => {
    const handler = vi.fn().mockResolvedValue('The order shipped.');
    const { finish, socket } = await capture({ delegationHandler: handler, maxToolIterations: 2 });
    text(socket);
    for (const id of ['d1', 'd1', 'd2']) {
      clientDelegation(socket, id);
      await vi.advanceTimersByTimeAsync(0);
    }
    // The repeated ID runs once and doesn't count toward the cap.
    expect(handler).toHaveBeenCalledTimes(2);
    expect(delegationResults(socket).map((event) => event.delegation_id)).toEqual(['d1', 'd2']);
    expect(socket.events('session.close')).toHaveLength(0);
    clientDelegation(socket, 'd3');
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    expect((await finish()).error).toBe(clientCapError);
  });

  it('caps a burst of client delegations before any handler finishes', async () => {
    const held = createDeferred<string>();
    const handler = vi.fn<LiveDelegationHandler>(() => held.promise);
    const { finish, socket } = await capture({ delegationHandler: handler, maxToolIterations: 2 });
    text(socket);
    for (const id of ['d1', 'd2', 'd3', 'd4']) {
      clientDelegation(socket, id);
    }
    expect(handler).toHaveBeenCalledTimes(2);
    expect(socket.sent.at(-1)?.type).toBe('session.close');
    expect(handler.mock.calls[0][1].aborted).toBe(true);
    held.resolve('late result');
    await vi.advanceTimersByTimeAsync(0);
    expect(delegationResults(socket)).toHaveLength(0);
    expect((await finish()).error).toBe(clientCapError);
  });

  it('releases HTTPS_PROXY after a failed upgrade and respects NO_PROXY on retry', async () => {
    mockProcessEnv({ HTTPS_PROXY: 'http://proxy.example:8080' });
    const p = provider();
    const { result, socket } = await open(p);
    expect(socket.options.agent?.getProxyForUrl(socket.url)).toBe('http://proxy.example:8080');
    const destroy = vi.spyOn(socket.options.agent!, 'destroy');
    socket.emit('error', Object.assign(new Error('sensitive details'), { code: 'ENOTFOUND' }));
    expect((await result).error).toContain('(ENOTFOUND)');
    expect((await result).error).not.toContain('sensitive details');
    expect(destroy).toHaveBeenCalledOnce();
    mockProcessEnv({ NO_PROXY: 'api.openai.com' });
    const retry = await open(p);
    expect(retry.socket.options.agent).toBeUndefined();
    start(retry.socket);
    text(retry.socket);
    expect((await retry.finish()).error).toBeUndefined();
  });

  it('reports a handler failure without returning its exception text', async () => {
    const { finish, socket } = await capture({
      delegationHandler: async () => {
        throw new Error('secret-api-key');
      },
    });
    clientDelegation(socket, 'd');
    await vi.advanceTimersByTimeAsync(0);
    const output = await finish();
    expect(output.error).toBe('GPT-Live backend handler failed.');
    expect(JSON.stringify(output)).not.toContain('secret-api-key');
  });

  it.each([
    ['audio/pcmu', 255, [-31100, -30076, -29052]],
    ['audio/pcma', 213, [-5248, -6016, -5760]],
  ] as const)(
    'streams %s silence and converts output to playable PCM16 WAV',
    async (type, silence, samples) => {
      const { finish, socket } = await capture({ audio: { format: { type, rate: 8000 } } });
      expect(Buffer.from(socket.sent[2].audio!, 'base64')).toEqual(Buffer.alloc(160, silence));
      socket.receive('session.output_audio.delta', { delta: 'AQID' });
      await vi.advanceTimersByTimeAsync(100);
      const response = await finish();
      expect(response.error).toBeUndefined();
      const audio = response.audio!;
      expect(audio).toMatchObject({ format: 'wav', sampleRate: 8000 });
      const wav = Buffer.from(audio.data!, 'base64');
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wav.readUInt32LE(24)).toBe(8000);
      expect([wav.readInt16LE(44), wav.readInt16LE(46), wav.readInt16LE(48)]).toEqual(samples);
    },
  );
});
