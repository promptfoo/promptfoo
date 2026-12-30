import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { extractAndStoreBinaryData } from '../../src/blobs/extractor';
import { clearCache } from '../../src/cache';
import { materializeImageOutputsForGrading } from '../../src/matchers/rubric';
import { ImagineArtProvider } from '../../src/providers/imagineart';
import { loadApiProvider } from '../../src/providers/index';
import { createProviderRateLimitOptions } from '../../src/scheduler/providerWrapper';

const api = 'https://api.imagine.art/v1';
const fetch = vi.fn<typeof globalThis.fetch>();

function respond(data: unknown, status = 200) {
  fetch.mockResolvedValueOnce(Response.json(data, { status }));
}

const pngBytes = new Uint8Array([137, 80, 78, 71]);

function imageOk() {
  fetch.mockResolvedValueOnce(new Response(pngBytes, { headers: { 'content-type': 'image/png' } }));
}

function submitOk(jobId = 'job-1') {
  respond({ status: 'success', data: { id: jobId } }, 202);
}

beforeEach(() => {
  fetch.mockReset().mockRejectedValue(new Error('unexpected request'));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('IMAGINE_API_KEY', 'ambient');
});

afterEach(async () => {
  await clearCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('submits an image job, polls until completed, and returns a link plus structured image', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      env: { IMAGINE_API_KEY: 'scoped' },
      config: { aspect_ratio: '16:9', pollIntervalMs: 1 },
    });
    expect(provider.id()).toBe('imagineart:image:imagineart-2.0');

    submitOk();
    respond({ status: 'success', data: { status: 'processing' } });
    respond({
      status: 'success',
      data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
    });
    imageOk();

    const resultPromise = provider.callApi('a [cat]\non a roof');
    // Advance through the 1 ms poll sleep explicitly; test/AGENTS.md
    // requires fake timers for timing-sensitive tests.
    await vi.advanceTimersByTimeAsync(10);
    const result = await resultPromise;
    expect(result).toEqual({
      // Plain link, not Markdown image syntax, so the eval table renders
      // the structured image once instead of duplicating it from the URL.
      output: '[Image: a (cat) on a roof](https://cdn.example/cat.png)',
      images: [
        {
          // Raw base64 (not a data URI) so blob externalization cannot turn
          // the image into an ungradeable blob reference.
          data: Buffer.from(pngBytes).toString('base64'),
          mimeType: 'image/png',
        },
      ],
      cached: false,
    });

    const [submitUrl, submitOpts] = fetch.mock.calls[0];
    expect(String(submitUrl)).toBe(`${api}/image/generate`);
    expect(submitOpts?.method).toBe('POST');
    expect(new Headers(submitOpts?.headers).get('authorization')).toBe('Bearer scoped');
    expect(JSON.parse(String(submitOpts?.body))).toEqual({
      model: 'imagineart-2.0',
      input: { prompt: 'a [cat]\non a roof', aspect_ratio: '16:9' },
    });

    const [statusUrl, statusOpts] = fetch.mock.calls[1];
    expect(String(statusUrl)).toBe(`${api}/generations/job-1/status`);
    expect(new Headers(statusOpts?.headers).get('authorization')).toBe('Bearer scoped');
    // The completed image is downloaded so vision grading sees the picture,
    // and the API key is not sent to the output host.
    const [downloadUrl, downloadOpts] = fetch.mock.calls[3];
    expect(String(downloadUrl)).toBe('https://cdn.example/cat.png');
    expect(new Headers(downloadOpts?.headers).get('authorization')).toBeNull();
    // Redirects are followed manually (each hop revalidated) and the signed
    // URL is kept out of the fetch log, whose clone-and-read would also
    // buffer the whole image body.
    expect(downloadOpts?.redirect).toBe('manual');
    expect(new Headers(downloadOpts?.headers).get('x-promptfoo-silent')).toBe('true');
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it('exposes provider identity and key requirement', () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    id: 'custom-id',
    config: { apiKey: 'explicit' },
  });
  expect(provider.id()).toBe('custom-id');
  expect(provider.toString()).toBe('[ImagineArt Image Provider imagineart-2.0]');
  expect(provider.getApiKey()).toBe('explicit');
  expect(provider.requiresApiKey()).toBe(true);

  const video = new ImagineArtProvider('video', 'happy-wan');
  expect(video.toString()).toBe('[ImagineArt Video Provider happy-wan]');
});

