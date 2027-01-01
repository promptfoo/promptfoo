import { beforeEach, expect, it, vi } from 'vitest';
import { N8nProvider } from '../../src/providers/n8n';
import { parseRateLimitHeaders } from '../../src/scheduler/headerParser';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { fetchWithRetries } from '../../src/util/fetch';
import { mockHttp } from '../providers/mockHttp';
import { scheduledCalls } from './scheduledCalls';

const send = mockHttp('N8N_');
const url = 'https://quota.test/webhook';
const now = Date.parse('2026-08-07T20:00:00Z');
const overflow = '9'.repeat(400);
const hour = '2026-08-07T21:00:00Z';
const requests = 'anthropic-ratelimit-requests-reset';
const tokens = 'anthropic-ratelimit-tokens-reset';
const { getRegistry } = scheduledCalls();

beforeEach(() => {
  vi.setSystemTime(now);
  vi.stubEnv('PROMPTFOO_SCHEDULER_QUEUE_TIMEOUT_MS', '8000000');
});

it('anchors relative quota windows and retry delays to header receipt', () => {
  const received = now - 10_000;
  const headers = {
    'x-ratelimit-remaining-tokens': '0',
    'x-ratelimit-reset-tokens': '5s',
    'retry-after': '3',
  };
  expect(parseRateLimitHeaders(headers, received).resetAt).toBe(received + 5_000);
  expect(parseRateLimitHeaders(headers, received, { purpose: 'retry' }).resetAt).toBe(
    received + 3_000,
  );
});

const dayWindow = {
  'x-ratelimit-limit-requests': '1000',
  'x-ratelimit-remaining-requests': '970',
  'x-ratelimit-reset-requests': '43m12s',
};

it.each<[Record<string, string>, number]>([
  [
    { ...dayWindow, 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '7.66s' },
    7_660,
  ],
  [
    {
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '1s',
      'x-ratelimit-remaining-tokens': '39000',
      'x-ratelimit-reset-tokens': '6ms',
    },
    1_000,
  ],
  [
    {
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '2s',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-tokens': '9s',
    },
    9_000,
  ],
  [
    { ...dayWindow, 'x-ratelimit-remaining-tokens': '498', 'x-ratelimit-reset-tokens': '56.265s' },
    56_265,
  ],
  [
    {
      [requests]: '2026-08-07T20:00:50Z',
      'anthropic-ratelimit-requests-remaining': '40',
      [tokens]: '2026-08-07T20:00:05Z',
      'anthropic-ratelimit-tokens-remaining': '0',
    },
    5_000,
  ],
])(
  'selects the exhausted window, or the earliest refill when neither count is zero: %j',
  (headers, delay) => {
    expect(parseRateLimitHeaders(headers).resetAt).toBe(now + delay);
    expect(parseRateLimitHeaders({ ...headers, 'retry-after': '11' })).toMatchObject({
      retryAfterMs: 11_000,
      resetAt: now + delay,
    });
  },
);

const noRequests = { 'x-ratelimit-remaining-requests': '0' };
const noTokens = { 'x-ratelimit-remaining-tokens': '0' };

// An ambiguous window is bounded. When counts identify the exhausted limit,
// keep the full deadline, even for a reset hours away.
it.each<[Record<string, string>, number]>([
  [{ [requests]: hour }, 60_000],
  [{ [tokens]: hour }, 60_000],
  [{ [requests]: '2026-08-07T20:30:00Z', [tokens]: hour }, 60_000],
  [{ [requests]: '2026-08-07T23:00:00+02:00', [tokens]: '5s' }, 5_000],
  [{ ...noRequests, [requests]: hour }, 3_600_000],
  [{ ...noTokens, [tokens]: hour }, 3_600_000],
  [{ ...noRequests, [requests]: '2026-08-07T20:30:00Z', [tokens]: hour }, 1_800_000],
  [{ ...noRequests, [requests]: '2026-08-07T23:00:00+02:00', [tokens]: '5s' }, 3_600_000],
  [{ [requests]: '2030-01-01T00:00:00Z' }, 60_000],
  [{ 'x-ratelimit-reset': '2026' }, 60_000],
  [{ ...noRequests, 'x-ratelimit-reset': '2026' }, 2_026_000],
  [{ 'x-ratelimit-reset': '1.5' }, 1_500],
  [{ 'x-ratelimit-reset-requests': '5s', 'ratelimit-reset': '3m' }, 5_000],
  [{ 'x-ratelimit-reset-requests': '100ms' }, 100],
  [{ 'x-ratelimit-reset-tokens': '1m2.5s' }, 60_000],
  [{ ...noTokens, 'x-ratelimit-reset-tokens': '1m2.5s' }, 62_500],
  [{ 'x-ratelimit-reset-requests': 'bad', 'ratelimit-reset': '3m' }, 60_000],
  [{ ...noRequests, 'x-ratelimit-reset-requests': 'bad', 'ratelimit-reset': '3m' }, 180_000],
  [{ 'ratelimit-reset': '2h' }, 60_000],
  [{ 'ratelimit-reset': '1h2m' }, 60_000],
  [{ 'ratelimit-reset': '1h2m3s' }, 60_000],
  [{ ...noRequests, 'ratelimit-reset': '2h' }, 7_200_000],
  [{ ...noRequests, 'ratelimit-reset': '1h2m' }, 3_720_000],
  [{ ...noRequests, 'ratelimit-reset': '1h2m3s' }, 3_723_000],
  [{ 'ratelimit-reset': String(now / 1000 + 12) }, 12_000],
  [{ 'ratelimit-reset': String(now + 12345) }, 12_345],
])(
  'sends the next webhook at the selected deadline after HTTP 429 (%j)',
  async (headers, delay) => {
    send.mockResolvedValueOnce(new Response('busy', { status: 429, headers }));
    send.mockImplementationOnce(async () => Response.json({ output: Date.now() - now }));
    const provider = wrapProviderWithRateLimiting(new N8nProvider(url), getRegistry());
    expect((await provider.callApi('first')).metadata?.http?.status).toBe(429);
    const next = provider.callApi('next');
    const outcome = expect(next).resolves.toMatchObject({ output: delay });
    await Promise.all([outcome, vi.runAllTimersAsync()]);
  },
);

