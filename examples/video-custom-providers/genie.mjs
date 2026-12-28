import { mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export default class Genie {
  // Replaying callApi after a transient error could start another paid job.
  handlesOwnRetries = true;

  id() {
    return 'genie-4';
  }

  async callApi(prompt, _context, { abortSignal } = {}) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || process.env.ALLOW_VIDEO_CHARGES !== 'yes') {
      return { error: 'Set GEMINI_API_KEY and ALLOW_VIDEO_CHARGES=yes to buy a session.' };
    }
    const { GoogleGenAI } = await import('@google/genai');
    const { interactions } = new GoogleGenAI({
      apiKey,
      vertexai: false,
      httpOptions: { baseUrl: 'https://generativelanguage.googleapis.com', apiVersion: 'v1beta' },
    });
    const { id, samples } = await capture(interactions, prompt, abortSignal);
    const dir = await mkdtemp(resolve('genie-'));
    await writeFile(join(dir, 'before.jpg'), samples[0]);
    await writeFile(join(dir, 'after.jpg'), samples[1]);
    return { output: dir, metadata: { interactionId: id } };
  }
}

export async function capture(interactions, prompt, abortSignal) {
  const options = { timeout_ms: 10_000, maxRetries: 0 };
  abortSignal?.throwIfAborted();
  const { id } = await interactions.create({ model: 'genie-4' }, options);
  let session;
  let completed = false;
  const samples = [];
  try {
    abortSignal?.throwIfAborted();
    session = await interactions.connect(id, { transport: 'websocket' }, options);
    const timeout = AbortSignal.timeout(20_000);
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
    signal.throwIfAborted();
    const stopped = new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
    async function collect() {
      await session.send({ event_type: 'world_setup', world_prompt: { text: prompt } });
      let frames = 0;
      for await (const e of session.receive()) {
        signal.throwIfAborted();
        if (e.event_type === 'error') throw new Error('Genie reported a stream error');
        if (e.event_type === 'interaction.completed') {
          completed = true;
          break;
        }
        if (e.event_type !== 'step.delta' || e.delta?.type !== 'video') continue;
        frames++;
        if (frames !== 1 && frames !== 72) continue;
        if (typeof e.delta.data !== 'string' || e.delta.data.length > 16 * 1024 * 1024) {
          throw new Error('Invalid or oversized Genie frame');
        }
        const image = Buffer.from(e.delta.data, 'base64');
        if (
          image.length < 4 ||
          image.readUInt16BE() !== 0xffd8 ||
          image.readUInt16BE(image.length - 2) !== 0xffd9
        ) {
          throw new Error('Expected a JPEG frame with start and end markers');
        }
        samples.push(image);
        if (frames === 1) {
          await session.send({ event_type: 'user_action', action: 'key_down', input: 'key_w' });
        } else {
          await session.complete();
        }
      }
    }
    await Promise.race([collect(), stopped]);
    if (!completed || samples.length !== 2) throw new Error('Incomplete Genie session');
  } finally {
    // HTTP confirms cancellation. Socket operations must never delay cleanup.
    const socket = (method) =>
      Promise.resolve()
        .then(() => session?.[method]())
        .catch(() => {});
    try {
      if (!completed) {
        void socket('cancel');
        await interactions.cancel(id, {}, options);
      }
    } catch {
      throw new Error(`Check Genie session ${id}. Cancellation was not confirmed.`);
    } finally {
      void socket('detach');
    }
  }

  return { id, samples };
}
