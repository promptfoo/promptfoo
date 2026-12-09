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
};

const decode = (value: InvokeModelWithBidirectionalStreamInput): Event =>
  JSON.parse(new TextDecoder().decode(value.chunk?.bytes)).event;
const chunk = (value: string) => ({ chunk: { bytes: new TextEncoder().encode(value) } });
const encode = (event: object) => chunk(JSON.stringify({ event }));

async function collect(input: Input, audioEnded?: () => void) {
  const events: Event[] = [];
  for await (const value of input) {
    const event = decode(value);
    if (event.contentEnd && events.at(-1)?.audioInput) {
      audioEnded?.();
    }
    events.push(event);
  }
  return events;
}

const send = vi.fn<(input: Input) => Promise<{ body?: AsyncIterable<ReturnType<typeof chunk>> }>>();
let provider: NovaSonicProvider;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
  provider = new NovaSonicProvider(undefined, { config: { region: 'us-east-1' } });
  send.mockReset();
  vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockImplementation((command) => {
    return send((command as InvokeModelWithBidirectionalStreamCommand).input.body!);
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
  send.mockResolvedValue({});
  const history = Array.from({ length: 50 }, (_, i) => `${i}: 雪`);
  const messages = [...history, 'AQI='].map((text) => ({ role: 'user', content: [{ text }] }));

  await Promise.all([provider.callApi(JSON.stringify(messages)), provider.callApi('AwQ=')]);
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
    return {};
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
    request = collect(input, () => audioEnded.resolve());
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
