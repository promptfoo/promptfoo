import { afterEach, expect, it, vi } from 'vitest';
import { evaluate } from '../../src/evaluator';
import logger from '../../src/logger';
import Eval from '../../src/models/eval';
import {
  ReplicateImageProvider,
  ReplicateModerationProvider,
  ReplicateProvider,
} from '../../src/providers/replicate';
import { ResultFailureReason } from '../../src/types/index';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { TestSuite } from '../../src/types/index';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('aborts an uncached Replicate text submission that outlives its evaluation', async () => {
  vi.useFakeTimers();
  const reply = createDeferred<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(reply.promise);
  vi.stubGlobal('fetch', fetch);
  const provider = new ReplicateProvider('owner/model', { config: { apiKey: 'fixture' } });
  const result = evaluate(
    { providers: [provider], prompts: [{ label: 'prompt', raw: 'hello' }], tests: [{}] },
    new Eval({}),
    { timeoutMs: 100, cache: false, maxConcurrency: 1 },
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://api.replicate.com/v1/models/owner/model/predictions');
    expect(options?.method).toBe('POST');
    expect(options?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect((await result).results[0].error).toContain('Evaluation timed out after 100ms');
    expect(options?.signal?.aborted).toBe(true);
  } finally {
    reply.resolve(Response.json({ id: 'late', status: 'processing' }));
    await vi.advanceTimersByTimeAsync(2000);
    await result;
  }
  const urls = fetch.mock.calls.map(([url]) => String(url));
  expect(urls.filter((url) => new URL(url).hostname === 'api.replicate.com')).toEqual([
    'https://api.replicate.com/v1/models/owner/model/predictions',
  ]);
});

it.each([
  ['text', ReplicateProvider],
  ['image', ReplicateImageProvider],
  ['moderation', ReplicateModerationProvider],
] as const)('stops Replicate %s polling at the evaluation deadline', async (mode, Provider) => {
  vi.useFakeTimers();
  const errors = vi.spyOn(logger, 'error');
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ id: 'p7', status: 'processing' }),
  );
  vi.stubGlobal('fetch', fetch);
  const requests = () =>
    fetch.mock.calls.filter(([url]) => new URL(String(url)).hostname === 'api.replicate.com');
  const provider = new Provider('owner/model', { config: { apiKey: 'fixture' } });
  const suite: TestSuite =
    mode === 'moderation'
      ? {
          providers: [createMockProvider()],
          prompts: [{ label: 'prompt', raw: 'hello' }],
          tests: [{ assert: [{ type: 'moderation' }], options: { provider } }],
        }
      : { providers: [provider], prompts: [{ label: 'prompt', raw: 'hello' }], tests: [{}] };
  const result = evaluate(suite, new Eval({}), { timeoutMs: 100, cache: false, maxConcurrency: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests().map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/v1/models/owner/model/predictions',
    '/v1/predictions/p7',
  ]);
  const signal = requests()[1][1]?.signal;
  expect(signal?.aborted).toBe(false);
  fetch.mockImplementation(async () =>
    Response.json({ id: 'p7', status: 'succeeded', output: 'done' }),
  );
  await vi.advanceTimersByTimeAsync(100);
  expect((await result).results).toMatchObject([
    {
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ERROR,
      error: expect.stringContaining('Evaluation timed out after 100ms'),
    },
  ]);
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(requests()).toHaveLength(2);
  expect(errors.mock.calls.flat().join()).not.toMatch(
    /(?:Provider call|Assertion grading) failed during eval/,
  );
});