it('submits a video job with video-only inputs', async () => {
  const provider = new ImagineArtProvider('video', 'happy-wan', {
    config: {
      apiKey: 'explicit',
      resolution: '720P',
      duration: 5,
      generate_audio: true,
      pollIntervalMs: 1,
    },
  });
  expect(provider.id()).toBe('imagineart:video:happy-wan');

  submitOk('job-2');
  respond({
    status: 'success',
    data: { status: 'completed', videos: [{ url: 'https://cdn.example/wave.mp4' }] },
  });

  const result = await provider.callApi('waves at dusk');
  expect(result.output).toBe('[Video: waves at dusk](https://cdn.example/wave.mp4)');

  const [submitUrl, submitOpts] = fetch.mock.calls[0];
  expect(String(submitUrl)).toBe(`${api}/video/generate`);
  expect(JSON.parse(String(submitOpts?.body))).toEqual({
    model: 'happy-wan',
    input: {
      prompt: 'waves at dusk',
      resolution: '720P',
      duration: 5,
      generate_audio: true,
    },
  });
});

it('resolves through the registry and rejects unknown model types', async () => {
  const loaded = await loadApiProvider('imagineart:image:imagineart-2.0');
  expect(loaded).toBeInstanceOf(ImagineArtProvider);
  expect((loaded as ImagineArtProvider).modelType).toBe('image');
  expect(loaded.id()).toBe('imagineart:image:imagineart-2.0');
  const loadedVideo = await loadApiProvider('imagineart:video:happy-wan');
  expect(loadedVideo).toBeInstanceOf(ImagineArtProvider);
  expect((loadedVideo as ImagineArtProvider).modelType).toBe('video');
  expect(loadedVideo.id()).toBe('imagineart:video:happy-wan');
  await expect(loadApiProvider('imagineart:chat:imagineart-2.0')).rejects.toThrow(
    'imagineart:image:<model_name>',
  );
  await expect(loadApiProvider('imagineart:image')).rejects.toThrow('Model name is required');
});

it('requires a key before submitting', async () => {
  vi.stubEnv('IMAGINE_API_KEY', undefined);
  const provider = new ImagineArtProvider('image', 'imagineart-2.0');
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('IMAGINE_API_KEY');
  expect(fetch).not.toHaveBeenCalled();
});

it('reports a failed job', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({ status: 'success', data: { status: 'failed', message: 'prompt rejected' } });
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('prompt rejected');
});

it('reports a submit error', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0');
  respond({ status: 'error', message: 'invalid model' }, 400);
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('submit failed (400)');
  expect(result.error).toContain('invalid model');
});

it('times out a job that never completes', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 100, timeoutMs: 1000 },
    });
    submitOk();
    fetch.mockImplementation(async () =>
      Response.json({ status: 'success', data: { status: 'processing' } }),
    );
    const resultPromise = provider.callApi('a cat');
    // Flush the submit and first poll so a processing status has actually
    // been observed before the clock moves; otherwise a busy worker could
    // exhaust a real budget during submission and pass without polling.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    const result = await resultPromise;
    expect(result.error).toContain('timed out');
    expect(fetch.mock.calls.length).toBeGreaterThan(2);
  } finally {
    vi.useRealTimers();
  }
});

