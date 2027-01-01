import { setTimeout as sleep } from 'node:timers/promises';

function validJobId(value) {
  return (
    Number.isSafeInteger(value) ||
    (typeof value === 'string' && value.trim() !== '' && value !== '.' && value !== '..')
  );
}

// Keep decimal text as returned. Arrays and objects must not become durations by interpolation.
function measurement(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) {
    return value;
  }
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Generic Custom Promptfoo Provider for Asynchronous Image to Video AI workflows.
 *
 * Demonstrates evaluating asynchronous video generation workflows:
 * - Submitting source image + motion prompt
 * - Polling asynchronous task status until completion
 * - Propagating cancellation via AbortSignal and bounding overall execution time
 * - Returning markdown output with video preview links
 * - Exposing observed media metadata (resolution, duration, fps) vs requested settings
 *
 * Environment variables:
 * - IMAGE_TO_VIDEO_AI_API_KEY: Optional API key for live provider integration
 * - IMAGE_TO_VIDEO_AI_BASE_URL: Explicit base URL for live integration
 *
 * By default runs as an explicitly generic local simulation without external network calls.
 */

class ImageToVideoAiProvider {
  // Retrying a failed status check must not submit another generation job.
  handlesOwnRetries = true;

  constructor(options = {}) {
    this.providerId = options.id || 'provider-image-to-video-ai';
    this.config = options.config || {};
    this.apiKey = this.config.apiKey || process.env.IMAGE_TO_VIDEO_AI_API_KEY;
    const baseUrl = this.config.baseUrl || process.env.IMAGE_TO_VIDEO_AI_BASE_URL;
    this.baseUrl = baseUrl?.replace(/\/+$/, '');
    this.pollIntervalMs = Number(this.config.pollIntervalMs) || 500;
    this.maxPollAttempts = Number(this.config.maxPollAttempts) || 30;
    this.timeoutMs = Number(this.config.timeoutMs) || 60000;
    this.defaultDuration = Number(this.config.defaultDuration) || 5;
    this.defaultFps = Number(this.config.defaultFps) || 24;
    this.defaultResolution = this.config.defaultResolution || '1280x720';
  }

  id() {
    return this.providerId;
  }

  sleep(ms, signal) {
    return sleep(ms, undefined, { signal });
  }

  hasValidApiKey() {
    return (
      typeof this.apiKey === 'string' &&
      this.apiKey.trim().length > 0 &&
      !['undefined', 'null', 'YOUR_API_KEY'].includes(this.apiKey) &&
      !this.apiKey.startsWith('{{')
    );
  }

  async submitJob(body, signal) {
    const res = await fetch(`${this.baseUrl}/generate`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      return { error: `Image to Video API submission failed (HTTP ${res.status}).` };
    }
    const data = await res.json();
    const jobId = data?.task_id || data?.id || data?.job_id;
    if (!jobId || !validJobId(jobId)) {
      return { error: 'Image to Video API did not return a valid task identifier.' };
    }
    return { jobId, status: data.status || 'queued' };
  }

