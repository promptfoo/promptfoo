import { ProxyAgent } from 'proxy-agent';
import WebSocket from 'ws';
import { z } from 'zod';
import { encodePcmToWav } from '../pcm';
import { serializeSafeProvider } from '../providerLogging';
import { providerRegistry } from '../providerRegistry';
import { getProviderProxyForUrl } from '../proxy';
import { getRequestTimeoutMs, parseChatPrompt } from '../shared';
import { GEMINI_LIVE_DUPLEX_MODEL } from './liveModels';
import { getGoogleApiBaseUrl, getNativeGeminiApiKey, parseConfigSystemInstruction } from './util';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../../types/providers';

const HOST = 'generativelanguage.googleapis.com';
const PATH = '/v1beta/interactions/live';
const INPUT_TYPE = 'audio/pcm;rate=16000';
const FRAME_MS = 100;
const FRAME_BYTES = FRAME_MS * 32; // 16 samples/ms, two bytes per sample.
const SILENCE = Buffer.alloc(FRAME_BYTES).toString('base64');
const MAX_SESSION_MS = 300_000;

const thinkingLevel = z
  .string()
  .toLowerCase()
  .pipe(z.enum(['low', 'medium', 'high']));
const voice = z.string().min(1);
const voiceConfig = z.union([
  z.strictObject({ voice }),
  z.strictObject({ prebuiltVoiceConfig: z.strictObject({ voiceName: voice }) }),
]);
const optionsSchema = z.strictObject({
  apiKey: z.string().optional(),
  apiKeyEnvar: z.string().optional(),
  apiVersion: z.literal('v1beta').optional(),
  basePath: z.string().optional(),
  linkedTargetId: z.string().optional(),
  systemInstruction: z.string().optional(),
  timeoutMs: z.int().positive().max(MAX_SESSION_MS).optional(),
  responseWindowMs: z.int().min(FRAME_MS).max(MAX_SESSION_MS).default(10_000),
  generationConfig: z
    .strictObject({
      thinkingConfig: z.strictObject({ thinkingLevel }).optional(),
      speechConfig: z.strictObject({ voiceConfig, languageCode: z.string().optional() }).optional(),
    })
    .optional(),
});

// Include unsupported transport settings so strict validation rejects them on prompts, too.
const promptKeys = new Set([
  ...Object.keys(optionsSchema.shape),
  'apiHost',
  'apiBaseUrl',
  'credentials',
  'vertexai',
  'headers',
  'tools',
  'store',
  'passthrough',
]);

const mimeType = z.literal(INPUT_TYPE);
const audioPart = z.union([
  z.strictObject({ inlineData: z.strictObject({ mimeType, data: z.string() }) }),
  z.strictObject({ inline_data: z.strictObject({ mime_type: mimeType, data: z.string() }) }),
]);
const recording = z.tuple([
  z.strictObject({ role: z.literal('user'), parts: z.tuple([audioPart]) }),
]);

function decodePcm(data: unknown): Buffer | undefined {
  if (typeof data !== 'string' || !data) {
    return undefined;
  }
  const pcm = Buffer.from(data, 'base64');
  return pcm.length % 2 === 0 && pcm.toString('base64') === data ? pcm : undefined;
}

function parseRecording(prompt: string): Buffer | string {
  let encoded: string;
  try {
    const part = recording.parse(parseChatPrompt(prompt, []))[0].parts[0];
    encoded = 'inlineData' in part ? part.inlineData.data : part.inline_data.data;
  } catch {
    // Parser diagnostics may contain the entire recording.
    return 'Gemini Duplex requires one JSON or YAML user turn with one inlineData audio/pcm;rate=16000 recording.';
  }
  if (encoded.length > ((MAX_SESSION_MS / FRAME_MS) * FRAME_BYTES * 4) / 3) {
    return 'Gemini Duplex recording exceeds the five-minute session limit.';
  }
  return decodePcm(encoded) ?? 'Gemini Duplex requires nonempty base64 16-bit mono PCM audio.';
}

