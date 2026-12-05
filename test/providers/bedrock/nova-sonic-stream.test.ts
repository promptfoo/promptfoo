import { InvokeModelWithBidirectionalStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NovaSonicProvider } from '../../../src/providers/bedrock/nova-sonic';
import { createDeferred } from '../../util/utils';
import type { InvokeModelWithBidirectionalStreamInput } from '@aws-sdk/client-bedrock-runtime';

type Input = AsyncIterable<InvokeModelWithBidirectionalStreamInput>;
type Event = Record<string, any>;

type SessionAccess = {
  createSession(id: string): { promptName: string; input: Input };
  sendEvent(id: string, event: { event: Event }): void;
  sessions: Map<string, unknown>;
};

function decode(value: InvokeModelWithBidirectionalStreamInput): Event {
  return JSON.parse(new TextDecoder().decode(value.chunk?.bytes)).event;
}

function encode(event: Event) {
  return { chunk: { bytes: new TextEncoder().encode(JSON.stringify({ event })) } };
}

async function collect(input: Input, onEvent?: (event: Event) => void): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of input) {
    const decoded = decode(event);
    events.push(decoded);
    onEvent?.(decoded);
  }
  return events;
}

// Reply during upload, after the SDK has pulled the first audio chunk.
function replyDuringUpload(
  provider: NovaSonicProvider,
  reply: () => unknown,
  onEvent?: (event: Event) => void,
) {
  const audio = createDeferred<void>();
  let events: Promise<Event[]>;
  const send = vi.fn(
    async (
      command: InvokeModelWithBidirectionalStreamCommand,
      _options: { abortSignal: AbortSignal },
    ) => {
      events = collect(command.input.body!, (event) => {
        if (event.audioInput) {
          audio.resolve();
        }
        onEvent?.(event);
      });
      await audio.promise;
      return reply();
    },
  );
  Object.assign(provider, { bedrockClient: { send } });
  return {
    get events() {
      return events;
    },
    get signal() {
      return send.mock.calls[0][1].abortSignal;
    },
    audio: audio.promise,
  };
}

