import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderEnvOverridesSchema } from '../src/contracts/env';
import * as providerFetch from '../src/providers/fetch';
import { loadApiProvider } from '../src/providers/index';
import { SlackProvider } from '../src/providers/slack';
import { mockHttp } from './providers/mockHttp';

import type { SlackProviderOptions } from '../src/providers/slack';

const transport = mockHttp('SLACK_');
const target = 'U456';
const conversation = 'D789';
const posted = { channel: conversation, ts: '100.001' };
const own = { type: 'message', text: 'prompt', ts: posted.ts, user: target };
const bot = { type: 'message', text: 'bot', ts: '100.002', bot_id: 'B01' };
const event = { type: 'reaction_added', text: 'event', ts: '100.003', user: target };
const other = { type: 'message', text: 'another user', ts: '100.004', user: 'U123' };
const first = { type: 'message', text: 'first reply', ts: '100.005', user: target };
const second = { type: 'message', text: 'second reply', ts: '100.006', user: target };

function reply(...results: Record<string, unknown>[]) {
  for (const result of results) {
    transport.mockResolvedValueOnce(Response.json({ ok: true, ...result }));
  }
}

async function request(index: number) {
  const [outgoing] = transport.mock.calls[index];
  const { url, method, headers } = outgoing;
  return {
    url,
    method,
    token: headers.get('authorization'),
    silent: headers.get('x-promptfoo-silent'),
    body: Object.fromEntries(await outgoing.formData()),
  };
}

async function ask(config?: SlackProviderOptions['config']) {
  const provider = new SlackProvider({ config: { channel: target, timeout: 2000, ...config } });
  const result = provider.callApi('prompt');
  await vi.runAllTimersAsync();
  return result;
}

