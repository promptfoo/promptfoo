import { setTimeout as sleep } from 'node:timers/promises';

const flash = 'qwen-audio-3.1-asr-flash';
const filetrans = 'qwen-audio-3.1-asr-flash-filetrans';
const tts = 'qwen-audio-3.1-tts-next';

class AudioError extends Error {}

function httpsUrl(value) {
  if (typeof value === 'string' && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password) {
      return url;
    }
  }
  throw new AudioError('Expected a public HTTPS URL');
}

async function getJson(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error' });
  if (!response.ok) {
    throw new AudioError('Qwen Audio request failed with HTTP ' + response.status);
  }
  return response.json();
}

async function recognizeFile(api, audio, signal) {
  const job = await api(
    '/services/audio/asr/transcription',
    {
      model: filetrans,
      input: { file_urls: [audio] },
      parameters: {},
    },
    { 'X-DashScope-Async': 'enable' },
  );
  const id = job.output?.task_id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new AudioError('Missing or invalid Filetrans task ID');
  }

  while (true) {
    await sleep(3000, undefined, { signal });
    const { output, usage } = await api('/tasks/' + id);
    if (['PENDING', 'RUNNING'].includes(output?.task_status)) {
      continue;
    }
    // Check the individual file even on a successful task.
    const file = output?.results?.[0];
    if (output?.task_status !== 'SUCCEEDED' || file?.subtask_status !== 'SUCCEEDED') {
      throw new AudioError('Filetrans task or file failed');
    }
    const result = httpsUrl(file.transcription_url);
    if (!/^[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(result.hostname)) {
      throw new AudioError('Expected an Alibaba Cloud OSS transcript URL');
    }
    // Signed result downloads must never receive the workspace API key.
    const data = await getJson(result, { signal });
    return transcript(data.transcripts?.[0]?.text, usage);
  }
}

function transcript(text, usage) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new AudioError('Qwen Audio returned an empty transcript');
  }
  const result = { output: text.trim() };
  if (Number.isFinite(usage?.total_tokens)) {
    result.tokenUsage = {
      prompt: usage.input_tokens,
      completion: usage.output_tokens,
      total: usage.total_tokens,
    };
  }
  return result;
}

export default class QwenAudio {
  // Avoid resubmitting an accepted synthesis or transcription on a polling failure.
  handlesOwnRetries = true;

  constructor({ config }) {
    this.model = config?.model;
  }

  id() {
    return this.model || 'qwen-audio';
  }

  async callApi(prompt, _context, { abortSignal } = {}) {
    const workspace = process.env.DASHSCOPE_WORKSPACE_ID?.trim();
    const key = process.env.DASHSCOPE_API_KEY?.trim();
    if (!key || !workspace || !/^[a-z0-9-]{1,63}$/i.test(workspace)) {
      return { error: 'Set DASHSCOPE_API_KEY and a valid DASHSCOPE_WORKSPACE_ID' };
    }
    if (![flash, filetrans, tts].includes(this.model)) {
      return { error: 'Select a supported Qwen Audio model' };
    }

    const deadline = AbortSignal.timeout(10 * 60_000);
    const signal = abortSignal ? AbortSignal.any([deadline, abortSignal]) : deadline;
    const base = 'https://' + workspace + '.ap-southeast-1.maas.aliyuncs.com/api/v1';
    const api = (path, body, headers) =>
      getJson(base + path, {
        signal,
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });

    try {
      signal.throwIfAborted();
      if (this.model === filetrans) {
        return await recognizeFile(api, httpsUrl(prompt).href, signal);
      }

      let audio = prompt;
      if (this.model === tts) {
        const generated = await api('/services/audio/tts/SpeechSynthesizer', {
          model: tts,
          input: { text_prompt: prompt, format: 'wav', sample_rate: 16000, channels: 1 },
        });
        // Send the temporary link straight back to the same workspace for recognition.
        audio = generated.output?.audio?.url;
      }
      const input = { type: 'input_audio', input_audio: { data: httpsUrl(audio).href } };
      const { output, usage } = await api(
        '/services/aigc/multimodal-generation/generation',
        {
          model: flash,
          input: { messages: [{ role: 'user', content: [input] }] },
          parameters: { format: 'wav', sample_rate: '16000' },
        },
        { 'X-DashScope-SSE': 'disable' },
      );
      return transcript(output?.text, usage);
    } catch (error) {
      if (signal.aborted) {
        return {
          error: deadline.aborted
            ? 'Qwen Audio timed out after 10 minutes'
            : 'Qwen Audio cancelled',
        };
      }
      // Never expose signed URLs or API response bodies in evaluation errors.
      return { error: error instanceof AudioError ? error.message : 'Qwen Audio request failed' };
    }
  }
}
