import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// BFL assigns each job to a region. Check the host including any nonstandard port.
function bflUrl(value, hosts) {
  const url = typeof value === 'string' && URL.parse(value);
  if (url && url.protocol === 'https:' && !url.username && !url.password && hosts.test(url.host)) {
    return url;
  }
}

async function pollJob({ id, polling_url }, options) {
  const url = bflUrl(polling_url, /^api(?:\.[a-z0-9-]+)?\.bfl\.ai$/);
  if (!id || url?.pathname !== '/v1/get_result' || url.searchParams.get('id') !== id) {
    return { error: 'Invalid BFL polling URL or task ID' };
  }

  while (true) {
    await sleep(2000, undefined, { signal: options.signal });
    const poll = await fetch(url, options);
    // BFL can return a terminal status with HTTP 503. Only echo known status names.
    const task = await poll.json().catch(() => null);
    options.signal.throwIfAborted();
    const status = task?.status;
    if (['Request Moderated', 'Content Moderated', 'Task not found', 'Error'].includes(status)) {
      return { error: 'FLUX task failed (' + status + ')' };
    }
    if (!poll.ok) {
      return { error: 'FLUX polling failed with HTTP ' + poll.status };
    }
    if (status === 'Ready') {
      return { sample: task.result?.sample };
    }
    if (!['Pending', 'Reasoning', 'Generating'].includes(status)) {
      return { error: 'Unexpected FLUX task status' };
    }
  }
}

async function download(sample, directory, video, signal) {
  const url = bflUrl(sample, /^delivery\.[a-z0-9-]+\.bfl\.ai$/);
  if (!url) {
    return { error: 'Invalid BFL media URL' };
  }
  // The signed URL needs no API key. Keep it out of eval results.
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok || !response.body) {
    return { error: 'FLUX download failed with HTTP ' + response.status };
  }
  const chunks = [];
  let sizeBytes = 0;
  for await (const chunk of response.body) {
    sizeBytes += chunk.length;
    if (sizeBytes > 100 * 1024 * 1024) {
      return { error: 'FLUX download exceeds 100 MiB' };
    }
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  const valid = video
    ? data.toString('latin1', 4, 8) === 'ftyp'
    : data.toString('hex', 0, 8) === '89504e470d0a1a0a';
  if (!valid) {
    return { error: 'Unexpected FLUX media format' };
  }

  const output = path.join(directory, randomUUID() + (video ? '.mp4' : '.png'));
  signal.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(output, data, { flag: 'wx', mode: 0o600, signal });
  return { output, metadata: { sizeBytes, mimeType: video ? 'video/mp4' : 'image/png' } };
}

export default class FluxProvider {
  // Retrying a failed poll as a new generation could charge twice.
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
    const key = process.env.BFL_API_KEY?.trim();
    if (!key) {
      return { error: 'Set BFL_API_KEY to generate media' };
    }
    if (
      !['flux-3.1-image', 'flux-3.1-video'].includes(model) ||
      !['fast', 'quality'].includes(mode)
    ) {
      return { error: 'Select flux-3.1-image or flux-3.1-video and fast or quality mode' };
    }
    if (typeof outputDir !== 'string' || !outputDir.trim()) {
      return { error: 'Set outputDir to a directory path' };
    }

    const video = model === 'flux-3.1-video';
    const format = video ? { duration: 5, resolution: 'hd' } : { output_format: 'png' };
    const deadline = AbortSignal.timeout(600_000);
    const signal = abortSignal ? AbortSignal.any([abortSignal, deadline]) : deadline;
    const headers = { 'x-key': key, 'Content-Type': 'application/json' };
    const options = { headers, signal, redirect: 'error' };
    let stage = 'submission';
    try {
      signal.throwIfAborted();
      const submit = await fetch('https://api.bfl.ai/v1/' + model, {
        ...options,
        method: 'POST',
        body: JSON.stringify({ prompt, mode, aspect_ratio: '16:9', ...format }),
      });
      if (!submit.ok) {
        return { error: 'FLUX submission failed with HTTP ' + submit.status };
      }
      stage = 'polling';
      const result = await pollJob(await submit.json(), options);
      if (result.error) {
        return result;
      }
      stage = 'download';
      return await download(result.sample, outputDir, video, signal);
    } catch {
      if (signal.aborted) {
        return { error: deadline.aborted ? 'FLUX timed out after 10 minutes' : 'FLUX cancelled' };
      }
      return { error: 'FLUX ' + stage + ' failed' };
    }
  }
}
