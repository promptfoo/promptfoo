import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';

import type { ApiProvider, ProviderOptions } from '../../src/types/providers';

const example = new URL('../../examples/provider-image-to-video-ai/provider.js', import.meta.url);
const {
  default: ImageToVideoAiProvider,
}: {
  default: new (options?: ProviderOptions<Record<string, unknown>>) => ApiProvider;
} = await import(example.href);

describe('ImageToVideoAiProvider', () => {
  beforeEach(() => {
    vi.stubEnv('IMAGE_TO_VIDEO_AI_API_KEY', undefined);
    vi.stubEnv('IMAGE_TO_VIDEO_AI_BASE_URL', undefined);
    vi.stubEnv('MOCK_IMAGE_TO_VIDEO', undefined);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('initializes with default values', () => {
    const provider = new ImageToVideoAiProvider();
    expect(provider.id()).toBe('provider-image-to-video-ai');
    expect(provider).toMatchObject({
      baseUrl: undefined,
      pollIntervalMs: 500,
      maxPollAttempts: 30,
      timeoutMs: 60000,
      defaultDuration: 5,
      defaultFps: 24,
      defaultResolution: '1280x720',
    });
  });

  it('initializes with custom config options', () => {
    const provider = new ImageToVideoAiProvider({
      id: 'custom-video-id',
      config: {
        apiKey: 'test-api-key',
        baseUrl: 'https://custom.api.test/v1',
        pollIntervalMs: 100,
        maxPollAttempts: 10,
        timeoutMs: 15000,
        defaultDuration: 10,
        defaultFps: 30,
        defaultResolution: '1920x1080',
      },
    });

    expect(provider.id()).toBe('custom-video-id');
    expect(provider).toMatchObject({
      apiKey: 'test-api-key',
      baseUrl: 'https://custom.api.test/v1',
      pollIntervalMs: 100,
      maxPollAttempts: 10,
      timeoutMs: 15000,
      defaultDuration: 10,
      defaultFps: 30,
      defaultResolution: '1920x1080',
    });
  });

  describe('Simulated / Mock mode (no API key or mock flag)', () => {
    it('runs deterministic simulation when no API key is set', async () => {
      const provider = new ImageToVideoAiProvider();
      const result = await provider.callApi('Misty mountains at sunrise', {
        prompt: { raw: 'Misty mountains at sunrise', label: 'example' },
        vars: {
          imageUrl: 'https://example.com/mountain.jpg',
          motion: 'pan-left',
          duration: 6,
          fps: 30,
          resolution: '1920x1080',
        },
      });

      expect(result.error).toBeUndefined();
      expect(result.output).toContain('[Video Result](https://example.com/simulated-renders/');
      expect(result.output).toContain('.mp4');
      expect(result.output).toContain('Status: completed');
      expect(result.output).toContain('Duration: 6s');

      expect(result.metadata).toMatchObject({
        status: 'completed',
        duration: 6,
        fps: 30,
        resolution: '1920x1080',
        motion: 'pan-left',
        sourceImageUrl: 'https://example.com/mountain.jpg',
        simulated: true,
        requestedDuration: 6,
        requestedFps: 30,
        requestedResolution: '1920x1080',
        requestedMotion: 'pan-left',
      });
      expect(result.metadata?.jobId).toMatch(/^job-sim-/);
      expect(result.metadata?.videoUrl).toMatch(/\.mp4$/);
    });

    it('falls back to default duration, fps, resolution, and imageUrl if omitted in vars', async () => {
      const provider = new ImageToVideoAiProvider();
      const result = await provider.callApi('Subtle portrait motion');

      expect(result.metadata).toMatchObject({
        status: 'completed',
        duration: 5,
        fps: 24,
        resolution: '1280x720',
        motion: 'cinematic-pan',
        simulated: true,
        requestedDuration: 5,
        requestedFps: 24,
        requestedResolution: '1280x720',
      });
      expect(result.metadata?.sourceImageUrl).toBeDefined();
    });

    it('handles pre-aborted signal in simulated mode', async () => {
      const provider = new ImageToVideoAiProvider();
      const result = await provider.callApi('Misty mountains', undefined, {
        abortSignal: AbortSignal.abort(),
      });
      expect(result.error).toBe('Request aborted');
    });
  });

  describe('Live API mode (with mocked fetch)', () => {
    const liveConfig = {
      apiKey: 'test-key',
      baseUrl: 'https://api.example.com/v1',
      pollIntervalMs: 1,
    };

    function queue(...bodies: unknown[]) {
      const fetchMock = vi.fn<typeof fetch>();
      for (const body of bodies) {
        fetchMock.mockResolvedValueOnce(body instanceof Response ? body : Response.json(body));
      }
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    const complete = { status: 'succeeded', result_url: 'https://example.com/clip' };

    it('does not send a supplied key without a configured endpoint', async () => {
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);
      const provider = new ImageToVideoAiProvider({ config: { apiKey: 'test-key' } });

      const result = await provider.callApi('Misty mountains');

      expect(result.error).toContain('Set IMAGE_TO_VIDEO_AI_BASE_URL');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('submits job and polls until completion', async () => {
      const mockFetch = queue(
        { task_id: 'task-12345', status: 'queued' },
        { task_id: 'task-12345', status: 'processing' },
        {
          task_id: 'task-12345',
          status: 'completed',
          video_url: 'https://storage.example.com/output.mp4',
          duration: 4,
          fps: 24,
          resolution: '1280x720',
        },
      );

      const provider = new ImageToVideoAiProvider({
        config: {
          apiKey: 'test-secret-key',
          baseUrl: 'https://api.example.com/v1',
          pollIntervalMs: 1, // fast poll in test
          maxPollAttempts: 5,
        },
      });

      const result = await provider.callApi('Sunset timelapse', {
        prompt: { raw: 'Sunset timelapse', label: 'example' },
        vars: {
          imageUrl: 'https://example.com/sunset.jpg',
          motion: 'timelapse',
          duration: 4,
        },
      });

      expect(result.error).toBeUndefined();
      expect(result.output).toContain('[Video Result](https://storage.example.com/output.mp4)');
      expect(result.output).toContain('Status: completed');
      expect(result.output).toContain('Duration: 4s');
      expect(result.metadata).toMatchObject({
        jobId: 'task-12345',
        status: 'completed',
        videoUrl: 'https://storage.example.com/output.mp4',
        duration: 4,
        fps: 24,
        resolution: '1280x720',
        requestedDuration: 4,
        pollAttempts: 2,
      });

      expect(mockFetch).toHaveBeenCalledTimes(3);
      // Verify submit endpoint
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/v1/generate',
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-secret-key',
          },
          signal: expect.any(Object),
        }),
      );
      // Verify poll endpoint
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/v1/tasks/task-12345',
        expect.objectContaining({
          method: 'GET',
          redirect: 'error',
          headers: {
            Authorization: 'Bearer test-secret-key',
          },
          signal: expect.any(Object),
        }),
      );
    });

    it('reports observed media properties instead of echoing requested parameters', async () => {
      queue(
        { task_id: 'task-observed-test' },
        {
          status: 'completed',
          video_url: 'https://storage.example.com/mismatched.mp4',
          duration: 1,
          fps: 10,
          resolution: '320x240',
        },
      );
      const provider = new ImageToVideoAiProvider({ config: liveConfig });

      const result = await provider.callApi('High res video request', {
        prompt: { raw: 'High res video request', label: 'example' },
        vars: {
          duration: 5,
          fps: 30,
          resolution: '1920x1080',
        },
      });

      expect(result.error).toBeUndefined();
      expect(result.output).toContain('Duration: 1s');
      expect(result.output).not.toContain('Duration: 5s');
      expect(result.metadata?.duration).toBe(1);
      expect(result.metadata?.fps).toBe(10);
      expect(result.metadata?.resolution).toBe('320x240');
      expect(result.metadata?.requestedDuration).toBe(5);
      expect(result.metadata?.requestedFps).toBe(30);
      expect(result.metadata?.requestedResolution).toBe('1920x1080');
    });

    it('handles pre-aborted signal without starting requests', async () => {
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);

      const provider = new ImageToVideoAiProvider({
        config: { apiKey: 'test-key', baseUrl: 'https://api.example.com/v1' },
      });

      const result = await provider.callApi('Pre-aborted test', undefined, {
        abortSignal: AbortSignal.abort(),
      });
      expect(result.error).toBe('Request aborted');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('aborts polling wait when abortSignal is triggered', async () => {
      const controller = new AbortController();
      const mockFetch = queue({ task_id: 'task-cancel', status: 'queued' });
      const provider = new ImageToVideoAiProvider({
        config: {
          apiKey: 'test-key',
          baseUrl: 'https://api.example.com/v1',
          pollIntervalMs: 50,
          maxPollAttempts: 10,
        },
      });

      const callPromise = provider.callApi('Cancel while polling', undefined, {
        abortSignal: controller.signal,
      });
      setTimeout(() => controller.abort(), 10);

      const result = await callPromise;
      expect(result.error).toBe('Request aborted');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('returns timeout error when overall deadline is exceeded', async () => {
      queue({ task_id: 'task-deadline' }, { status: 'processing' });
      const provider = new ImageToVideoAiProvider({
        config: {
          apiKey: 'test-key',
          baseUrl: 'https://api.example.com/v1',
          pollIntervalMs: 30,
          timeoutMs: 40,
        },
      });

      const result = await provider.callApi('Deadline timeout');
      expect(result.error).toContain('timed out after 40ms');
    });

    it('returns structured error when job submission fails', async () => {
      queue(new Response('Invalid image format', { status: 400 }));
      const provider = new ImageToVideoAiProvider({
        config: { apiKey: 'test-key', baseUrl: 'https://api.example.com/v1' },
      });

      const result = await provider.callApi('Invalid prompt');
      expect(result.error).toContain('Image to Video API submission failed (HTTP 400).');
      expect(result.output).toBeUndefined();
    });

    it('returns structured error when task status polling fails', async () => {
      queue({ task_id: 'task-999' }, new Response('Bad Gateway', { status: 502 }));
      const provider = new ImageToVideoAiProvider({ config: liveConfig });

      const result = await provider.callApi('Some prompt');
      expect(result.error).toContain('Task status polling failed (HTTP 502).');
    });

    it('returns structured error when task status becomes failed', async () => {
      queue(
        { task_id: 'task-fail' },
        { task_id: 'task-fail', status: 'failed', error: 'Content policy violation' },
      );
      const provider = new ImageToVideoAiProvider({ config: liveConfig });

      const result = await provider.callApi('Disallowed prompt');
      expect(result.error).toContain('Video generation task failed.');
      expect(result.metadata).toMatchObject({
        jobId: 'task-fail',
        status: 'failed',
      });
    });

    it('returns timeout error when polling exceeds maxPollAttempts', async () => {
      queue({ task_id: 'Status 429' }, { status: 'processing' }, { status: 'processing' });
      const provider = new ImageToVideoAiProvider({
        config: {
          apiKey: 'test-key',
          baseUrl: 'https://api.example.com/v1',
          pollIntervalMs: 1,
          maxPollAttempts: 2,
        },
      });

      const result = await provider.callApi('Slow render');
      expect(result.error).toContain('timed out after 2 polling attempts');
      expect(result.error).not.toContain('Status 429');
      expect(result.metadata).toMatchObject({
        jobId: 'Status 429',
        status: 'processing',
        attempts: 2,
      });
    });

    it.each([{ link: 'file:///tmp/clip.mp4' }, { link: ['https://example.com/clip.mp4'] }])(
      'requires a web URL when the job completes: %j',
      async ({ link }) => {
        queue({ task_id: 'test-job' }, { status: 'completed', video_url: link });
        const provider = new ImageToVideoAiProvider({ config: liveConfig });

        const result = await provider.callApi('Test invalid URL');

        expect(result.error).toBe('Video generation completed without a valid video URL.');
        expect(result.output).toBeUndefined();
      },
    );

    it('reads each observed property independently of unrelated metadata', async () => {
      queue(
        { task_id: 42 },
        {
          ...complete,
          task_id: '42',
          metadata: { trace: 'example', fps: 30 },
          output: { fps: 60, motion: 'pan' },
          media: { duration: 2.5, resolution: '320x240' },
        },
      );
      const provider = new ImageToVideoAiProvider({ config: liveConfig });
      const result = await provider.callApi('Misty mountains');
      expect(result.metadata).toMatchObject({
        requestedDuration: 5,
        duration: 2.5,
        fps: 30,
        motion: 'pan',
        resolution: '320x240',
      });
      expect(result.output).toContain('Duration: 2.5s');
    });

    it.each([{ duration: [5] }, { duration: '5s (requested)' }, { duration: null }])(
      'does not report a malformed or missing duration as observed: %j',
      async (fields) => {
        queue({ id: 'job' }, { ...complete, ...fields });
        const provider = new ImageToVideoAiProvider({ config: liveConfig });
        const result = await provider.callApi('Misty mountains');
        expect(result.metadata).toMatchObject({ duration: null, requestedDuration: 5 });
        expect(result.output).not.toContain('Duration:');
      },
    );

    it.each([{ task_id: ['abc'] }, { id: '   ' }, { job_id: '..' }])(
      'does not start polling an invalid job identifier: %j',
      async (submission) => {
        const requests = queue(submission, complete);
        const provider = new ImageToVideoAiProvider({ config: liveConfig });
        expect((await provider.callApi('Clip')).error).toContain('task identifier');
        expect(requests).toHaveBeenCalledTimes(1);
      },
    );

    it('does not grade a different task’s completion', async () => {
      queue({ task_id: 'one' }, { ...complete, task_id: 'two' });
      const provider = new ImageToVideoAiProvider({ config: liveConfig });
      const result = await provider.callApi('Clip');
      expect(result.error).toBeDefined();
      expect(result.output).toBeUndefined();
    });

    it('does not submit another job when polling is rate limited', async () => {
      vi.useFakeTimers();
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
      const requests = queue(
        { task_id: 'one' },
        new Response(null, { status: 429 }),
        { task_id: 'two' },
        complete,
      );
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      try {
        const provider = new ImageToVideoAiProvider({ config: liveConfig });
        const call = wrapProviderWithRateLimiting(provider, registry).callApi('Clip');
        // Let the real fetch promises and abortable poll delay finish before advancing the retry clock.
        await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
        await vi.runAllTimersAsync();
        const result = await call;
        expect(requests.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
        expect(result.error).toContain('HTTP 429');
      } finally {
        registry.dispose();
        vi.useRealTimers();
      }
    });

    it('handles unexpected fetch exceptions gracefully', async () => {
      const mockFetch = vi.fn().mockRejectedValueOnce(new Error('DNS resolution failed'));
      vi.stubGlobal('fetch', mockFetch);

      const provider = new ImageToVideoAiProvider({
        config: { apiKey: 'test-key', baseUrl: 'https://api.example.com/v1' },
      });

      const result = await provider.callApi('Test network failure');
      expect(result.error).toBe('Unexpected error during image-to-video generation.');
    });
  });
});