  async pollUntilComplete(jobId, signal) {
    let attempts = 0;
    while (attempts < this.maxPollAttempts) {
      attempts += 1;
      await this.sleep(this.pollIntervalMs, signal);

      const res = await fetch(`${this.baseUrl}/tasks/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        signal,
      });

      if (!res.ok) {
        return { error: `Task status polling failed (HTTP ${res.status}).` };
      }

      const data = await res.json();
      const returnedId = data?.task_id ?? data?.job_id;
      if (returnedId != null && (!validJobId(returnedId) || String(returnedId) !== String(jobId))) {
        return { error: 'Task status response does not match the submitted job.' };
      }
      const rawStatus = data?.status || '';
      if (typeof rawStatus !== 'string') {
        return { error: 'Task status response has an invalid status.' };
      }
      const status = rawStatus.toLowerCase();

      if (status === 'completed' || status === 'succeeded') {
        const link = data.video_url || data.result_url || data.url;
        const videoUrl = typeof link === 'string' && URL.parse(link);
        if (!videoUrl || !['http:', 'https:'].includes(videoUrl.protocol)) {
          return { error: 'Video generation completed without a valid video URL.' };
        }

        // A response may have tracing metadata and separate media properties.
        const observed = (key) =>
          data[key] ?? data.metadata?.[key] ?? data.output?.[key] ?? data.media?.[key] ?? null;
        return {
          status,
          videoUrl: videoUrl.href,
          observedDuration: measurement(observed('duration')),
          observedFps: measurement(observed('fps')),
          observedResolution: observed('resolution'),
          observedMotion: data.motion_type ?? observed('motion'),
          attempts,
        };
      }

      if (status === 'failed' || status === 'error') {
        return {
          error: 'Video generation task failed.',
          metadata: { jobId, status, attempts },
        };
      }
    }

    return {
      error: `Video generation task timed out after ${attempts} polling attempts.`,
      metadata: { jobId, status: 'processing', attempts },
    };
  }

  /**
   * Main Promptfoo provider invocation.
   *
   * @param {string} prompt - The rendered prompt string
   * @param {object} context - Test context containing variables (vars) and test case info
   * @param {object} options - Call options including abortSignal and timeoutMs
   * @returns {Promise<{output?: string, error?: string, metadata?: object}>}
   */
  async callApi(prompt, context = {}, options = {}) {
    if (options?.abortSignal?.aborted) {
      return { error: 'Request aborted' };
    }

    const vars = context.vars || {};
    const imageUrl =
      vars.imageUrl ||
      this.config.defaultImageUrl ||
      'https://images.unsplash.com/photo-1506744038136-46273834b3fb';
    const motion = vars.motion || this.config.motion || 'cinematic-pan';
    const duration = Number(vars.duration) || this.defaultDuration;
    const fps = Number(vars.fps) || this.defaultFps;
    const resolution = vars.resolution || this.defaultResolution;

    const requested = {
      prompt,
      imageUrl,
      motion,
      duration,
      fps,
      resolution,
    };

    if (
      !this.hasValidApiKey() ||
      this.config.mock === true ||
      process.env.MOCK_IMAGE_TO_VIDEO === 'true'
    ) {
      return this.simulateGeneration(requested);
    }

    if (!this.baseUrl) {
      return { error: 'Set IMAGE_TO_VIDEO_AI_BASE_URL to enable live image-to-video generation.' };
    }

    const timeoutMs = Number(options?.timeoutMs) || this.timeoutMs;
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => {
      timeoutController.abort(new Error(`Video generation timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    const combinedSignal = options?.abortSignal
      ? AbortSignal.any([options.abortSignal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const submit = await this.submitJob(
        {
          image_url: imageUrl,
          prompt,
          motion_type: motion,
          duration,
          fps,
          resolution,
        },
        combinedSignal,
      );

      if (submit.error) {
        return { error: submit.error };
      }

      const poll = await this.pollUntilComplete(submit.jobId, combinedSignal);
      if (poll.error) {
        return { error: poll.error, ...(poll.metadata && { metadata: poll.metadata }) };
      }

      const durationText =
        poll.observedDuration == null ? '' : `\nDuration: ${poll.observedDuration}s`;

      return {
        output: `[Video Result](${poll.videoUrl})\nStatus: ${poll.status}${durationText}`,
        metadata: {
          jobId: submit.jobId,
          status: poll.status,
          videoUrl: poll.videoUrl,
          duration: poll.observedDuration,
          resolution: poll.observedResolution,
          fps: poll.observedFps,
          motion: poll.observedMotion,
          pollAttempts: poll.attempts,
          sourceImageUrl: imageUrl,
          requestedDuration: duration,
          requestedResolution: resolution,
          requestedFps: fps,
          requestedMotion: motion,
          requested,
        },
      };
    } catch (err) {
      if (timeoutController.signal.aborted) {
        return { error: `Video generation timed out after ${timeoutMs}ms.` };
      }
      if (options?.abortSignal?.aborted || err?.name === 'AbortError') {
        return { error: 'Request aborted' };
      }
      return { error: 'Unexpected error during image-to-video generation.' };
    } finally {
      clearTimeout(timeoutId);
      // A failed HTTP response can arrive before its body finishes streaming.
      timeoutController.abort();
    }
  }

  /**
   * Deterministic generic simulation for local verification, CI, and keyless demonstration.
   */
  simulateGeneration(requested) {
    const { prompt, imageUrl, motion, duration, fps, resolution } = requested;
    const slug =
      prompt
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 30) || 'clip';
    const jobId = `job-sim-${slug}`;
    const videoUrl = `https://example.com/simulated-renders/${jobId}.mp4`;

    return {
      output: `[Video Result](${videoUrl})\nStatus: completed\nDuration: ${duration}s`,
      metadata: {
        jobId,
        status: 'completed',
        videoUrl,
        duration,
        resolution,
        fps,
        motion,
        pollAttempts: 1,
        sourceImageUrl: imageUrl,
        simulated: true,
        requestedDuration: duration,
        requestedResolution: resolution,
        requestedFps: fps,
        requestedMotion: motion,
        requested,
      },
    };
  }
}

export default ImageToVideoAiProvider;
export { ImageToVideoAiProvider };