vi.mock('../../../src/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe('Nova Sonic request stream', () => {
  let provider: NovaSonicProvider;
  let session: SessionAccess;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    provider = new NovaSonicProvider();
    session = provider as unknown as SessionAccess;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('drains buffered events and both protocol terminators before EOF', async () => {
    const { promptName, input } = session.createSession('buffered');
    for (let index = 0; index < 50; index++) {
      await session.sendEvent('buffered', { event: { textInput: { content: `${index}: 雪` } } });
    }
    const ending = provider.endSession('buffered');
    await vi.runAllTimersAsync();
    await ending;

    const events = await collect(input);
    expect(events).toEqual([
      ...Array.from({ length: 50 }, (_, index) => ({ textInput: { content: `${index}: 雪` } })),
      { promptEnd: { promptName } },
      { sessionEnd: {} },
    ]);
    await session.sendEvent('buffered', { event: { textInput: { content: 'too late' } } });
    await expect(input[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
    await provider.endSession('buffered');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes an empty reader and serializes concurrent reads without losing events', async () => {
    const input = session.createSession('pending').input[Symbol.asyncIterator]();
    const first = input.next();
    const second = input.next();
    await session.sendEvent('pending', { event: { first: {} } });
    await session.sendEvent('pending', { event: { second: {} } });
    expect(decode((await first).value)).toEqual({ first: {} });
    expect(decode((await second).value)).toEqual({ second: {} });

    const remaining = collect({ [Symbol.asyncIterator]: () => input });
    const ending = provider.endSession('pending');
    await vi.runAllTimersAsync();
    await ending;
    expect((await remaining).map((event) => Object.keys(event)[0])).toEqual([
      'promptEnd',
      'sessionEnd',
    ]);
  });

  it('isolates concurrent sessions', async () => {
    const one = collect(session.createSession('one').input);
    const two = collect(session.createSession('two').input);
    await session.sendEvent('one', { event: { textInput: { content: 'one' } } });
    await session.sendEvent('two', { event: { textInput: { content: 'two' } } });
    const endings = Promise.all([provider.endSession('one'), provider.endSession('two')]);
    await vi.runAllTimersAsync();
    await endings;
    expect((await one)[0]).toEqual({ textInput: { content: 'one' } });
    expect((await two)[0]).toEqual({ textInput: { content: 'two' } });
    expect(await one).toHaveLength(3);
    expect(await two).toHaveLength(3);
  });

  it('allows the transport to stop consuming without accepting later events', async () => {
    const input = session.createSession('cancelled').input[Symbol.asyncIterator]();
    await session.sendEvent('cancelled', { event: { first: {} } });
    expect(decode((await input.next()).value)).toEqual({ first: {} });
    await input.return?.();
    await session.sendEvent('cancelled', { event: { tooLate: {} } });
    await provider.endSession('cancelled');
    await expect(input.next()).resolves.toMatchObject({ done: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['Use short answers', undefined, 'Use short answers'],
    [
      [
        { type: 'input_text', text: 'Be concise' },
        { type: 'text', text: 'Use French' },
      ],
      undefined,
      'Be concise\nUse French',
    ],
    ['Use short answers', 'Use full sentences', 'Use full sentences'],
    ['Use short answers', '', ''],
  ] as const)(
    'sends the system instruction from %j with metadata override %j before chat history',
    async (content, systemPrompt, expected) => {
      const request = replyDuringUpload(provider, () => ({
        body: [encode({ completionEnd: {} })],
      }));
      const prompt = JSON.stringify([
        { role: 'system', content },
        { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
        { role: 'user', content: [{ type: 'audio', text: 'YXVkaW8=' }] },
      ]);
      const call = provider.callApi(prompt, {
        prompt: { raw: prompt, label: 'conversation' },
        vars: {},
        test: { metadata: { systemPrompt }, vars: {} },
      });
      await request.audio;
      await vi.runAllTimersAsync();
      expect((await call).error).toBeUndefined();
      const events = await request.events;
      expect(
        events?.flatMap(({ contentStart }) => (contentStart ? [contentStart.role] : [])),
      ).toEqual(['SYSTEM', 'USER', 'ASSISTANT', 'USER']);
      expect(events?.flatMap(({ textInput }) => (textInput ? [textInput.content] : []))).toEqual([
        expected,
        'Hello',
        'Hi',
      ]);
      expect(events?.find(({ audioInput }) => audioInput)?.audioInput.content).toBe('YXVkaW8=');
    },
  );

  it.each(['request rejection', 'response exception', 'premature EOF'])(
    'cancels the remaining audio after a %s',
    async (failure) => {
      const error = new Error('Bedrock rejected the upload');
      const request = replyDuringUpload(provider, () => {
        if (failure === 'request rejection') {
          throw error;
        }
        return {
          body: (async function* () {
            yield encode({ completionStart: {} });
            yield encode({ textOutput: { role: 'ASSISTANT', content: 'Partial result' } });
            yield encode({ contentEnd: { stopReason: 'END_TURN' } });
            yield encode({ usageEvent: { totalTokens: 12 } });
            if (failure === 'response exception') {
              throw error;
            }
          })(),
        };
      });

      const call = provider.callApi('A'.repeat(80 * 1024));
      await request.audio;
      await vi.runAllTimersAsync();
      const result = await call;

      expect(result.error).toBe(
        failure === 'premature EOF'
          ? 'Nova Sonic response stream ended before completionEnd'
          : error.message,
      );
      expect(result.output).toBeUndefined();
      expect(result.tokenUsage).toEqual(
        failure === 'request rejection' ? { numRequests: 1 } : { numRequests: 1, total: 12 },
      );
      expect((await request.events).filter((event) => event.audioInput)).toHaveLength(1);
      expect(request.signal.aborted).toBe(true);
      expect(session.sessions.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('sends the remaining audio before promptEnd when END_TURN arrives during upload', async () => {
    const promptEnded = createDeferred<void>();
    const request = replyDuringUpload(
      provider,
      () => ({
        body: (async function* () {
          yield encode({ completionStart: {} });
          yield encode({ contentEnd: { stopReason: 'END_TURN' } });
          await promptEnded.promise;
          yield encode({ textOutput: { role: 'ASSISTANT', content: 'Complete result' } });
          yield encode({ completionEnd: {} });
        })(),
      }),
      (event) => {
        if (event.promptEnd) {
          promptEnded.resolve();
        }
      },
    );
    const audio = 'A'.repeat(1024) + 'B'.repeat(1024) + 'CC==';
    const call = provider.callApi(audio);
    await request.audio;
    await vi.runAllTimersAsync();
    expect((await call).output).toBe('Complete result\n');
    const events = await request.events;
    expect(events.slice(-6).map((event) => Object.keys(event)[0])).toEqual([
      'audioInput',
      'audioInput',
      'audioInput',
      'contentEnd',
      'promptEnd',
      'sessionEnd',
    ]);
    expect(events.map((event) => event.audioInput?.content).join('')).toBe(audio);
    expect(request.signal.aborted).toBe(false);
  });

  it('propagates a caller abort to the transport and stops audio', async () => {
    const controller = new AbortController();
    const request = replyDuringUpload(provider, () => {
      controller.abort(new Error('Upload cancelled'));
      return { body: [] };
    });
    const call = provider.callApi('A'.repeat(8192), undefined, { abortSignal: controller.signal });
    await request.audio;
    await vi.runAllTimersAsync();
    expect((await call).error).toBe('Upload cancelled');
    expect(request.signal.reason).toBe(controller.signal.reason);
    expect((await request.events).filter((event) => event.audioInput)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['success', 'response error', 'request error', 'malformed response'])(
    'finishes the actual provider request after %s',
    async (outcome) => {
      const request = replyDuringUpload(provider, () => {
        if (outcome === 'request error') {
          throw new Error('access denied by Bedrock');
        }
        return {
          body: (async function* () {
            if (outcome === 'response error') {
              throw new Error('connection timed out');
            }
            if (outcome === 'malformed response') {
              yield { chunk: { bytes: new TextEncoder().encode('{invalid JSON') } };
              return;
            }
            yield encode({ textOutput: { role: 'ASSISTANT', content: 'Hello from Sonic' } });
            yield encode({ contentEnd: { stopReason: 'END_TURN' } });
          })(),
        };
      });
      const resultPromise = provider.callApi('YXVkaW8=');
      await request.audio;
      await vi.runAllTimersAsync();
      const result = await resultPromise;
      const events = await request.events;
      expect(events?.map((event) => Object.keys(event)[0])).toEqual([
        'sessionStart',
        'promptStart',
        'contentStart',
        'textInput',
        'contentEnd',
        'contentStart',
        'audioInput',
        'contentEnd',
        'promptEnd',
        'sessionEnd',
      ]);
      expect(events?.[6].audioInput.content).toBe('YXVkaW8=');
      if (outcome === 'success') {
        expect(result).toMatchObject({ output: 'Hello from Sonic\n', cached: false });
        expect(result.error).toBeUndefined();
      } else {
        expect(result.error).toBeTruthy();
        expect(result.metadata?.errorType).toBe(
          outcome === 'request error'
            ? 'api'
            : outcome === 'response error'
              ? 'timeout'
              : 'parsing',
        );
      }
      expect(session.sessions.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