it('recovers when a poll is throttled and then completes', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 1 },
    });
    submitOk();
    // The shared fetch layer waits out Retry-After and retries the poll.
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
        { status: 429, headers: { 'retry-after': '1' } },
      ),
    );
    respond({
      status: 'success',
      data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
    });
    imageOk();

    const resultPromise = provider.callApi('a cat');
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await resultPromise;
    expect(result.output).toContain('https://cdn.example/cat.png');
    expect(result.images?.[0].mimeType).toBe('image/png');
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it('waits out Retry-After after the fetch layer exhausts its poll retries', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 1 },
    });
    // Record when each status poll is issued so the test fails if the
    // provider discards Retry-After and polls again after pollIntervalMs.
    const pollTimes: number[] = [];
    const queue: Array<() => Response> = [
      () => Response.json({ status: 'success', data: { id: 'job-1' } }, { status: 202 }),
      // Five throttled polls exhaust the shared fetch layer's retries and it
      // throws a structured rate-limit error carrying Retry-After; the
      // provider waits that long and polls again instead of failing.
      ...Array.from(
        { length: 5 },
        () => () =>
          Response.json(
            { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
            { status: 429, headers: { 'retry-after-ms': '5000' } },
          ),
      ),
      () =>
        Response.json({
          status: 'success',
          data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
        }),
      () => new Response(pngBytes, { headers: { 'content-type': 'image/png' } }),
    ];
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/generations/')) {
        pollTimes.push(Date.now());
      }
      const next = queue.shift();
      if (!next) {
        throw new Error('unexpected request');
      }
      return next();
    });

    const resultPromise = provider.callApi('a cat');
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await resultPromise;
    expect(result.output).toContain('https://cdn.example/cat.png');
    expect(fetch).toHaveBeenCalledTimes(8);
    expect(pollTimes).toHaveLength(6);
    // The sixth poll comes at least the advertised 5s after the final 429.
    expect(pollTimes[5] - pollTimes[4]).toBeGreaterThanOrEqual(5000);
  } finally {
    vi.useRealTimers();
  }
});

it('times out under persistent poll throttling instead of polling forever', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 100, timeoutMs: 2500 },
    });
    submitOk();
    fetch.mockImplementation(async () =>
      Response.json(
        { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
        { status: 429, headers: { 'retry-after': '1' } },
      ),
    );

    const resultPromise = provider.callApi('a cat');
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await resultPromise;
    expect(result.error).toContain('timed out');
  } finally {
    vi.useRealTimers();
  }
});

it('surfaces a fatal quota 429 immediately instead of polling until timeout', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  fetch.mockResolvedValueOnce(
    Response.json(
      { error: { code: 'credit_balance_exhausted', message: 'no credits left' } },
      { status: 429 },
    ),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('credit_balance_exhausted');
  expect(result.error).not.toContain('timed out');
  // Submit plus the single throttled poll: no retry, no further polling.
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('preserves submission throttling metadata for scheduler retries', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0');
    // Four throttled submissions are retried by the shared fetch layer; the
    // fifth exhausts it. Only the final response asks for the long backoff,
    // so the scheduler must recover 120s from the returned metadata rather
    // than applying its shorter default reset.
    for (let attempt = 0; attempt < 4; attempt++) {
      fetch.mockResolvedValueOnce(
        Response.json(
          { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
          { status: 429, headers: { 'retry-after': '1' } },
        ),
      );
    }
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
        {
          status: 429,
          headers: { 'retry-after': '120', 'set-cookie': 'session=sensitive' },
        },
      ),
    );

    const resultPromise = provider.callApi('a cat');
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await resultPromise;

    expect(fetch).toHaveBeenCalledTimes(5);
    expect(result.error).toContain('429');
    expect(result.metadata).toMatchObject({
      rateLimitKind: 'rate_limit',
      rateLimitRetryable: true,
      http: { status: 429, headers: { 'retry-after': '120' } },
    });
    expect(JSON.stringify(result.metadata)).not.toContain('sensitive');
    const scheduler = createProviderRateLimitOptions();
    expect(scheduler.isRateLimited?.(result, undefined)).toBe(true);
    expect(scheduler.getRetryAfter?.(result, undefined)).toBe(120_000);
    expect(scheduler.getHeaders?.(result)).toMatchObject({ 'retry-after': '120' });
  } finally {
    vi.useRealTimers();
  }
});

