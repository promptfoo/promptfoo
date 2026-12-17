const { randomUUID } = require('node:crypto');
const timers = require('node:timers/promises');

const API = 'https://flowspeech.io/api/v1/tts/jobs';
const PENDING = new Set(['queued', 'running', 'merging', 'settling']);

module.exports = class FlowSpeechProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
  }

  id() {
    return 'flowspeech-example';
  }

  async callApi(prompt, _context, options = {}) {
    const token = process.env.FLOWSPEECH_API_KEY;
    if (!token) {
      return { error: 'Set FLOWSPEECH_API_KEY before running this example' };
    }
    const requestId = this.config.requestId ?? randomUUID();
    const timeoutMs = this.config.timeoutMs ?? 120000;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
      return { error: 'timeoutMs must be a positive integer' };
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.abortSignal ? AbortSignal.any([timeout, options.abortSignal]) : timeout;
    let jobId;
    try {
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const request = async (url, init = {}) => {
        const response = await fetch(url, {
          ...init,
          redirect: 'error',
          headers: { ...headers, ...init.headers },
          signal,
        });
        if (!response.ok) {
          throw new Error(`FlowSpeech HTTP ${response.status}; request ID ${requestId}`);
        }
        return { job: await response.json(), retryAfter: response.headers.get('Retry-After') };
      };
      let response = await request(API, {
        method: 'POST',
        headers: { 'Idempotency-Key': requestId },
        body: JSON.stringify({
          input: { mode: 'single', text: prompt, voiceName: this.config.voiceName ?? 'Kore' },
        }),
      });
      jobId = response.job.id;
      if (typeof jobId !== 'string' || !jobId) {
        throw new Error('FlowSpeech response has no job ID');
      }
      while (PENDING.has(response.job.status)) {
        const seconds = Number(response.retryAfter);
        const delayMs = Math.min(timeoutMs, Math.max(5000, (seconds || 0) * 1000));
        await timers.setTimeout(delayMs, undefined, { signal });
        response = await request(`${API}/${encodeURIComponent(jobId)}`);
      }
      const job = response.job;
      if (job.status !== 'success') {
        throw new Error(`FlowSpeech job ${job.status}: ${job.error?.code ?? 'unknown error'}`);
      }
      if (!job.result?.url || new URL(job.result.url).protocol !== 'https:') {
        throw new Error('FlowSpeech job has no downloadable HTTPS audio result');
      }
      // Result links are public: never forward the API Bearer token to audio storage.
      const audioResponse = await fetch(job.result.url, { signal, redirect: 'error' });
      if (!audioResponse.ok) {
        throw new Error(`Audio download HTTP ${audioResponse.status}`);
      }
      const audio = Buffer.from(await audioResponse.arrayBuffer());
      if (audio.length === 0) {
        throw new Error('FlowSpeech returned empty audio');
      }
      return {
        output: `Generated speech with ${this.config.voiceName ?? 'Kore'}`,
        audio: { data: audio.toString('base64'), format: 'wav' },
        metadata: {
          requestId,
          jobId,
          usage: job.usage,
          mimeType: job.result.mimeType,
          sampleRate: job.result.sampleRate,
          audioBytes: audio.length,
        },
      };
    } catch (error) {
      // A submission may already have consumed credits. Never let the evaluator
      // replay this entire call after a polling/download failure or lost response.
      return { error: error.message, metadata: { requestId, jobId, rateLimitRetryable: false } };
    }
  }
};