function createRequest(config: z.infer<typeof optionsSchema>, context?: CallApiContextParams) {
  const instruction = parseConfigSystemInstruction(
    config.systemInstruction,
    context?.vars,
    config.basePath,
  );
  const speech = config.generationConfig?.speechConfig;
  const preset = speech?.voiceConfig;
  return {
    event_type: 'interaction.create',
    model: GEMINI_LIVE_DUPLEX_MODEL,
    store: false,
    system_instruction: instruction?.parts.map((p) => p.text).join('\n'),
    generation_config: {
      audio_config: { input_stream: INPUT_TYPE },
      thinking_level: config.generationConfig?.thinkingConfig?.thinkingLevel,
      speech_config: preset && [
        {
          voice: 'voice' in preset ? preset.voice : preset.prebuiltVoiceConfig.voiceName,
          language: speech.languageCode,
        },
      ],
    },
  };
}

// Duplex has overlapping user/model streams. Never grade an interim or user transcript.
class Capture {
  private modelStreams = new Map<string, string[]>();
  private transcripts: string[][] = [];
  private audio: Buffer[] = [];

  append(event: Record<string, unknown>) {
    const { source = 'model', transcription_type = 'final', text } = event;
    const id = typeof event.transcript_id === 'string' ? event.transcript_id : '';
    switch (event.event_type) {
      case 'output.transcript.start':
        if (!id || this.modelStreams.get(id)?.length) {
          throw new Error('Invalid transcript start');
        }
        this.modelStreams.delete(id);
        if (source === 'model') {
          // Capture in speaking order. Overlapping streams can stop out of order.
          const stream: string[] = [];
          this.transcripts.push(stream);
          this.modelStreams.set(id, stream);
        }
        break;
      case 'output.transcript.delta':
        if (source === 'model' && transcription_type === 'final' && typeof text === 'string') {
          this.modelStreams.get(id)?.push(text);
        }
        break;
      case 'output.transcript.stop':
        if (source === 'model') {
          this.modelStreams.delete(id);
        }
        break;
      case 'output.audio.start':
        if (event.mime_type !== undefined && event.mime_type !== 'audio/pcm;rate=24000') {
          throw new Error('Unexpected audio format');
        }
        break;
      case 'output.audio.append': {
        const pcm = decodePcm(event.data);
        if (!pcm) {
          throw new Error('Invalid PCM');
        }
        this.audio.push(pcm);
        break;
      }
    }
  }

  result(status: unknown): ProviderResponse {
    // A terminal acknowledgement can report a failed RPC. Never expose its free-form message.
    if (!successStatus.safeParse(status).success) {
      return { error: 'Gemini Duplex completed with an unsuccessful status.' };
    }
    if (this.modelStreams.size) {
      return { error: 'Unfinished model transcript. Increase responseWindowMs.' };
    }
    const text = this.transcripts
      .map((stream) => stream.join('').trim())
      .filter(Boolean)
      .join('\n');
    if (!text) {
      return {
        error: 'No final model transcript. Check the recording or increase responseWindowMs.',
      };
    }
    const result: ProviderResponse = { output: { text }, cached: false };
    if (this.audio.length) {
      result.audio = {
        format: 'wav',
        data: encodePcmToWav(Buffer.concat(this.audio), 24_000).toString('base64'),
        transcript: text,
      };
    }
    return result;
  }
}

const successStatus = z.object({ code: z.literal(0).optional() }).optional();
const failureStates = new Set([
  'cancelled',
  'canceled',
  'failed',
  'requires_action',
  'incomplete',
  'budget_exceeded',
  'requires_continuation',
]);

