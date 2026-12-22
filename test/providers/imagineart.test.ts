import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { ImagineArtProvider } from '../../src/providers/imagineart';
import { loadApiProvider } from '../../src/providers/index';

const api = 'https://api.imagine.art/v1';
const fetch = vi.fn<typeof globalThis.fetch>();

function respond(data: unknown, status = 200) {
  fetch.mockResolvedValueOnce(Response.json(data, { status }));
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

it('submits an image job, polls until completed, and returns markdown', async () => {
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

  const result = await provider.callApi('a [cat]\non a roof');
  expect(result).toEqual({
    output: '![a (cat) on a roof](https://cdn.example/cat.png)',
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
  expect(fetch).toHaveBeenCalledTimes(3);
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
  expect(loaded.id()).toBe('imagineart:image:imagineart-2.0');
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
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1, timeoutMs: 5 },
  });
  submitOk();
  fetch.mockImplementation(async () =>
    Response.json({ status: 'success', data: { status: 'processing' } }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('timed out');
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

    const resultPromise = provider.callApi('a cat');
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await resultPromise;
    expect(result.output).toContain('https://cdn.example/cat.png');
    expect(fetch).toHaveBeenCalledTimes(3);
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
    submitOk();
    // Five throttled polls exhaust the shared fetch layer's retries and it
    // throws a structured rate-limit error carrying Retry-After; the
    // provider waits that long and polls again instead of failing.
    for (let i = 0; i < 5; i++) {
      fetch.mockResolvedValueOnce(
        Response.json(
          { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
          { status: 429, headers: { 'retry-after-ms': '10' } },
        ),
      );
    }
    respond({
      status: 'success',
      data: { status: 'completed', images: [{ url: 'https://cdn.example/cat.png' }] },
    });

    const resultPromise = provider.callApi('a cat');
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await resultPromise;
    expect(result.output).toContain('https://cdn.example/cat.png');
    expect(fetch).toHaveBeenCalledTimes(7);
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

it('stops polling when the caller aborts', async () => {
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
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(resultPromise).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('does not return a completion that lands after the timeout budget', async () => {
  const provider = new ImagineArtProvider('image', 'imagineart-2.0', {
    config: { pollIntervalMs: 1, timeoutMs: 30 },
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
          200,
        );
      }),
  );
  const result = await provider.callApi('a cat');
  expect(result.error).toContain('timed out');
  expect(result.output).toBeUndefined();
});
