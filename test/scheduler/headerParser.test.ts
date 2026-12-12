import { beforeEach, describe, expect, it, vi } from 'vitest';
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

it.each([
  [{ [requests]: hour }, 3600000],
  [{ [tokens]: hour }, 3600000],
  [{ [requests]: '2026-08-07T20:30:00Z', [tokens]: hour }, 1800000],
  [{ [requests]: '2026-08-07T23:00:00+02:00', [tokens]: '5s' }, 3600000],
  [{ [requests]: '2030-01-01T00:00:00Z' }, 60000],
  [{ 'x-ratelimit-reset': '2026' }, 2026000],
  [{ 'x-ratelimit-reset': '1.5' }, 1500],
  [{ 'x-ratelimit-reset-requests': '5s', 'ratelimit-reset': '3m' }, 5000],
  [{ 'x-ratelimit-reset-requests': '100ms' }, 100],
  [{ 'x-ratelimit-reset-tokens': '1m2.5s' }, 62500],
  [{ 'x-ratelimit-reset-requests': 'bad', 'ratelimit-reset': '3m' }, 180000],
  [{ 'ratelimit-reset': '2h' }, 7200000],
  [{ 'ratelimit-reset': '1h2m' }, 3720000],
  [{ 'ratelimit-reset': '1h2m3s' }, 3723000],
  [{ 'ratelimit-reset': String(now / 1000 + 12) }, 12000],
  [{ 'ratelimit-reset': String(now + 12345) }, 12345],
] as const)(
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

describe('Mistral format (x-ratelimit-*-minute / x-ratelimit-*-month)', () => {
  it('should parse Mistral per-minute request rate limit headers', () => {
    const headers = {
      'x-ratelimit-remaining-req-minute': '60',
      'x-ratelimit-limit-req-minute': '120',
    };

    const result = parseRateLimitHeaders(headers);

    expect(result.remainingRequests).toBe(60);
    expect(result.limitRequests).toBe(120);
  });

  it('should parse Mistral per-minute token rate limit headers', () => {
    const headers = {
      'x-ratelimit-remaining-tok-minute': '400000',
      'x-ratelimit-limit-tok-minute': '500000',
    };

    const result = parseRateLimitHeaders(headers);

    expect(result.remainingTokens).toBe(400000);
    expect(result.limitTokens).toBe(500000);
  });

  it('should parse Mistral per-minute reset headers in relative seconds', () => {
    const headers = {
      'x-ratelimit-reset-req-minute': '25',
    };

    const result = parseRateLimitHeaders(headers);

    expect(result.resetAt).toBe(now + 25000);
  });

  it('should fall back to Mistral token reset when request reset is absent', () => {
    const headers = {
      'x-ratelimit-reset-tok-minute': '15',
    };

    const result = parseRateLimitHeaders(headers);

    expect(result.resetAt).toBe(now + 15000);
  });

  it('should parse Mistral plural request and token header variants', () => {
    const headers = {
      'x-ratelimit-remaining-requests-minute': '80',
      'x-ratelimit-limit-requests-minute': '100',
      'x-ratelimit-remaining-tokens-minute': '350000',
      'x-ratelimit-limit-tokens-minute': '400000',
      'x-ratelimit-reset-requests-minute': '40',
    };

    const result = parseRateLimitHeaders(headers);

    expect(result.remainingRequests).toBe(80);
    expect(result.limitRequests).toBe(100);
    expect(result.remainingTokens).toBe(350000);
    expect(result.limitTokens).toBe(400000);
    expect(result.resetAt).toBe(now + 40000);
  });

  it('keeps the lowest remaining fraction and its reset together', () => {
    vi.setSystemTime(1000);
    const quota = parseRateLimitHeaders({
      'x-ratelimit-remaining-req-minute': '5',
      'x-ratelimit-limit-req-minute': '10',
      'x-ratelimit-remaining-req-month': '6',
      'x-ratelimit-limit-req-month': '1000000',
      'x-ratelimit-reset-req-minute': '10s',
      'x-ratelimit-reset-req-month': '60s',
    });
    expect(quota).toMatchObject({ remainingRequests: 6, limitRequests: 1000000, resetAt: 61000 });
  });

  it('does not associate a monthly remaining count with the minute limit', () => {
    const quota = parseRateLimitHeaders({
      'x-ratelimit-remaining-tok-month': '5',
      'x-ratelimit-limit-tok-minute': '10',
    });
    expect(quota.remainingTokens).toBe(5);
    expect(quota.limitTokens).toBeUndefined();
  });

  it('should parse Mistral monthly fallback rate limit headers', () => {
    const headers = {
      'x-ratelimit-remaining-req-month': '10000',
      'x-ratelimit-limit-req-month': '50000',
      'x-ratelimit-remaining-tok-month': '10000000',
      'x-ratelimit-limit-tok-month': '50000000',
    };

    const result = parseRateLimitHeaders(headers);

    expect(result.remainingRequests).toBe(10000);
    expect(result.limitRequests).toBe(50000);
    expect(result.remainingTokens).toBe(10000000);
    expect(result.limitTokens).toBe(50000000);
  });
});