// https://aistudio.google.com/docs/live-api/duplex#websocket-keepalive
function runSession(
  socket: WebSocket,
  signal: AbortSignal,
  request: ReturnType<typeof createRequest>,
  pcm: Buffer,
  windowMs: number,
  timeoutMs: number,
): Promise<ProviderResponse> {
  return new Promise((resolve) => {
    const capture = new Capture();
    let phase: 'setup' | 'recording' | 'closing' | 'done' = 'setup';
    let frame: NodeJS.Timeout | undefined;
    let end: NodeJS.Timeout | undefined;
    let offset = 0;
    let receivedBytes = 0;
    let usage: unknown;

    const timeout = setTimeout(() => fail('Gemini Duplex session timed out.'), timeoutMs);
    const abort = () => fail('Gemini Duplex session aborted.');
    function finish(result: ProviderResponse, cancel = false) {
      if (phase === 'done') {
        return;
      }
      phase = 'done';
      if (usage) {
        result.metadata = { usage };
      }
      socket.off('open', onOpen);
      socket.off('message', onMessage);
      clearInterval(frame);
      clearTimeout(end);
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      function close() {
        socket.terminate();
        resolve(result);
      }
      if (!cancel || socket.readyState !== WebSocket.OPEN) {
        return close();
      }
      // Give the cancellation frame time to flush, without hanging on a broken connection.
      const deadline = setTimeout(close, 500);
      send({ event_type: 'interaction.cancel' }, () => {
        clearTimeout(deadline);
        close();
      });
    }
    function fail(error: string) {
      finish({ error }, true);
    }
    function send(
      event: Record<string, unknown>,
      done = (error?: Error) => {
        if (error) {
          fail('Gemini Duplex could not send an event.');
        }
      },
    ) {
      try {
        socket.send(JSON.stringify(event), done);
      } catch {
        done(new Error());
      }
    }
    function complete() {
      clearInterval(frame);
      phase = 'closing';
      end = setTimeout(() => fail('Gemini Duplex did not confirm completion.'), 10_000);
      send({ event_type: 'interaction.complete' });
    }
    function streamFrame() {
      let data = SILENCE;
      if (offset < pcm.length) {
        data = pcm.toString('base64', offset, offset + FRAME_BYTES);
        offset += FRAME_BYTES;
      } else {
        end ??= setTimeout(complete, windowMs);
      }
      send({ event_type: 'input.audio.append', data });
    }

    function receive(event: Record<string, unknown>) {
      if (typeof event?.event_type !== 'string') {
        throw new Error('Missing event type');
      }
      // Status and terminal events report cumulative usage, even on failed sessions.
      if (event.event_type.startsWith('interaction.')) {
        usage = event.usage ?? usage;
      }
      switch (event.event_type) {
        case 'interaction.created':
          if (phase !== 'setup') {
            return fail('Unexpected Gemini Duplex session creation.');
          }
          phase = 'recording';
          frame = setInterval(streamFrame, FRAME_MS);
          streamFrame();
          break;
        case 'interaction.completed':
          if (phase !== 'closing') {
            return fail('Gemini Duplex ended before the capture finished.');
          }
          return finish(capture.result(event.status));
        case 'interaction.status_update':
          // Idle and audio.stop can occur between backchannels and the final answer.
          if (typeof event.status === 'string' && failureStates.has(event.status)) {
            fail(`Gemini Duplex session status: ${event.status}.`);
          }
          break;
        case 'interaction.requires_reconnection':
        case 'interaction.canceled':
        case 'interaction.cancelled':
        case 'error':
          fail(
            `Gemini Duplex received ${event.event_type}. Check access, quota, and session settings.`,
          );
          break;
        default:
          capture.append(event);
      }
    }

    function onMessage(data: WebSocket.RawData) {
      try {
        const raw = data.toString();
        receivedBytes += Buffer.byteLength(raw);
        if (receivedBytes > 32 * 1024 * 1024) {
          return fail('Gemini Duplex exceeded the capture size limit.');
        }
        // The Live Interactions transport can batch events into one WebSocket frame.
        const payload = JSON.parse(raw);
        for (const event of Array.isArray(payload?.events) ? payload.events : [payload]) {
          receive(event);
          if (phase === 'done') {
            break;
          }
        }
      } catch {
        fail('Invalid Gemini Duplex server event or audio data.');
      }
    }

    const onOpen = () => send(request);
    socket.once('open', onOpen);
    socket.on('error', () =>
      fail('Gemini Duplex connection failed. Check credentials and network access.'),
    );
    socket.on('close', () => fail('Gemini Duplex closed without interaction.completed.'));
    socket.on('message', onMessage);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });
}

