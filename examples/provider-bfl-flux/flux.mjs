import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// BFL routes jobs to regional clusters. Only the API hosts may receive x-key.
function bflUrl(value, hostPattern) {
  if (typeof value !== 'string' || !URL.canParse(value)) {
    return undefined;
  }
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !hostPattern.test(url.hostname)
  ) {
    return undefined;
  }
  return url;
}

async function pollJob(job, video, headers, request) {
  const { signal } = request;
  const polling = bflUrl(job.polling_url, /^api(?:\.[a-z0-9-]+)?\.bfl\.ai$/);
  if (
    !polling ||
    polling.pathname !== '/v1/get_result' ||
    !job.id ||
    polling.searchParams.get('id') !== job.id
  ) {
    return { error: 'FLUX returned an invalid polling URL or task ID' };
  }

  while (true) {
    await sleep(video ? 2000 : 1000, undefined, { signal });
    const poll = await fetch(polling, { ...request, headers });
    // BFL may send a terminal task status with HTTP 503.
    const task = await poll.json().catch(() => null);
    signal.throwIfAborted();
    if (
      ['Request Moderated', 'Content Moderated', 'Task not found', 'Error'].includes(task?.status)
    ) {
      return { error: 'FLUX task failed (' + task.status + ')' };
    }
    if (!poll.ok) {
      return { error: 'FLUX polling failed with HTTP ' + poll.status };
    }
    if (['Pending', 'Reasoning', 'Generating'].includes(task?.status)) {
      continue;
    }
    if (task?.status !== 'Ready') {
      return { error: 'FLUX returned an unexpected task status' };
    }

    return { sample: task.result?.sample };
  }
}

async function saveMedia(response, directory, video, signal) {
  // Bound the download and check the actual container before creating a file.
  const chunks = [];
  let sizeBytes = 0;
  for await (const chunk of response.body) {
    sizeBytes += chunk.length;
    if (sizeBytes > 100 * 1024 * 1024) {
      return { error: 'FLUX download exceeds the 100 MiB example limit' };
    }
    chunks.push(chunk);
  }

  const data = Buffer.concat(chunks);
  const valid = video
    ? data.subarray(4, 8).equals(Buffer.from('ftyp'))
    : data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (!valid) {
    return { error: 'FLUX returned an unexpected media format' };
  }

  const output = path.join(directory, randomUUID() + (video ? '.mp4' : '.png'));
  signal.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(output, data, { flag: 'wx', mode: 0o600, signal });
  return { output, metadata: { sizeBytes, mimeType: video ? 'video/mp4' : 'image/png' } };
}

export default class FluxProvider {
  // Replaying a failed poll as a new generation could charge twice.
  handlesOwnRetries = true;

  constructor({ config = {} } = {}) {
    this.config = config;
  }

  id() {
    return this.config.model || 'bfl-flux';
  }

  async callApi(prompt, _context, { abortSignal } = {}) {
    const {
      model,
      mode = 'fast',
      outputDir = path.join(import.meta.dirname, 'outputs'),
    } = this.config;
    if (
      !['flux-3.1-image', 'flux-3.1-video'].includes(model) ||
      !['fast', 'quality'].includes(mode)
    ) {
      return { error: 'Select flux-3.1-image or flux-3.1-video and fast or quality mode' };
    }
    if (typeof outputDir !== 'string' || !outputDir.trim()) {
      return { error: 'Set outputDir to a directory path' };
    }
    const key = process.env.BFL_API_KEY?.trim();
    if (!key) {
      return { error: 'Set BFL_API_KEY to generate media' };
    }

    const video = model === 'flux-3.1-video';
    const deadline = AbortSignal.timeout(10 * 60_000);
    const signal = abortSignal ? AbortSignal.any([abortSignal, deadline]) : deadline;
    const request = { signal, redirect: 'error' };
    const headers = { 'x-key': key };
    let stage = 'submission';
    try {
      signal.throwIfAborted();
      const submit = await fetch('https://api.bfl.ai/v1/' + model, {
        ...request,
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          mode,
          aspect_ratio: '16:9',
          ...(video ? { duration: 5, resolution: 'hd' } : { output_format: 'png' }),
        }),
      });
      if (!submit.ok) {
        return { error: 'FLUX submission failed with HTTP ' + submit.status };
      }
      const job = await submit.json();
      stage = 'polling';
      const result = await pollJob(job, video, headers, request);
      if (result.error) {
        return result;
      }

      stage = 'download';
      const sample = bflUrl(result.sample, /^delivery\.[a-z0-9-]+\.bfl\.ai$/);
      if (!sample) {
        return { error: 'FLUX returned an invalid media URL' };
      }
      // A signed delivery URL needs no API key. Keep it out of eval results.
      const media = await fetch(sample, request);
      if (!media.ok || !media.body) {
        return { error: 'FLUX download failed with HTTP ' + media.status };
      }
      return await saveMedia(media, outputDir, video, signal);
    } catch {
      if (signal.aborted) {
        return { error: deadline.aborted ? 'FLUX timed out after 10 minutes' : 'FLUX cancelled' };
      }
      // Network errors can contain signed URLs or other private request data.
      return { error: 'FLUX ' + stage + ' failed' };
    }
  }
}