it('takes the first valid count for each budget, including a zero limit', () => {
  const generic = {
    'x-ratelimit-remaining-requests': '-1',
    'x-ratelimit-limit-requests': overflow,
    'ratelimit-remaining': '0',
    'ratelimit-limit': '30',
  };
  expect(parseRateLimitHeaders(generic)).toEqual({ remainingRequests: 0, limitRequests: 30 });
  const alternate = { ...generic, 'x-ratelimit-remaining': '8', 'x-ratelimit-limit': '40' };
  expect(parseRateLimitHeaders(alternate)).toEqual({ remainingRequests: 8, limitRequests: 40 });
  const anthropic = {
    ...alternate,
    'anthropic-ratelimit-requests-remaining': '0',
    'anthropic-ratelimit-requests-limit': '50',
    'anthropic-ratelimit-tokens-remaining': '450',
    'anthropic-ratelimit-tokens-limit': '1000',
  };
  expect(parseRateLimitHeaders(anthropic)).toEqual({
    remainingRequests: 0,
    limitRequests: 50,
    remainingTokens: 450,
    limitTokens: 1000,
  });
  expect(
    parseRateLimitHeaders({
      ...anthropic,
      'X-RateLimit-Remaining-Requests': ' 5 ',
      'x-ratelimit-limit-requests': '0',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-limit-tokens': '20000',
    }),
  ).toEqual({ remainingRequests: 5, limitRequests: 0, remainingTokens: 0, limitTokens: 20000 });
});

it('discards empty counts and unusable reset and retry hints', () => {
  expect(
    parseRateLimitHeaders({
      'x-ratelimit-remaining-requests': '',
      'x-ratelimit-limit-requests': '',
      'x-ratelimit-reset-requests': '-4',
      'x-ratelimit-reset-tokens': '9'.repeat(307) + 'h',
      [requests]: '2020-08-07T21:00:00Z',
      'ratelimit-reset': overflow,
      'x-ratelimit-reset': '',
      'ratelimit-remaining': overflow,
      'ratelimit-limit': '-1',
      'x-ratelimit-limit-tokens': 'invalid',
      'retry-after-ms': overflow,
    }),
  ).toEqual({});
  for (const value of [
    '30.5',
    '30 seconds',
    '30s',
    '-30',
    '',
    overflow,
    '2025-06-01T00:00:00Z',
    '2027-10-01T00:00:00Z',
  ]) {
    expect(parseRateLimitHeaders({ 'retry-after': value }), value).toEqual({});
  }
});

it.each([
  [{ 'retry-after-ms': '0', 'retry-after': '30' }, 0],
  [{ 'retry-after-ms': '350', 'retry-after': '3', 'x-ratelimit-reset': '12s' }, 350, 12000],
  [{ 'retry-after-ms': 'Infinity', 'retry-after': '30' }, 30000],
  [{ 'retry-after-ms': '-5', 'retry-after': '3', 'x-ratelimit-reset': '12s' }, 3000, 12000],
  [{ 'retry-after': '0' }, 0],
  [{ 'retry-after': 'Fri, 07 Aug 2026 20:00:25 GMT' }, 25000],
  [{ 'retry-after': '2026-08-07T20:02:00Z' }, 120000],
  [{ 'retry-after': 'Fri, 07 Aug 2026 19:59:00 GMT' }, 0],
] as const)(
  'exposes the retry delay and quota deadline in the terminal HTTP 429 (%j)',
  async (headers, retryAfterMs, resetDelay: number = retryAfterMs) => {
    send.mockResolvedValueOnce(new Response('busy', { status: 429, headers }));
    await expect(fetchWithRetries(url, {}, 1000, 0)).rejects.toMatchObject({
      status: 429,
      retryAfterMs,
      resetAt: now + resetDelay,
    });
  },
);