export class GoogleLiveDuplexProvider implements ApiProvider {
  readonly modelName = GEMINI_LIVE_DUPLEX_MODEL;
  readonly config: Record<string, unknown>;
  private readonly active = new Map<AbortController, Promise<ProviderResponse>>();

  constructor(private readonly options: ProviderOptions = {}) {
    this.config = options.config ?? {};
  }

  id(): string {
    return this.options.id ?? `google:live:${this.modelName}`;
  }

  toJSON() {
    return serializeSafeProvider(this, 'google:live');
  }

  async shutdown(): Promise<void> {
    for (const controller of this.active.keys()) {
      controller.abort();
    }
    // Let cancellation frames flush before process shutdown. Each session bounds this wait.
    await Promise.allSettled(this.active.values());
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const caller = options?.abortSignal;
    caller?.throwIfAborted();
    const merged = { ...this.config };
    for (const [key, value] of Object.entries(context?.prompt?.config ?? {})) {
      if (key === 'apiKey' || key === 'apiKeyEnvar') {
        return { error: 'Configure Gemini Duplex credentials on the provider only.' };
      }
      if (promptKeys.has(key)) {
        merged[key] = value;
      }
    }
    const settings = optionsSchema.safeParse(merged);
    if (!settings.success) {
      return { error: `Invalid Gemini Duplex configuration: ${settings.error.issues[0].message}` };
    }
    const config = settings.data;
    const pcm = parseRecording(prompt);
    if (typeof pcm === 'string') {
      return { error: pcm };
    }
    const timeout = Math.min(config.timeoutMs ?? getRequestTimeoutMs(), MAX_SESSION_MS);
    if (Math.ceil(pcm.length / FRAME_BYTES) * FRAME_MS + config.responseWindowMs >= timeout) {
      return {
        error: 'Recording and responseWindowMs must fit within timeoutMs (maximum 300000 ms).',
      };
    }
    if (getGoogleApiBaseUrl({}, this.options.env) !== `https://${HOST}`) {
      return { error: 'Gemini Duplex supports only the native Gemini endpoint.' };
    }
    const key = getNativeGeminiApiKey(config, this.options.env);
    if (!key) {
      return { error: 'Set GEMINI_API_KEY or GOOGLE_API_KEY to use Gemini Duplex.' };
    }
    const request = createRequest(config, context);
    const controller = new AbortController();
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
    let agent: ProxyAgent | undefined;
    try {
      const proxy = getProviderProxyForUrl(`https://${HOST}${PATH}`);
      if (proxy) {
        agent = new ProxyAgent({ getProxyForUrl: () => proxy });
      }
      const socket = new WebSocket(`wss://${HOST}${PATH}`, {
        agent,
        headers: { 'x-goog-api-key': key },
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: 2 * 1024 * 1024,
      });
      const session = runSession(socket, signal, request, pcm, config.responseWindowMs, timeout);
      this.active.set(controller, session);
      providerRegistry.register(this);
      return await session;
    } catch {
      return { error: 'Could not open the Gemini Duplex WebSocket.' };
    } finally {
      agent?.destroy();
      this.active.delete(controller);
      if (!this.active.size) {
        providerRegistry.unregister(this);
      }
      // Eval cancellation must propagate even if connection setup failed.
      caller?.throwIfAborted();
    }
  }
}
