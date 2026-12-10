import { randomUUID } from 'node:crypto';

import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../src/cache';
import { setUserEmail } from '../src/globalConfig/accounts';
import { writeGlobalConfig } from '../src/globalConfig/globalConfig';
import logger from '../src/logger';
import { doRemoteGrading } from '../src/remoteGrading';
import { mockHttp } from './providers/mockHttp';

const send = mockHttp('PROMPTFOO_REMOTE_');
const endpoint = 'https://grading.example/task';
const payload = { task: 'llm-rubric', rubric: 'Check the price', output: '$12' };
const verdict = { pass: true, score: 0.8, reason: 'Correct' };
const cached = (fn: () => Promise<void>) =>
  cache.withCacheNamespace(randomUUID(), () => cache.withCacheEnabled(true, fn));
beforeEach(() => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  vi.stubEnv('REQUEST_TIMEOUT_MS', '1234');
  writeGlobalConfig({ id: 'local' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  [
    { total: 17, prompt: 8, completion: 6, numRequests: 4, completionDetails: { reasoning: 3 } },
    17,
  ],
  [{ prompt: 8, completion: 6 }, 14],
  [{ total: 0, prompt: 3, completion: 5 }, 0],
  [undefined, 0, { pluginId: 'test-plugin' }],
] as const)(
  'charges one remote task for fresh usage %j and only cached tokens on replay',
  (usage, expected, metadata?: { pluginId: string }) =>
    cached(async () => {
      send.mockResolvedValueOnce(
        Response.json({ result: { ...verdict, tokensUsed: usage, metadata } }),
      );
      expect(await doRemoteGrading({ ...payload })).toEqual({
        ...verdict,
        metadata,
        tokensUsed: usage && { ...usage, numRequests: 1 },
      });
      expect(await doRemoteGrading({ ...payload })).toEqual({
        ...verdict,
        tokensUsed: { total: 0, cached: expected, numRequests: 0 },
        metadata: { ...metadata, cachedResponse: true },
      });
      expect(send).toHaveBeenCalledOnce();
    }),
);

it('preserves a fresh grader error and its diagnostic metadata', async () => {
  const result = {
    pass: false,
    score: 0,
    reason: 'No verdict',
    metadata: { graderError: true, requestId: 'remote' },
  };
  send.mockResolvedValueOnce(Response.json({ result }));
  expect(await cache.withCacheEnabled(false, () => doRemoteGrading({ ...payload }))).toMatchObject(
    result,
  );
});

const image = { data: 'image-payload-secret', mimeType: 'image/png' };
const request = {
  ...payload,
  images: [image],
  history: [{ images: [{ ...image, data: 'nested-secret' }] }],
};

it('sends the original images, account and active trace', async () => {
  setUserEmail('grader@example.org');
  const traceId = '0123456789abcdef0123456789abcdef';
  const spanId = 'fedcba9876543210';
  vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
    trace.wrapSpanContext({ traceId, spanId, traceFlags: 1 }),
  );
  const fetch = vi.spyOn(cache, 'fetchWithCache');
  send.mockResolvedValueOnce(Response.json({ result: verdict }));
  await cache.withCacheEnabled(false, () => doRemoteGrading({ ...request }));
  const [http] = send.mock.calls[0];
  expect(http.url).toBe(endpoint);
  expect(http.method).toBe('POST');
  expect(await http.json()).toEqual({ ...request, email: 'grader@example.org' });
  expect(http.headers.get('traceparent')).toBe(
    '00-0123456789abcdef0123456789abcdef-fedcba9876543210-01',
  );
  expect(fetch.mock.calls[0][2]).toBe(1234);
});

it('redacts nested image data from task diagnostics before dispatch', async () => {
  const log = vi.spyOn(logger, 'debug');
  vi.spyOn(cache, 'fetchWithCache').mockRejectedValueOnce(new Error('offline'));
  await expect(doRemoteGrading({ ...request })).rejects.toThrow('offline');
  const logged = JSON.stringify(log.mock.calls);
  expect(logged).toContain('image/png');
  expect(logged).not.toMatch(/image-payload-secret|nested-secret/);
});

it('rejects unsuccessful HTTP status and a successful response without a verdict', async () => {
  send.mockResolvedValueOnce(Response.json({ error: 'blocked' }, { status: 403 }));
  send.mockResolvedValueOnce(Response.json({ result: { score: 1 } }));
  await cache.withCacheEnabled(false, async () => {
    await expect(doRemoteGrading({ ...payload })).rejects.toThrow(/403.*blocked/);
    await expect(doRemoteGrading({ ...payload })).rejects.toThrow(/invalid/i);
  });
});