async function expectHistory(channel: string) {
  expect(transport.mock.calls.length).toBeGreaterThan(1);
  for (let index = 1; index < transport.mock.calls.length; index++) {
    expect(await request(index)).toMatchObject({
      url: 'https://slack.com/api/conversations.history',
      body: { channel, oldest: posted.ts },
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('SLACK_BOT_TOKEN', 'process');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Slack authentication and routing', () => {
  it('requires a channel and a string token', () => {
    expect(() => new SlackProvider()).toThrow('channel ID');
    vi.stubEnv('SLACK_BOT_TOKEN', undefined);
    expect(() => new SlackProvider({ config: { channel: target } })).toThrow('SLACK_BOT_TOKEN');
    expect(() => ProviderEnvOverridesSchema.parse({ SLACK_BOT_TOKEN: 123 })).toThrow();
  });

  it.each([
    ['slack', 'C001'],
    ['slack:C123', 'C123'],
    ['slack:user:U456', 'U456'],
  ])('posts to the %s target with the validated provider token', async (path, channel) => {
    const env = ProviderEnvOverridesSchema.parse({ SLACK_BOT_TOKEN: 'scoped' });
    const provider = await loadApiProvider(path, {
      env: { SLACK_BOT_TOKEN: 'suite' },
      options: { env, config: { channel: 'C001' } },
    });
    reply({ ts: posted.ts }, { messages: [first] });
    await expect(provider.callApi('prompt')).resolves.toMatchObject({
      output: first.text,
      metadata: { channel },
    });
    expect(await request(0)).toMatchObject({
      url: 'https://slack.com/api/chat.postMessage',
      method: 'POST',
      token: 'Bearer scoped',
      silent: 'true',
      body: { channel, text: 'prompt', mrkdwn: 'true' },
    });
    await expectHistory(channel);
  });

  it('uses an explicit token before scoped and process tokens', async () => {
    using proxy = vi.spyOn(providerFetch, 'fetchWithProviderProxy');
    const provider = new SlackProvider({
      id: 'my-slack',
      config: { channel: target, token: 'explicit' },
      env: { SLACK_BOT_TOKEN: 'scoped' },
    });
    reply(posted, { messages: [first] });
    await provider.callApi('prompt');
    expect(proxy.mock.calls.map(([url]) => url)).toEqual(
      transport.mock.calls.map(([req]) => req.url),
    );
    expect((await request(0)).token).toBe('Bearer explicit');
    expect(provider.id()).toBe('my-slack');
    expect(new SlackProvider({ config: { channel: target } }).id()).toBe('slack');
  });
});

describe('Slack conversation history', () => {
  it('posts a formatted thread message and waits for the earliest human reply in the DM', async () => {
    reply(posted, { messages: [event, bot, own] }, { messages: [second, first] });
    const result = await ask({
      threadTs: '99.001',
      includeThread: true,
      formatMessage: (text) => '*' + text + '*',
    });
    expect(await request(0)).toMatchObject({
      token: 'Bearer process',
      body: { channel: target, text: '*prompt*', thread_ts: '99.001' },
    });
    for (const index of [1, 2]) {
      expect(await request(index)).toMatchObject({
        url: 'https://slack.com/api/conversations.replies',
        token: 'Bearer process',
        body: { channel: conversation, oldest: posted.ts, ts: '99.001' },
      });
    }
    expect(result).toMatchObject({
      output: first.text,
      metadata: {
        channel: conversation,
        messageTs: posted.ts,
        threadTs: '99.001',
      },
    });
    expect(result.metadata?.responseTime).toBeGreaterThan(0);
    expect(result.metadata?.responseTime).toBeLessThan(2000);
  });

  it('waits for the first message from the requested user across DM polls', async () => {
    reply(posted, { messages: [other, event, own] }, { messages: [second, first] });
    const result = await ask({ responseStrategy: 'user', waitForUser: target });
    await expectHistory(conversation);
    expect(result).toMatchObject({
      output: first.text,
      metadata: { channel: conversation, messageTs: posted.ts, waitForUser: target },
    });
    expect(result.metadata).not.toHaveProperty('threadTs');
  });

  it('collects each human reply once in chronological order across overlapping DM history', async () => {
    reply(posted, { messages: [first, other, event, bot, own] }, { messages: [second, first] });
    transport.mockImplementation(async () => Response.json({ ok: true, messages: [] }));
    const result = await ask({ responseStrategy: 'timeout' });
    await expectHistory(conversation);
    expect(result).toMatchObject({
      output: 'another user\n\nfirst reply\n\nsecond reply',
      metadata: { channel: conversation, messageTs: posted.ts },
    });
  });

  it.each([
    ['first', 'Timeout waiting for Slack response after 2000ms'],
    ['user', 'Timeout waiting for response from user U456 after 2000ms'],
  ] as const)('reports an exhausted %s wait', async (responseStrategy, error) => {
    reply(posted);
    transport.mockImplementation(async () => Response.json({ ok: true, messages: [] }));
    await expect(ask({ responseStrategy, waitForUser: target })).resolves.toEqual({
      error,
      metadata: { rateLimitRetryable: false },
    });
  });

  it('requires waitForUser with the user strategy', async () => {
    reply(posted);
    await expect(ask({ responseStrategy: 'user' })).resolves.toMatchObject({
      error: expect.stringContaining('waitForUser'),
    });
  });
});

describe('Slack failures', () => {
  it('does not replay an unconfirmed post', async () => {
    reply({});
    await expect(ask()).resolves.toEqual({
      error: 'Slack may have posted the message. Check the channel before retrying.',
      metadata: { rateLimitRetryable: false },
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    [{ ok: false, error: 'ratelimited' }, 'Slack API rate limit exceeded. Please try again later.'],
    [
      { ok: false, error: 'channel_not_found' },
      'Channel U456 not found. Please check the channel ID.',
    ],
    [
      { ok: false, error: 'not_in_channel' },
      'Bot is not in channel U456. Please invite the bot first.',
    ],
  ] as const)('stops after an unsuccessful post %j', async (result, error) => {
    reply(result);
    await expect(ask()).resolves.toEqual({ error });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    ['first', 'channel_not_found', 'Channel D789 not found. Please check the channel ID.'],
    ['user', 'not_in_channel', 'Bot is not in channel D789. Please invite the bot first.'],
    ['timeout', 'missing_scope', 'Bot token is missing required scopes. Please check permissions.'],
  ] as const)(
    'propagates %s polling errors from the resolved conversation',
    async (responseStrategy, code, error) => {
      reply(posted, { ok: false, error: code });
      await expect(ask({ responseStrategy, waitForUser: target })).resolves.toEqual({
        error,
        metadata: { rateLimitRetryable: false },
      });
      await expectHistory(conversation);
    },
  );
});

it.each(['user', 'timeout'] as const)(
  'pages through thread replies with %s',
  async (responseStrategy) => {
    const threadTs = '99.001';
    reply(
      posted,
      { messages: [{ ...first, ts: threadTs }, own], response_metadata: { next_cursor: 'more' } },
      { messages: [first] },
    );
    const result = await ask({ threadTs, timeout: 1000, responseStrategy, waitForUser: target });
    expect(result.output).toBe(first.text);
    expect(await request(2)).toMatchObject({
      url: 'https://slack.com/api/conversations.replies',
      body: { channel: conversation, ts: threadTs, oldest: posted.ts, cursor: 'more' },
    });
  },
);

describe('Slack thread and history boundaries', () => {
  const threadTs = '99.001';

  it.each(['first', 'user'] as const)(
    'waits for text on the earliest matching %s channel message',
    async (responseStrategy) => {
      reply(posted, { messages: [second, { ...first, text: '' }] }, { messages: [second, first] });
      const result = await ask({ responseStrategy, waitForUser: target });
      expect(result.output).toBe(first.text);
      await expectHistory(conversation);
    },
  );

  it('does not collect an edit to an empty channel message as a new response', async () => {
    reply(posted, { messages: [{ ...first, text: '' }] }, { messages: [second, first] });
    expect((await ask({ responseStrategy: 'timeout' })).output).toBe(second.text);
  });

  it('polls the same thread and user that the caller selected when posting', async () => {
    const config = {
      channel: target,
      threadTs,
      includeThread: true,
      responseStrategy: 'user' as const,
      waitForUser: target,
    };
    reply(posted, { messages: [other, first] });
    const pending = new SlackProvider({ config }).callApi('prompt');
    config.threadTs = '88.001';
    config.waitForUser = other.user;

    await expect(pending).resolves.toMatchObject({
      output: first.text,
      metadata: { threadTs, waitForUser: target },
    });
    expect((await request(0)).body.thread_ts).toBe(threadTs);
    expect((await request(1)).body.ts).toBe(threadTs);
  });

  it.each(['first', 'user'] as const)(
    'returns the first usable %s thread reply without requesting another page',
    async (responseStrategy) => {
      reply(posted, {
        messages: [{ ...first, text: '' }, second],
        response_metadata: { next_cursor: 'unused' },
      });
      const result = await ask({ responseStrategy, threadTs, waitForUser: target });
      expect(result.output).toBe(second.text);
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );

  it('accepts an opaque cursor and treats null as the last page', async () => {
    const cursor = 'opaque a+/=:';
    reply(
      posted,
      { messages: [first], response_metadata: { next_cursor: cursor } },
      { messages: [second], response_metadata: { next_cursor: null } },
    );
    const result = await ask({ threadTs, responseStrategy: 'timeout', timeout: 1000 });
    expect(result.output).toBe('first reply\n\nsecond reply');
    expect((await request(2)).body.cursor).toBe(cursor);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('collects unique replies across overlapping pages and stops at a repeated cursor', async () => {
    const response_metadata = { next_cursor: 'again' };
    reply(
      posted,
      { messages: [first, first], response_metadata },
      { messages: [first, second], response_metadata },
    );
    const result = await ask({ threadTs, responseStrategy: 'timeout', timeout: 1000 });
    expect(result.output).toBe('first reply\n\nsecond reply');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('keeps timely replies and stops pagination when the next page arrives at the deadline', async () => {
    reply(posted, { messages: [first], response_metadata: { next_cursor: 'next' } });
    transport.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return Response.json({
        ok: true,
        messages: [second],
        response_metadata: { next_cursor: 'late' },
      });
    });
    const result = await ask({ threadTs, responseStrategy: 'timeout' });
    expect(result.output).toBe(first.text);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('does not return a thread answer received after the deadline', async () => {
    reply(posted);
    transport.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2001));
      return Response.json({ ok: true, messages: [first] });
    });
    expect(await ask({ threadTs })).toEqual({
      error: 'Timeout waiting for Slack response after 2000ms',
      metadata: { rateLimitRetryable: false },
    });
  });

  it.each([
    { messages: { text: 'bad' } },
    { messages: [{ ...first, ts: 'Infinity' }] },
    { messages: [{ ...first, text: ['bad'] }] },
    { messages: [], response_metadata: { next_cursor: { value: 'bad' } } },
  ])('does not grade a malformed thread page or retry the post, %j', async (page) => {
    reply(posted, page);
    expect(await ask({ threadTs })).toEqual({
      error: 'Invalid Slack thread reply page',
      metadata: { rateLimitRetryable: false },
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