it('does not treat a 401 mentioning 429 as poll throttling', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  fetch.mockResolvedValueOnce(
    new Response('<html>unauthorized, request id: 429</html>', {
      status: 401,
      headers: { 'content-type': 'text/html' },
    }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('401');
  expect(result.error).not.toContain('timed out');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('stops polling when the caller aborts', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 60_000 },
    });
    submitOk();
    respond({ status: 'success', data: { status: 'processing' } });

    const controller = new AbortController();
    const resultPromise = provider.callApi('a cat', undefined, {
      abortSignal: controller.signal,
    });
    // Let the submit and first poll land so the provider is in the poll sleep.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    controller.abort();
    await expect(resultPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(2);
    // The 60s poll sleep must be cleared on abort, not left referenced
    // after callApi finishes (the deadline timer is cleared in finally).
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('does not return a completion that lands after the timeout budget', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 1, timeoutMs: 1000 },
    });
    submitOk();
    fetch.mockImplementationOnce(
      async () =>
        new Promise<Response>((resolve) => {
          setTimeout(
            () =>
              resolve(
                Response.json({
                  status: 'success',
                  data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
                }),
              ),
            2000,
          );
        }),
    );
    const resultPromise = provider.callApi('a cat');
    // Flush the submit so the status request is actually in flight before
    // the clock moves; otherwise this could pass without polling at all.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;
    expect(result.error).toContain('timed out');
    expect(result.output).toBeUndefined();
    expect(result.images).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('reports an image download failure instead of returning caption-only output', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  fetch.mockResolvedValueOnce(new Response('gone', { status: 410 }));
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('image download failed (410)');
  expect(result.output).toBeUndefined();
});

it('refuses an image redirect that downgrades to HTTP', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  fetch.mockResolvedValueOnce(
    new Response(body, { status: 302, headers: { location: 'http://cdn.example/cat.png' } }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('non-HTTPS');
  expect(result.output).toBeUndefined();
  // The downgrade target is never requested, and the redirect body is
  // cancelled instead of being left streaming.
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(cancelled).toBe(true);
});

it('follows an HTTPS image redirect after revalidating the target', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  fetch.mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: { location: 'https://images.example/cat.png' },
    }),
  );
  imageOk();
  const result = await provider.callApi('a cat');
  expect(result.images?.[0].mimeType).toBe('image/png');
  expect(String(fetch.mock.calls[3][0])).toBe('https://images.example/cat.png');
  expect(fetch.mock.calls[3][1]?.redirect).toBe('manual');
});

it('cancels an unsuccessful image response body before failing', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  // A streaming error body that never finishes on its own: without
  // cancellation it would keep transferring after callApi has failed.
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
      // A body that is already errored rejects cancellation; that must not
      // mask the download error itself.
      return Promise.reject(new Error('already closed'));
    },
  });
  fetch.mockResolvedValueOnce(new Response(body, { status: 410 }));
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('image download failed (410)');
  expect(result.output).toBeUndefined();
  expect(cancelled).toBe(true);
});

