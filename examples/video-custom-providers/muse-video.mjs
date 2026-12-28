import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { validateHeaderValue } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const endpoint = 'https://openrouter.ai/api/v1/videos';
const model = 'meta/muse-video-2';

export default class MuseVideo {
  // Replaying callApi after a transient error could start another paid job.
  handlesOwnRetries = true;

  id() {
    return model;
  }

  async callApi(prompt, _context, { abortSignal } = {}) {
    const key = process.env.OPENROUTER_API_KEY;
    if (!key || process.env.ALLOW_VIDEO_CHARGES !== 'yes') {
      return { error: 'Set OPENROUTER_API_KEY and ALLOW_VIDEO_CHARGES=yes to buy a video.' };
    }
    const timeout = AbortSignal.timeout(600_000);
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
    async function request(url, body) {
      const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
      if (body && process.env.VIDEO_IDEMPOTENCY_KEY) {
        headers['Idempotency-Key'] = process.env.VIDEO_IDEMPOTENCY_KEY;
      }
      // Fetch includes malformed header values in errors. Validate without echoing the key.
      for (const [name, value] of Object.entries(headers)) validateHeaderValue(name, value);
      const response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
        signal,
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    }
    let id, cost;
    try {
      const args = { model, prompt, duration: 4, resolution: '720p' };
      let job = await (await request(endpoint, args)).json();
      if (typeof job.id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(job.id)) {
        throw new Error('Invalid job ID');
      }
      id = job.id;
      const url = `${endpoint}/${id}`;
      if (job.polling_url && job.polling_url !== url) throw new Error('Unexpected polling URL');
      while (job.status === 'pending' || job.status === 'in_progress') {
        await sleep(30_000, undefined, { signal });
        job = await (await request(url)).json();
        if (job.id !== id) throw new Error('Unexpected job ID');
      }
      if (job.status !== 'completed') throw new Error('Video job did not complete');
      const usage = job.usage;
      if (!usage?.is_byok && Number.isFinite(usage?.cost) && usage.cost >= 0) cost = usage.cost;
      const content = `${url}/content?index=0`;
      if (job.unsigned_urls?.[0] !== content) throw new Error('Unexpected content URL');
      const chunks = [];
      let size = 0;
      for await (const chunk of (await request(content)).body) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw new Error('Clip exceeds 32 MiB');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.toString('utf8', 4, 8) !== 'ftyp') {
        throw new Error('Expected an MP4 file');
      }
      const path = resolve(`muse-${randomUUID()}.mp4`);
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      return { output: path, cost, metadata: { jobId: id } };
    } catch (error) {
      return {
        cost,
        error: `${error instanceof SyntaxError ? 'Invalid job response' : error.message}. Check OpenRouter job ${id ?? 'history'} before resubmitting.`,
      };
    }
  }
}
