import {
  BedrockRuntimeClient,
  type InvokeModelWithBidirectionalStreamCommand,
  type InvokeModelWithBidirectionalStreamInput,
} from '@aws-sdk/client-bedrock-runtime';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NovaSonicProvider } from '../../../src/providers/bedrock/nova-sonic';
import { createDeferred } from '../../util/utils';

type Input = AsyncIterable<InvokeModelWithBidirectionalStreamInput>;
type Event = {
  textInput?: { content: string };
  audioInput?: { content: string };
  contentEnd?: { contentName: string };
  promptStart?: { promptName: string };
  promptEnd?: { promptName: string };
};

const decode = (value: InvokeModelWithBidirectionalStreamInput): Event =>
  JSON.parse(new TextDecoder().decode(value.chunk?.bytes)).event;
const chunk = (value: string) => ({ chunk: { bytes: new TextEncoder().encode(value) } });
const encode = (event: object) => chunk(JSON.stringify({ event }));

async function collect(input: Input, observe?: (event: Event) => void) {
  const events: Event[] = [];
  for await (const value of input) {
    const event = decode(value);
    observe?.(event);
    events.push(event);
  }
  return events;
}

type Body = AsyncIterable<ReturnType<typeof chunk>>;
const send = vi.fn<(input: Input, signal?: AbortSignal) => Promise<{ body: Body }>>();

