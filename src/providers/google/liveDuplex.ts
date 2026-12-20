import { ProxyAgent } from 'proxy-agent';
import WebSocket from 'ws';
import { z } from 'zod';
import { encodePcmToWav } from '../pcm';
import { serializeSafeProvider } from '../providerLogging';
import { providerRegistry } from '../providerRegistry';
import { getProviderProxyForUrl } from '../proxy';
import { getRequestTimeoutMs, parseChatPrompt } from '../shared';
import { getGoogleApiBaseUrl, getNativeGeminiApiKey, parseConfigSystemInstruction } from './util';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../../types/providers';

const MODEL = 'gemini-live-duplex-1';
const HOST = 'generativelanguage.googleapis.com';
const PATH = '/v1beta/interactions/live';
const INPUT_TYPE = 'audio/pcm;rate=16000';
const FRAME_MS = 100;
const FRAME_BYTES = 3200;
const SILENCE = Buffer.alloc(FRAME_BYTES).toString('base64');
const MAX_SESSION_MS = 300_000;

const voice = z.string().min(1);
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
      thinkingConfig: z
        .strictObject({
          thinkingLevel: z
            .string()
            .toLowerCase()
            .pipe(z.enum(['low', 'medium', 'high'])),
        })
        .optional(),
      speechConfig: z
        .strictObject({
          voiceConfig: z.union([
            z.strictObject({ voice }),
            z.strictObject({ prebuiltVoiceConfig: z.strictObject({ voiceName: voice }) }),
          ]),
          languageCode: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

const recording = z.tuple([
  z.strictObject({
    role: z.literal('user'),
    parts: z.tuple([
      z.union([
        z.strictObject({
          inlineData: z.strictObject({ mimeType: z.literal(INPUT_TYPE), data: z.string() }),
        }),
        z.strictObject({
          inline_data: z.strictObject({ mime_type: z.literal(INPUT_TYPE), data: z.string() }),
        }),
      ]),
    ]),
  }),
]);

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function decodePcm(data: unknown): Buffer | undefined {
  if (typeof data !== 'string' || !data) {
    return undefined;
  }
  const pcm = Buffer.from(data, 'base64');
  return pcm.length % 2 === 0 && pcm.toString('base64') === data ? pcm : undefined;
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
    model: MODEL,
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
  private modelStreams = new Set<string>();
  private text: string[] = [];
  private audio: Buffer[] = [];

  append(event: Record<string, unknown>) {
    const id = event.transcript_id;
    switch (event.event_type) {
      case 'output.transcript.start':
        if (typeof id === 'string') {
          this.modelStreams.delete(id);
        }
        if (typeof id === 'string' && (event.source === 'model' || event.source === undefined)) {
          this.modelStreams.add(id);
        }
        break;
      case 'output.transcript.delta':
        if (
          typeof id === 'string' &&
          this.modelStreams.has(id) &&
          (event.source === 'model' || event.source === undefined) &&
          (event.transcription_type === 'final' || event.transcription_type === undefined) &&
          typeof event.text === 'string'
        ) {
          this.text.push(event.text);
        }
        break;
      case 'output.transcript.stop':
        if (typeof id === 'string' && this.modelStreams.delete(id)) {
          this.text.push('\n');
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

  result(usage: unknown): ProviderResponse {
    const text = this.text.join('').trim();
    if (!text) {
      return {
        error: 'No final model transcript. Check the recording or increase responseWindowMs.',
        metadata: { usage },
      };
    }
    return {
      output: { text },
      ...(this.audio.length && {
        audio: {
          format: 'wav',
          data: encodePcmToWav(Buffer.concat(this.audio), 24_000).toString('base64'),
          transcript: text,
        },
      }),
      metadata: { usage },
      cached: false,
    };
  }
}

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

    const timeout = setTimeout(() => fail('Gemini Duplex session timed out.'), timeoutMs);
    const abort = () => fail('Gemini Duplex session aborted.');
    function finish(result: ProviderResponse, cancel = false) {
      if (phase === 'done') {
        return;
      }
      phase = 'done';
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
      socket.send(JSON.stringify({ event_type: 'interaction.cancel' }), () => {
        clearTimeout(deadline);
        close();
      });
    }
    function fail(error: string) {
      finish({ error }, true);
    }
    function send(event: Record<string, unknown>) {
      socket.send(JSON.stringify(event), (error) => {
        if (error) {
          fail('Gemini Duplex could not send an event.');
        }
      });
    }
    function streamFrame() {
      if (offset >= pcm.length && !end) {
        end = setTimeout(() => {
          clearInterval(frame);
          phase = 'closing';
          end = setTimeout(() => fail('Gemini Duplex did not confirm completion.'), 10_000);
          send({ event_type: 'interaction.complete' });
        }, windowMs);
      }
      const data =
        offset < pcm.length
          ? pcm.subarray(offset, offset + FRAME_BYTES).toString('base64')
          : SILENCE;
      offset += FRAME_BYTES;
      send({ event_type: 'input.audio.append', data });
    }

    function receive(event: Record<string, unknown>) {
      if (phase === 'done') {
        return;
      }
      if (typeof event?.event_type !== 'string') {
        throw new Error('Missing event type');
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
          // A terminal acknowledgement can report a failed RPC. Never expose its free-form message.
          if (
            !z
              .object({ code: z.literal(0).optional() })
              .optional()
              .safeParse(event.status).success
          ) {
            return finish({ error: 'Gemini Duplex completed with an unsuccessful status.' });
          }
          finish(capture.result(event.usage));
          break;
        case 'interaction.status_update':
          // Idle and audio.stop can occur between backchannels and the final answer.
          if (
            typeof event.status === 'string' &&
            [
              'cancelled',
              'canceled',
              'failed',
              'requires_action',
              'incomplete',
              'budget_exceeded',
              'requires_continuation',
            ].includes(event.status)
          ) {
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

    socket.on('open', () => send(request));
    socket.on('error', () =>
      fail('Gemini Duplex connection failed. Check credentials and network access.'),
    );
    socket.on('close', () => fail('Gemini Duplex closed without interaction.completed.'));
    socket.on('message', (data) => {
      if (phase === 'done') {
        return;
      }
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
        }
      } catch {
        fail('Invalid Gemini Duplex server event or audio data.');
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });
}

export class GoogleLiveDuplexProvider implements ApiProvider {
  readonly modelName = MODEL;
  readonly config: Record<string, unknown>;
  private active = new Set<AbortController>();

  constructor(private readonly options: ProviderOptions = {}) {
    this.config = options.config ?? {};
  }

  id(): string {
    return this.options.id ?? `google:live:${MODEL}`;
  }

  toJSON() {
    return serializeSafeProvider(this, 'google:live');
  }

  cleanup() {
    for (const controller of this.active) {
      controller.abort();
    }
  }

  async shutdown(): Promise<void> {
    this.cleanup();
    providerRegistry.unregister(this);
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    options?.abortSignal?.throwIfAborted();
    // The evaluator adds grading and rendering options to prompt.config. Only merge
    // adapter settings, but reject endpoint and auth overrides instead of ignoring them.
    const overrides = Object.fromEntries(
      Object.entries(context?.prompt?.config ?? {}).filter(
        ([key]) =>
          hasOwn(optionsSchema.shape, key) ||
          [
            'apiHost',
            'apiBaseUrl',
            'credentials',
            'vertexai',
            'headers',
            'tools',
            'store',
            'passthrough',
          ].includes(key),
      ),
    );
    if (hasOwn(overrides, 'apiKey') || hasOwn(overrides, 'apiKeyEnvar')) {
      return { error: 'Configure Gemini Duplex credentials on the provider only.' };
    }
    const settings = optionsSchema.safeParse({ ...this.config, ...overrides });
    if (!settings.success) {
      return { error: `Invalid Gemini Duplex configuration: ${settings.error.issues[0].message}` };
    }
    const config = settings.data;
    let turns: unknown;
    try {
      turns = parseChatPrompt(prompt, []);
    } catch {
      // parseChatPrompt's diagnostic can contain the full recording.
      return { error: 'Gemini Duplex requires a valid JSON or YAML user turn.' };
    }
    const input = recording.safeParse(turns);
    if (!input.success) {
      return {
        error:
          'Gemini Duplex requires one user turn with one inlineData audio/pcm;rate=16000 recording.',
      };
    }
    const part = input.data[0].parts[0];
    const encoded = 'inlineData' in part ? part.inlineData.data : part.inline_data.data;
    if (encoded.length > ((MAX_SESSION_MS / FRAME_MS) * FRAME_BYTES * 4) / 3) {
      return { error: 'Gemini Duplex recording exceeds the five-minute session limit.' };
    }
    const pcm = decodePcm(encoded);
    if (!pcm) {
      return { error: 'Gemini Duplex requires nonempty base64 16-bit mono PCM audio.' };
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
    const signal = options?.abortSignal
      ? AbortSignal.any([controller.signal, options.abortSignal])
      : controller.signal;
    this.active.add(controller);
    providerRegistry.register(this);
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
      const result = await runSession(
        socket,
        signal,
        request,
        pcm,
        config.responseWindowMs,
        timeout,
      );
      options?.abortSignal?.throwIfAborted();
      return result;
    } catch {
      options?.abortSignal?.throwIfAborted();
      return { error: 'Could not open the Gemini Duplex WebSocket.' };
    } finally {
      agent?.destroy();
      this.active.delete(controller);
      if (!this.active.size) {
        providerRegistry.unregister(this);
      }
    }
  }
}