it('aborts a discarded transient download response when the call finishes', async () => {
  vi.useFakeTimers();
  try {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 1 },
    });
    submitOk();
    respond({
      status: 'success',
      data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
    });
    // The shared fetch layer retries a streaming 503 and discards the first
    // response without cancelling it. Wire the mock body to the request
    // signal the way undici does, so only aborting that signal stops it.
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    fetch.mockImplementationOnce(async (_url, opts) => {
      opts?.signal?.addEventListener('abort', () => void body.cancel(), { once: true });
      return new Response(body, { status: 503, statusText: 'Service Unavailable' });
    });
    imageOk();
    const resultPromise = provider.callApi('a cat');
    // Advance through the transient-retry backoff.
    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;
    expect(result.images?.[0].mimeType).toBe('image/png');
    expect(fetch).toHaveBeenCalledTimes(4);
    // The successful retry must not leave the discarded 503 transferring.
    expect(cancelled).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('cancels an oversized chunked image download instead of buffering it', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  // No Content-Length: two 11 MiB chunks cross the 20 MiB limit while
  // streaming, so the reader must cancel rather than read to the end.
  let cancelled = false;
  let pulls = 0;
  const chunk = new Uint8Array(11 * 1024 * 1024);
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    },
    // Without this, Node 24 prefetches a third chunk while the second is
    // handled, so pulls would be 3 even though cancellation works.
    { highWaterMark: 0 },
  );
  fetch.mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'image/png' } }));
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('20 MiB');
  expect(result.output).toBeUndefined();
  expect(cancelled).toBe(true);
  expect(pulls).toBe(2);
});

it('rejects an image whose declared length exceeds the limit', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  fetch.mockResolvedValueOnce(
    new Response(pngBytes, {
      headers: {
        'content-type': 'image/png',
        'content-length': String(21 * 1024 * 1024),
      },
    }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('20 MiB');
  expect(result.output).toBeUndefined();
});

it('reports an empty image download body', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  fetch.mockResolvedValueOnce(new Response(null, { headers: { 'content-type': 'image/png' } }));
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('empty body');
  expect(result.output).toBeUndefined();
});

it('preserves a realistic-sized image inline through evaluation and grading', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  // Above the 1 KiB blob-externalization threshold: a data URI here would
  // become a blob reference during evaluation, and llm-rubric rejects
  // blob-backed images instead of grading the picture.
  const bigPng = new Uint8Array(4096).fill(7);
  fetch.mockResolvedValueOnce(new Response(bigPng, { headers: { 'content-type': 'image/png' } }));

  const result = await provider.callApi('a cat');
  const expectedBase64 = Buffer.from(bigPng).toString('base64');
  expect(result.images).toEqual([{ data: expectedBase64, mimeType: 'image/png' }]);

  const evaluated = await extractAndStoreBinaryData(result);
  expect(evaluated?.images?.[0].data).toBe(expectedBase64);
  expect(evaluated?.images?.[0].blobRef).toBeUndefined();

  const graded = materializeImageOutputsForGrading(evaluated?.images);
  expect(graded.imageData).toEqual([
    {
      dataUri: `data:image/png;base64,${expectedBase64}`,
      base64Data: expectedBase64,
      mimeType: 'image/png',
    },
  ]);
});

it('rejects a zero-byte image stream instead of reporting success', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  const emptyBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  fetch.mockResolvedValueOnce(
    new Response(emptyBody, { headers: { 'content-type': 'image/png' } }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('empty body');
  expect(result.output).toBeUndefined();
  expect(result.images).toBeUndefined();
});

it('rejects an explicit non-image content type instead of trusting the URL suffix', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1 },
  });
  submitOk();
  respond({
    status: 'success',
    data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
  });
  let cancelled = false;
  const htmlBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<html>not a picture</html>'));
    },
    cancel() {
      cancelled = true;
    },
  });
  fetch.mockResolvedValueOnce(
    new Response(htmlBody, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('did not return an image');
  expect(result.output).toBeUndefined();
  expect(result.images).toBeUndefined();
  expect(cancelled).toBe(true);
});

it.each([
  ['generic binary', 'application/octet-stream'],
  ['missing', undefined],
])(
  'infers the image type from the URL suffix for a %s content type',
  async (_label, contentType) => {
    const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
      config: { pollIntervalMs: 1 },
    });
    submitOk();
    respond({
      status: 'success',
      data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
    });
    fetch.mockResolvedValueOnce(
      new Response(
        pngBytes,
        contentType ? { headers: { 'content-type': contentType } } : undefined,
      ),
    );
    const result = await provider.callApi('a cat');
    expect(result.error).toBeUndefined();
    expect(result.images).toEqual([
      { data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' },
    ]);
  },
);