async function* endTurn() {
  yield encode({ contentEnd: { stopReason: 'END_TURN' } });
}
let provider: NovaSonicProvider;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
  provider = new NovaSonicProvider(undefined, { config: { region: 'us-east-1' } });
  send.mockReset();
  vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockImplementation((command, options) => {
    return send(
      (command as InvokeModelWithBidirectionalStreamCommand).input.body!,
      (options as { abortSignal?: AbortSignal })?.abortSignal,
    );
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function expectCleanSession() {
  expect(provider['sessions'].size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
}

it('buffers each concurrent request through both terminators for a slow reader', async () => {
  send.mockImplementation(async () => ({ body: endTurn() }));
  const history = Array.from({ length: 50 }, (_, i) => `${i}: 雪`);
  const messages = [...history, 'AQI='].map((text) => ({ role: 'user', content: [{ text }] }));

  const results = await Promise.all([
    provider.callApi(JSON.stringify(messages)),
    provider.callApi('AwQ='),
  ]);
  expect(results.map((result) => result.error)).toEqual([undefined, undefined]);
  expect(send).toHaveBeenCalledTimes(2);
  // The SDK may finish reading the input after callApi has closed both sessions.
  const requests = await Promise.all(send.mock.calls.map(([input]) => collect(input)));
  const [short, long] = requests.sort((a, b) => a.length - b.length);
  const texts = (events: Event[]) =>
    events.flatMap((e) => (e.textInput ? [e.textInput.content] : []));
  const audio = (events: Event[]) =>
    events.flatMap((e) => (e.audioInput ? [e.audioInput.content] : []));
  expect(texts(short)).toEqual(['']);
  expect(audio(short)).toEqual(['AwQ=']);
  expect(texts(long)).toEqual(['', ...history]);
  expect(audio(long)).toEqual(['AQI=']);
  for (const events of requests) {
    const { promptName } = events[1].promptStart!;
    expect(events.slice(-2)).toEqual([{ promptEnd: { promptName } }, { sessionEnd: {} }]);
  }
  expectCleanSession();
});

it('wakes waiting readers in order and closes a cancelled request', async () => {
  let reader!: AsyncIterator<InvokeModelWithBidirectionalStreamInput>;
  const events: Event[] = [];
  send.mockImplementation(async (input) => {
    reader = input[Symbol.asyncIterator]();
    const values = await Promise.all([reader.next(), reader.next()]);
    events.push(...values.map(({ value }) => decode(value)));
    await reader.return!();
    return { body: endTurn() };
  });

  expect((await provider.callApi('AQI=')).error).toBeUndefined();
  expect(events.map((e) => Object.keys(e))).toEqual([['sessionStart'], ['promptStart']]);
  expect((await reader.next()).done).toBe(true);
  expectCleanSession();
});

it.each([
  ['success', undefined],
  ['response error', 'timeout'],
  ['request error', 'api'],
  ['malformed response', 'parsing'],
] as const)('finishes the actual provider request after %s', async (outcome, errorType) => {
  async function* respond() {
    if (outcome === 'response error') {
      throw new Error('connection timed out');
    }
    if (outcome === 'malformed response') {
      yield chunk('{invalid JSON');
      return;
    }
    yield encode({ textOutput: { role: 'ASSISTANT', content: 'Hello from Sonic' } });
    yield encode({ contentEnd: { stopReason: 'END_TURN' } });
  }

  let request!: Promise<Event[]>;
  send.mockImplementation(async (input) => {
    const audioEnded = createDeferred<void>();
    let receivedAudio = false;
    request = collect(input, (event) => {
      if (event.audioInput) {
        receivedAudio = true;
      }
      if (receivedAudio && event.contentEnd) {
        audioEnded.resolve();
      }
    });
    await audioEnded.promise;
    if (outcome === 'request error') {
      throw new Error('access denied by Bedrock');
    }
    return { body: respond() };
  });

  const result = await provider.callApi('YXVkaW8=');
  const events = await request;
  expect(send).toHaveBeenCalledOnce();
  expect(events.map((e) => Object.keys(e)[0])).toEqual([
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
  expect(events[6].audioInput?.content).toBe('YXVkaW8=');
  if (errorType) {
    expect(result.error).toBeTruthy();
    expect(result.metadata?.errorType).toBe(errorType);
  } else {
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ output: 'Hello from Sonic\n', cached: false });
  }
  expectCleanSession();
});

function replyDuringUpload(respond: () => Body, observe?: (event: Event) => void) {
  const audio = createDeferred<void>();
  let request!: Promise<Event[]>;
  send.mockImplementation(async (input) => {
    request = collect(input, (event) => {
      if (event.audioInput) {
        audio.resolve();
      }
      observe?.(event);
    });
    await audio.promise;
    return { body: respond() };
  });
  return () => request;
}

it.each(['rejection', 'reset', 'early EOF', 'unframed EOF'])(
  'stops sending audio and rejects partial transcripts on %s',
  async (failure) => {
    const error = new Error('Bedrock rejected the upload');
    async function* response() {
      if (failure !== 'unframed EOF') {
        yield encode({ completionStart: {} });
      }
      yield encode({ textOutput: { role: 'ASSISTANT', content: 'Partial result' } });
      if (failure !== 'unframed EOF') {
        yield encode({ contentEnd: { stopReason: 'END_TURN' } });
      }
      yield encode({ usageEvent: { totalTokens: 12 } });
      if (failure === 'reset') {
        throw error;
      }
    }
    const sent = replyDuringUpload(() => {
      if (failure === 'rejection') {
        throw error;
      }
      return response();
    });
    const result = await provider.callApi('A'.repeat(80 * 1024));
    expect(result.error).toBe(
      failure.endsWith('EOF')
        ? 'Nova Sonic response stream ended before completionEnd'
        : error.message,
    );
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage).toEqual(
      failure === 'rejection' ? { numRequests: 1 } : { numRequests: 1, total: 12 },
    );
    expect((await sent()).filter((event) => event.audioInput)).toHaveLength(1);
    expect(send.mock.calls[0][1]?.aborted).toBe(true);
    expectCleanSession();
  },
);

it('sends the remaining audio before promptEnd when END_TURN arrives during upload', async () => {
  const promptEnded = createDeferred<void>();
  const sent = replyDuringUpload(
    async function* () {
      yield encode({ completionStart: {} });
      yield* endTurn();
      await promptEnded.promise;
      yield encode({ textOutput: { role: 'ASSISTANT', content: 'Complete result' } });
      yield encode({ completionEnd: {} });
    },
    (event) => {
      if (event.promptEnd) {
        promptEnded.resolve();
      }
    },
  );
  const audio = 'A'.repeat(1024) + 'B'.repeat(1024) + 'CC==';
  expect((await provider.callApi(audio)).output).toBe('Complete result\n');
  const events = await sent();
  expect(events.slice(-6).map((event) => Object.keys(event)[0])).toEqual([
    'audioInput',
    'audioInput',
    'audioInput',
    'contentEnd',
    'promptEnd',
    'sessionEnd',
  ]);
  expect(events.map((event) => event.audioInput?.content).join('')).toBe(audio);
  expect(send.mock.calls[0][1]?.aborted).toBe(false);
  expectCleanSession();
});

it('forwards caller cancellation to the transport and stops uploading', async () => {
  const controller = new AbortController();
  const sent = replyDuringUpload(() => {
    controller.abort(new Error('Upload cancelled'));
    return endTurn();
  });
  const result = await provider.callApi('A'.repeat(8192), undefined, {
    abortSignal: controller.signal,
  });
  expect(result.error).toBe('Upload cancelled');
  expect(send.mock.calls[0][1]?.reason).toBe(controller.signal.reason);
  expect((await sent()).filter((event) => event.audioInput)).toHaveLength(1);
  expectCleanSession();
});
